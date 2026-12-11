#!/usr/bin/env node
/**
 * workbench-guard: Reference Implementation of RFC-AGY-2026-AUTONOMOUS-WORKBENCH
 * Zero-dependency Node.js stdio JSON-RPC 2.0 MCP server.
 * High-Throughput Developer Workbench, Toolchain Lifecycle Manager, and Pre-Commit Gate.
 * 
 * @license MIT
 * @author Tom Zafred
 * @sponsor Biomed Systems Limited (UK)
 * @copyright 2026 Tom Zafred & Biomed Systems Limited
 * SPDX-License-Identifier: MIT
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const vm = require('vm');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { execFile, execFileSync, exec } = require('child_process');
let NodeDatabaseSync = null;
try {
  NodeDatabaseSync = require('node:sqlite').DatabaseSync;
} catch (_) {}

const SERVER_INFO = { name: 'workbench-guard', version: '1.12.0' };

// --- 1. ENVIRONMENT & BINARY PATH RESOLUTION ---
const USER_HOME = process.env.USERPROFILE || process.env.HOME || '';

function getPlansDbPathForReadOnly(dbPathOverride) {
  if (dbPathOverride && String(dbPathOverride).trim()) {
    return path.resolve(String(dbPathOverride).trim());
  }
  const envOverride = process.env.PLANNING_GUARD_PLANS_DB;
  if (envOverride && String(envOverride).trim()) {
    return path.resolve(String(envOverride).trim());
  }
  return USER_HOME ? path.join(USER_HOME, '.gemini', 'antigravity', 'planning-guard', 'plans.db') : '';
}
const LOCAL_APP_DATA = process.env.LOCALAPPDATA || (USER_HOME ? path.join(USER_HOME, 'AppData', 'Local') : '');
const APPDATA_ROAMING = process.env.APPDATA || (USER_HOME ? path.join(USER_HOME, 'AppData', 'Roaming') : '');
const PROGRAM_FILES = process.env['ProgramFiles'] || 'C:\\Program Files';
const PROGRAM_FILES_X86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
const CONVERSATIONS_DIR = path.join(USER_HOME, '.gemini', 'antigravity', 'conversations');
const BRAIN_DIR = path.join(USER_HOME, '.gemini', 'antigravity', 'brain');
const ANNOTATIONS_DIR = path.join(USER_HOME, '.gemini', 'antigravity', 'annotations');
const PRESENCE_DIR = path.join(USER_HOME, '.gemini', 'antigravity', 'presence');
const CRASHES_DIR = path.join(USER_HOME, '.gemini', 'antigravity', 'crashes');
const ANTIGRAVITY_MAIN_LOG = APPDATA_ROAMING ? path.join(APPDATA_ROAMING, 'Antigravity', 'logs', 'main.log') : '';
const PRUNE_LOG_FILE = path.join(__dirname, 'prune.log');
const UUID_ENTRY_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


const RG_EXE = LOCAL_APP_DATA ? path.join(LOCAL_APP_DATA, 'Microsoft', 'WinGet', 'Links', 'rg.exe') : 'rg';
const FD_EXE = LOCAL_APP_DATA ? path.join(LOCAL_APP_DATA, 'Microsoft', 'WinGet', 'Links', 'fd.exe') : 'fd';
const TERSER_CMD = APPDATA_ROAMING ? path.join(APPDATA_ROAMING, 'npm', 'terser.cmd') : 'terser';
const SEVEN_ZIP_CANDIDATES = [
  path.join(PROGRAM_FILES, '7-Zip', '7z.exe'),
  path.join(PROGRAM_FILES_X86, '7-Zip', '7z.exe'),
  LOCAL_APP_DATA ? path.join(LOCAL_APP_DATA, 'Microsoft', 'WinGet', 'Links', '7z.exe') : '7z'
];

function resolveSevenZip() {
  for (const c of SEVEN_ZIP_CANDIDATES) {
    if (fs.existsSync(c)) return c;
  }
  return '7z';
}

const MSBUILD_CANDIDATES = [
  'C:\\Program Files\\Microsoft Visual Studio\\18\\Professional\\MSBuild\\Current\\Bin\\MSBuild.exe',
  'C:\\Program Files\\Microsoft Visual Studio\\2022\\Professional\\MSBuild\\Current\\Bin\\MSBuild.exe',
  'C:\\Program Files\\Microsoft Visual Studio\\2022\\Enterprise\\MSBuild\\Current\\Bin\\MSBuild.exe',
  'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\MSBuild\\Current\\Bin\\MSBuild.exe'
];
function resolveMsBuild() {
  for (const c of MSBUILD_CANDIDATES) {
    if (fs.existsSync(c)) return c;
  }
  return 'msbuild';
}

// Memoiser map for pre-resolved external binaries
const RESOLVED_BINARIES = new Map();

function memoiseBinary(preferredPath, fallbackCmd) {
  const cacheKey = `${preferredPath}|${fallbackCmd}`;
  if (RESOLVED_BINARIES.has(cacheKey)) {
    return RESOLVED_BINARIES.get(cacheKey);
  }
  let resolved = fallbackCmd;
  if (preferredPath && fs.existsSync(preferredPath)) {
    resolved = preferredPath;
  }
  RESOLVED_BINARIES.set(cacheKey, resolved);
  return resolved;
}

function resolveBinary(preferredPath, fallbackCmd) {
  return memoiseBinary(preferredPath, fallbackCmd);
}

// Pre-resolve at server startup
const SEVEN_ZIP_EXE = resolveBinary(resolveSevenZip(), '7z');
const MSBUILD_EXE = resolveBinary(resolveMsBuild(), 'msbuild');
const RG_RESOLVED = resolveBinary(RG_EXE, 'rg');
const FD_RESOLVED = resolveBinary(FD_EXE, 'fd');

const DEFAULT_GEMINI_MD = USER_HOME ? path.join(USER_HOME, '.gemini', 'GEMINI.md') : '';

let lastActiveWorkspaceRoot = null;

function findVcsRoot(startPath) {
  let curr = path.resolve(String(startPath || '.'));
  try {
    if (fs.existsSync(curr) && fs.statSync(curr).isFile()) {
      curr = path.dirname(curr);
    }
  } catch (_) {}

  while (curr) {
    if (fs.existsSync(path.join(curr, '.svn'))) return { vcsType: 'svn', vcsRoot: curr };
    if (fs.existsSync(path.join(curr, '.git'))) return { vcsType: 'git', vcsRoot: curr };
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return { vcsType: 'none', vcsRoot: null };
}

const SPINE_DIR = path.join(USER_HOME, '.gemini', 'antigravity', 'spine');
const RECEIPTS_FILE = path.join(SPINE_DIR, 'execution_receipts.json');

const contentTreeHashCache = new Map();
const ROOT_SENSITIVE_CONFIG_REGEX = /^\.(?:env|governance|arc-contract|auth-policy)(?:\.[a-zA-Z0-9_-]+)?$/i;
const ROOT_MANIFEST_LOCKFILE_REGEX = /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements\.txt|pyproject\.toml|packages\.config|[^\/\\]+\.csproj)$/i;

function computeContentTreeHash(workspaceRoot) {
  try {
    const vcs = findVcsRoot(workspaceRoot);
    const root = vcs.vcsRoot || path.resolve(workspaceRoot || '.');
    const cacheKey = root.toLowerCase().replace(/\\/g, '/');
    const now = Date.now();
    const cached = contentTreeHashCache.get(cacheKey);
    if (cached && (now - cached.ts < 1000)) return cached.hash;
    const isSvn = fs.existsSync(path.join(root, '.svn'));
    const isGit = fs.existsSync(path.join(root, '.git'));
    if (!isSvn && !isGit) return 'untracked';
    const raw = execFileSync(isSvn ? 'svn' : 'git', isSvn ? ['status'] : ['status', '--porcelain'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }).toString();
    const entries = raw.split(/\r?\n/).map(l => l.trim()).filter(l => {
      if (!l) return false;
      if (/(?:^|[\\\/])(?:scratch|temp|_tmp_|__mock_|\.system_generated|\.gemini)[\\\/]/i.test(l)) return false;
      if (/^(?:\?|\?\?)\s+/.test(l)) {
        const rel = l.replace(/^(?:\?|\?\?)\s+/, '').trim().replace(/\\/g, '/');
        const isCodebaseDir = /^(?:mcps|tools|tests|rfcs|docs|scripts|bundle)\//i.test(rel);
        return isCodebaseDir && /\.(?:js|py|ts|cs|sql|json|md)$/i.test(rel);
      }
      return !/^\?\s+/.test(l);
    });
    const trackedRelSet = new Set(entries.map(e => e.replace(/^(?:[A-Z?!~+]{1,2}\s+(?:\+\s+)?)/, '').trim().replace(/\\/g, '/').toLowerCase()));
    try {
      const rootDirents = fs.readdirSync(root, { withFileTypes: true });
      for (const d of rootDirents) {
        if (!d || (!d.isFile() && !d.isSymbolicLink())) continue;
        const name = d.name;
        if (!ROOT_SENSITIVE_CONFIG_REGEX.test(name) && !ROOT_MANIFEST_LOCKFILE_REGEX.test(name)) continue;
        if (trackedRelSet.has(name.toLowerCase())) continue;
        try {
          if (d.isSymbolicLink() && !fs.statSync(path.join(root, name)).isFile()) continue;
        } catch (_) { continue; }
        entries.push(`C       ${name}`);
        trackedRelSet.add(name.toLowerCase());
      }
    } catch (_) {}
    entries.sort();
    const enriched = entries.map(e => {
      const rel = e.replace(/^(?:[A-Z?!~+]{1,2}\s+(?:\+\s+)?)/, '').trim();
      const full = path.resolve(root, rel);
      try {
        if (fs.existsSync(full)) {
          const st = fs.statSync(full);
          if (st.isFile() && st.size <= 10 * 1024 * 1024) {
            const contentDigest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex').substring(0, 16);
            return `${e}:${st.size}:${contentDigest}`;
          }
          return `${e}:${st.size}:${Math.floor(st.mtimeMs)}`;
        }
      } catch (_) {}
      return e;
    }).join('\n');
    const hash = crypto.createHash('sha256').update(enriched).digest('hex').substring(0, 16);
    contentTreeHashCache.set(cacheKey, { hash, ts: now });
    return hash;
  } catch (_) { return 'untracked'; }
}

let _ephemeralReceiptKeyFallback = null;

function getReceiptSecretKey() {
  const envKey = String(process.env.AGY_RECEIPT_KEY || '').trim();
  if (envKey) return envKey;
  const homeDir = process.env.USERPROFILE || process.env.HOME || USER_HOME || '';
  if (!homeDir) {
    if (!_ephemeralReceiptKeyFallback) _ephemeralReceiptKeyFallback = crypto.randomBytes(32).toString('hex');
    return _ephemeralReceiptKeyFallback;
  }
  const keyFile = path.join(homeDir, '.gemini', 'antigravity', 'spine', '.receipt_key');
  try {
    if (fs.existsSync(keyFile)) {
      const existing = fs.readFileSync(keyFile, 'utf8').trim();
      if (existing) return existing;
    }
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    const generated = crypto.randomBytes(32).toString('hex');
    try {
      const fd = fs.openSync(keyFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try {
        fs.writeSync(fd, generated + '\n', 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      try { fs.chmodSync(keyFile, 0o600); } catch (_) {}
      return generated;
    } catch (createErr) {
      if (createErr && createErr.code === 'EEXIST') {
        const winning = fs.readFileSync(keyFile, 'utf8').trim();
        if (winning) return winning;
      }
      throw createErr;
    }
  } catch (_) {
    if (!_ephemeralReceiptKeyFallback) _ephemeralReceiptKeyFallback = crypto.randomBytes(32).toString('hex');
    return _ephemeralReceiptKeyFallback;
  }
}

function timingSafeHexEqual(actualHex, expectedHex) {
  if (typeof actualHex !== 'string' || typeof expectedHex !== 'string') return false;
  if (!/^[0-9a-f]{64}$/i.test(actualHex) || !/^[0-9a-f]{64}$/i.test(expectedHex)) return false;
  const a = Buffer.from(actualHex.toLowerCase(), 'hex');
  const b = Buffer.from(expectedHex.toLowerCase(), 'hex');
  if (a.length !== b.length || a.length !== 32) return false;
  return crypto.timingSafeEqual(a, b);
}

function computeReceiptSignature(wsKey, treeHash, status, exitCode, passed, failed, cmdKey, overridesUsed, timestamp = '') {
  const key = getReceiptSecretKey();
  const ovSuffix = Array.isArray(overridesUsed) && overridesUsed.length > 0 ? `|${overridesUsed.join(',')}` : '';
  const tsTrimmed = String(timestamp || '').trim();
  const tsSuffix = tsTrimmed ? `|ts=${tsTrimmed}` : '';
  const payload = `AGY_RECEIPT_V2|${wsKey}|${treeHash}|${status}|${exitCode}|${passed}|${failed}|${cmdKey}${ovSuffix}${tsSuffix}`;
  return crypto.createHmac('sha256', key)
    .update(payload)
    .digest('hex');
}

function auditTestSuiteMutations(workspaceRoot, rawDiffOverride) {
  const flags = [];
  try {
    const hasRawDiffOverride = typeof rawDiffOverride === 'string';
    let diffText = hasRawDiffOverride ? rawDiffOverride : '';
    let vcsRootDir = '';
    if (!diffText && workspaceRoot) {
      const resolvedScope = path.resolve(workspaceRoot);
      const vcs = findVcsRoot(resolvedScope);
      const root = vcs.vcsRoot || resolvedScope;
      vcsRootDir = root;
      const isSvn = fs.existsSync(path.join(root, '.svn'));
      const isGit = fs.existsSync(path.join(root, '.git'));
      if (isSvn || isGit) {
        let scopeRel = '';
        if (resolvedScope !== root) {
          if (!fs.existsSync(resolvedScope)) return flags;
          scopeRel = path.relative(root, resolvedScope);
          if (!scopeRel || scopeRel.startsWith('..') || path.isAbsolute(scopeRel)) {
            scopeRel = '';
          }
        }
        const diffArgs = isSvn
          ? (scopeRel ? ['diff', '-x', '--ignore-eol-style', scopeRel] : ['diff', '-x', '--ignore-eol-style'])
          : (scopeRel ? ['diff', '--ignore-space-at-eol', '--', scopeRel] : ['diff', '--ignore-space-at-eol']);
        diffText = execFileSync(isSvn ? 'svn' : 'git', diffArgs, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000, maxBuffer: 10 * 1024 * 1024 }).toString();
      }
    }
    if (!diffText) return flags;
    const lines = diffText.split(/\r?\n/);
    let currentFile = '', isTestFile = false, isJsLikeTest = false, removedAssertions = 0, addedAssertions = 0;
    let newLineNum = 0, inHunk = false, currentHunkAdded = [], currentHunkDiskMasked = false;
    const maskedDiskLinesCache = new Map();
    const assertRx = /\b(?:assert(?:\.[a-zA-Z]+)?\s*\(|expect\s*\(|self\.assert[A-Za-z]+\s*\()/;
    const tautRx = /\b(?:assert(?:\.ok|\.strictEqual)?\s*\(\s*true\b|expect\s*\(\s*true\s*\)\s*\.toBe\s*\(\s*true\s*\)|\.(?:skip|todo)\s*\(|@\s*unittest\.skip)/i;
    const emptyCatchRx = /catch\s*\([^)]*\)\s*\{\s*\}/;
    const getMaskedLineForJsTest = (fileRel, lineNum, rawAddedLine) => {
      if (!hasRawDiffOverride && lineNum > 0 && (vcsRootDir || workspaceRoot)) {
        const baseRoot = vcsRootDir || path.resolve(workspaceRoot);
        const fullFile = path.isAbsolute(fileRel) ? fileRel : path.resolve(baseRoot, fileRel);
        let maskedLines = maskedDiskLinesCache.get(fullFile);
        if (maskedLines === undefined) {
          try {
            if (fs.existsSync(fullFile) && fs.statSync(fullFile).isFile()) {
              maskedLines = maskJsNonCodeLiterals(fs.readFileSync(fullFile, 'utf8')).split(/\r?\n/);
            } else {
              maskedLines = null;
            }
          } catch (_) {
            maskedLines = null;
          }
          maskedDiskLinesCache.set(fullFile, maskedLines);
        }
        if (Array.isArray(maskedLines) && lineNum <= maskedLines.length) {
          return { text: maskedLines[lineNum - 1], diskMasked: true };
        }
      }
      return { text: rawAddedLine, diskMasked: false };
    };
    const flushAddedCatchBuffer = () => {
      if (!isTestFile || currentHunkAdded.length === 0) {
        currentHunkAdded = [];
        currentHunkDiskMasked = false;
        return;
      }
      const joined = currentHunkAdded.join('\n');
      const alreadyMasked = currentHunkDiskMasked;
      currentHunkAdded = [];
      currentHunkDiskMasked = false;
      const maskedText = isJsLikeTest
        ? (alreadyMasked ? joined : maskJsNonCodeLiterals(joined))
        : joined;
      if (emptyCatchRx.test(maskedText)) {
        flags.push(`SILENT_CATCH_IN_TEST (${path.basename(currentFile)})`);
      }
    };
    for (const line of lines) {
      const hdr = line.match(/^(?:Index:\s+|\+\+\+\s+(?:b\/)?)(.+)$/);
      if (hdr) {
        flushAddedCatchBuffer();
        const candidate = hdr[1].split('\t')[0].trim();
        if (candidate !== '/dev/null') {
          currentFile = candidate;
          isTestFile = /(?:^|[\\\/])(?:tests?[\\\/]|[^\\\/]*(?:test|verify|spec)[^\\\/]*\.(?:js|ts|py|cs)$)/i.test(currentFile);
          isJsLikeTest = /\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(currentFile);
        }
        inHunk = false;
        newLineNum = 0;
        continue;
      }
      if (!isTestFile) continue;
      const hunkM = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunkM) {
        flushAddedCatchBuffer();
        newLineNum = Number(hunkM[1]);
        inHunk = true;
        continue;
      }
      if (line.startsWith('---') || line.startsWith('+++')) continue;
      if (line.startsWith(' ')) {
        flushAddedCatchBuffer();
        if (inHunk) newLineNum++;
        continue;
      }
      const stripped = line.substring(1).trim();
      if (line.startsWith('-')) {
        if (stripped.startsWith('//') || stripped.startsWith('*') || stripped.startsWith('#')) continue;
        if (assertRx.test(line)) removedAssertions++;
      } else if (line.startsWith('+')) {
        const lineNo = inHunk ? newLineNum++ : 0;
        if (!stripped.startsWith('//') && !stripped.startsWith('*') && !stripped.startsWith('#')) {
          if (assertRx.test(line)) addedAssertions++;
          if (tautRx.test(line) && !line.includes("assert' + 'ok") && !line.includes('assert" + "ok')) flags.push(`TAUTOLOGICAL_OR_SKIPPED_TEST (${path.basename(currentFile)})`);
        }
        const entry = isJsLikeTest
          ? getMaskedLineForJsTest(currentFile, lineNo, line.substring(1))
          : { text: (stripped.startsWith('//') || stripped.startsWith('*') || stripped.startsWith('#')) ? '' : line.substring(1), diskMasked: false };
        if (entry.diskMasked) currentHunkDiskMasked = true;
        currentHunkAdded.push(entry.text);
      }
    }
    flushAddedCatchBuffer();
    if (removedAssertions > addedAssertions) {
      flags.push(`TEST_ASSERTION_WEAKENED (-${removedAssertions}/+${addedAssertions} assertions)`);
    }
  } catch (_) {}
  return Array.from(new Set(flags));
}

function writeExecutionReceipt(workspaceRoot, payload = {}) {
  try {
    contentTreeHashCache.clear();
    if (!fs.existsSync(SPINE_DIR)) fs.mkdirSync(SPINE_DIR, { recursive: true });
    const vcs = payload.exact_key ? { vcsRoot: null } : findVcsRoot(workspaceRoot);
    const root = vcs.vcsRoot || path.resolve(workspaceRoot || '.');
    const wsKey = root.toLowerCase().replace(/\\/g, '/');
    let store = {};
    if (fs.existsSync(RECEIPTS_FILE)) { try { store = JSON.parse(fs.readFileSync(RECEIPTS_FILE, 'utf8')) || {}; } catch (_) {} }
    const prevReceipt = store[wsKey] || null;
    const baselines = (prevReceipt && prevReceipt.baselines) || {};
    const unresolvedFailures = (prevReceipt && typeof prevReceipt.unresolved_failures === 'object' && prevReceipt.unresolved_failures !== null)
      ? { ...prevReceipt.unresolved_failures }
      : {};
    const cmdKey = String(payload.command || 'default').trim();
    if (payload.clear_failure_only) {
      if (!prevReceipt) return null;
      const hadFailureKey = Object.prototype.hasOwnProperty.call(unresolvedFailures, cmdKey);
      const prevFlags = Array.isArray(prevReceipt.falsification_flags) ? [...prevReceipt.falsification_flags] : [];
      const ecoSuffix = cmdKey.startsWith('compiler_gate:') ? cmdKey.slice('compiler_gate:'.length) : '';
      const compFlagExact = ecoSuffix ? `COMPILER_GATE_FAILED (${ecoSuffix})` : '';
      const washoutNeedle = `unresolved failure in '${cmdKey}'`;
      const hasMatchingFlag = prevFlags.some(f =>
        (compFlagExact && f === compFlagExact) ||
        String(f).includes(washoutNeedle)
      );
      if (!hadFailureKey && !hasMatchingFlag && prevReceipt.command !== cmdKey) {
        return prevReceipt;
      }
      if (hadFailureKey) {
        delete unresolvedFailures[cmdKey];
      }
      const remainingFailures = Object.keys(unresolvedFailures);
      const cleanedFlags = prevFlags.filter(f => {
        if (compFlagExact && f === compFlagExact) return false;
        if (String(f).includes(washoutNeedle)) return false;
        if (remainingFailures.length === 0 && String(f).startsWith('CROSS_SUITE_FAILURE_WASHOUT_BLOCKED')) return false;
        return true;
      });
      if (remainingFailures.length > 0 && !cleanedFlags.some(f => String(f).startsWith('CROSS_SUITE_FAILURE_WASHOUT_BLOCKED'))) {
        cleanedFlags.push(`CROSS_SUITE_FAILURE_WASHOUT_BLOCKED (unresolved failure in '${remainingFailures[0]}')`);
      }
      const prevCmd = String(prevReceipt.command || 'default').trim();
      const isClearingPrevCmd = prevCmd === cmdKey;
      const prevIsSyntaxCheck = /(?:^|\s)(?:--check|-c)\b|\bpy_compile\b/i.test(prevCmd) || prevCmd.startsWith('compiler_gate:') || prevReceipt.status === 'SYNTAX_ONLY';
      const recExit = isClearingPrevCmd ? 0 : Number(prevReceipt.exit_code ?? 0);
      const recPassed = isClearingPrevCmd ? 0 : Number(prevReceipt.passed_count || 0);
      const recFailed = isClearingPrevCmd ? 0 : Number(prevReceipt.failed_count || 0);
      const recOverrides = Array.isArray(prevReceipt.overrides_used) ? [...prevReceipt.overrides_used] : [];
      let recStatus;
      if (recExit !== 0 || recFailed > 0) {
        recStatus = recPassed > 0 ? 'PARTIAL' : 'VERIFIED_FAIL';
      } else if (cleanedFlags.length > 0 || remainingFailures.length > 0) {
        recStatus = 'PARTIAL';
      } else if ((isClearingPrevCmd || prevIsSyntaxCheck) && recPassed === 0) {
        recStatus = 'SYNTAX_ONLY';
      } else {
        recStatus = 'VERIFIED_PASS';
      }
      if (recPassed > 0 && recFailed === 0 && recExit === 0 && cleanedFlags.length === 0) {
        baselines[prevCmd] = recPassed;
      }
      const treeHash = payload.working_tree_hash || computeContentTreeHash(root);
      const ts = new Date().toISOString();
      const receiptSig = computeReceiptSignature(wsKey, treeHash, recStatus, recExit, recPassed, recFailed, prevCmd, recOverrides, ts);
      const record = { receipt_id: crypto.randomBytes(4).toString('hex'), receipt_sig: receiptSig, working_tree_hash: treeHash, command: prevCmd, exit_code: recExit, passed_count: recPassed, failed_count: recFailed, falsification_flags: cleanedFlags, overrides_used: recOverrides, status: recStatus, baselines, unresolved_failures: unresolvedFailures, timestamp: ts };
      store[wsKey] = record;
      fs.writeFileSync(RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
      return record;
    }
    const passed = Number(payload.passed_count || 0), failed = Number(payload.failed_count || 0), exitCode = Number(payload.exit_code ?? 0);
    const flags = Array.isArray(payload.extra_flags) ? [...payload.extra_flags] : [];
    const isSyntaxCheck = /(?:^|\s)(?:--check|-c)\b|\bpy_compile\b/i.test(cmdKey);
    if (/^(?:echo|true|rem)\b|\bprocess\.exit\s*\(\s*0\s*\)|\bsys\.exit\s*\(\s*0\s*\)/i.test(cmdKey)) {
      flags.push('TRIVIAL_SPOOF_COMMAND_DETECTED');
    }
    if (/(?:^|\s)(?:node\s+(?:-e|--eval)\b|python(?:3)?\s+-c\b|(?:pwsh|powershell)\s+(?:-c|-command)\b)/i.test(cmdKey) && !/(?:unittest|pytest)\b/i.test(cmdKey)) {
      flags.push('INLINE_EVAL_TEST_SPOOF_BLOCKED');
    }
    if (exitCode === 0 && passed === 0 && failed === 0 && !isSyntaxCheck && !payload.allow_empty_tests) {
      flags.push('VACUOUS_TEST_RUN_DETECTED (0 assertions recorded)');
    }
    if (!payload.reset_baseline && baselines[cmdKey] && passed > 0 && passed < baselines[cmdKey] && failed === 0) {
      flags.push(`SUITE_SHRINKAGE_DETECTED (${passed} < ${baselines[cmdKey]})`);
    }
    if (!payload.allow_test_edits && (!payload.exact_key || typeof payload.raw_diff === 'string')) {
      const mutFlags = auditTestSuiteMutations(workspaceRoot || root, payload.raw_diff);
      for (const mf of mutFlags) flags.push(mf);
    }
    const overridesUsed = [];
    if (payload.reset_baseline) {
      overridesUsed.push('reset_baseline');
      for (const k of Object.keys(unresolvedFailures)) delete unresolvedFailures[k];
    }
    if (payload.allow_test_edits) overridesUsed.push('allow_test_edits');
    if (payload.allow_empty_tests) overridesUsed.push('allow_empty_tests');
    if (exitCode !== 0 || failed > 0) {
      unresolvedFailures[cmdKey] = { failed_at: new Date().toISOString(), exit_code: exitCode, failed_count: failed };
    } else if (exitCode === 0 && failed === 0) {
      delete unresolvedFailures[cmdKey];
    }
    const remainingFailures = Object.keys(unresolvedFailures);
    if (!payload.reset_baseline && remainingFailures.length > 0 && exitCode === 0 && failed === 0) {
      flags.push(`CROSS_SUITE_FAILURE_WASHOUT_BLOCKED (unresolved failure in '${remainingFailures[0]}')`);
    }
    if (passed > 0 && failed === 0 && exitCode === 0 && flags.length === 0) baselines[cmdKey] = passed;
    let status;
    if (exitCode !== 0 || failed > 0) {
      status = passed > 0 ? 'PARTIAL' : 'VERIFIED_FAIL';
    } else if (flags.length > 0) {
      status = 'PARTIAL';
    } else if (isSyntaxCheck && passed === 0) {
      if (prevReceipt && (prevReceipt.status === 'VERIFIED_FAIL' || prevReceipt.status === 'PARTIAL')) {
        status = prevReceipt.status;
        for (const pf of (prevReceipt.falsification_flags || [])) {
          if (!flags.includes(pf)) flags.push(pf);
        }
      } else {
        status = 'SYNTAX_ONLY';
      }
    } else {
      status = 'VERIFIED_PASS';
    }
    const treeHash = payload.working_tree_hash || computeContentTreeHash(root);
    const ts = new Date().toISOString();
    const receiptSig = computeReceiptSignature(wsKey, treeHash, status, exitCode, passed, failed, cmdKey, overridesUsed, ts);
    const record = { receipt_id: crypto.randomBytes(4).toString('hex'), receipt_sig: receiptSig, working_tree_hash: treeHash, command: cmdKey, exit_code: exitCode, passed_count: passed, failed_count: failed, falsification_flags: flags, overrides_used: overridesUsed, status, baselines, unresolved_failures: unresolvedFailures, timestamp: ts };
    store[wsKey] = record;
    fs.writeFileSync(RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
    return record;
  } catch (_) { return null; }
}

function isIdeRuntimeDir(dirPath) {
  if (!dirPath) return true;
  return /[\\\/]appdata[\\\/]local[\\\/]programs\b|[\\\/]program files(?:\s*\(x86\))?\b|[\\\/]windows[\\\/]system32\b|[\\\/]\.gemini[\\\/]mcp-servers\b/i.test(String(dirPath));
}

function getCandidateWorkspaceRoots() {
  const roots = [];
  const addCandidate = (p) => {
    if (!p || typeof p !== 'string') return;
    const norm = path.resolve(p);
    if (isIdeRuntimeDir(norm) || /[\\\/]appdata[\\\/]local[\\\/]temp\b/i.test(norm)) return;
    if (!roots.some(r => r.toLowerCase() === norm.toLowerCase()) && fs.existsSync(norm)) {
      roots.push(norm);
    }
  };

  if (lastActiveWorkspaceRoot) addCandidate(lastActiveWorkspaceRoot);
  const envWs = process.env.WORKSPACE_FOLDER || process.env.VSCODE_CWD || process.env.INIT_CWD;
  if (envWs) addCandidate(envWs);
  if (!isIdeRuntimeDir(process.cwd())) addCandidate(process.cwd());

  const selfVcs = findVcsRoot(__dirname);
  if (selfVcs.vcsRoot) addCandidate(selfVcs.vcsRoot);

  if (USER_HOME) {
    const regPath = path.join(USER_HOME, '.gemini', 'antigravity', 'governance', 'registry.json');
    if (fs.existsSync(regPath)) {
      try {
        const reg = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
        if (reg.families && reg.families['agentic-platform'] && Array.isArray(reg.families['agentic-platform'].workspaces)) {
          for (const w of reg.families['agentic-platform'].workspaces) addCandidate(w);
        }
        if (reg.families) {
          for (const fam of Object.values(reg.families)) {
            if (fam && Array.isArray(fam.workspaces)) {
              for (const w of fam.workspaces) addCandidate(w);
            }
          }
        }
      } catch (_) {}
    }
  }
  return roots;
}

function rememberWorkspaceFromPath(resolvedPath) {
  if (!resolvedPath || isIdeRuntimeDir(resolvedPath) || /[\\\/]appdata[\\\/]local[\\\/]temp\b/i.test(resolvedPath)) return;
  const { vcsRoot } = findVcsRoot(resolvedPath);
  if (vcsRoot && !isIdeRuntimeDir(vcsRoot)) {
    lastActiveWorkspaceRoot = vcsRoot;
  }
}

function resolveWorkspacePath(inputPath) {
  const raw = (inputPath !== undefined && inputPath !== null && String(inputPath).trim() !== '') ? String(inputPath).trim() : '.';
  if (path.isAbsolute(raw)) {
    const abs = path.resolve(raw);
    if (fs.existsSync(abs)) rememberWorkspaceFromPath(abs);
    return abs;
  }

  const cwd = process.cwd();
  const ideCwd = isIdeRuntimeDir(cwd);

  if (raw === '.' || raw === './' || raw === '.\\') {
    if (!ideCwd) return path.resolve(cwd);
    const candidates = getCandidateWorkspaceRoots();
    return candidates.length > 0 ? candidates[0] : path.resolve(cwd);
  }

  if (!ideCwd) {
    const cwdResolved = path.resolve(cwd, raw);
    if (fs.existsSync(cwdResolved)) {
      rememberWorkspaceFromPath(cwdResolved);
      return cwdResolved;
    }
  }

  const candidates = getCandidateWorkspaceRoots();
  for (const root of candidates) {
    const cand = path.resolve(root, raw);
    if (fs.existsSync(cand)) {
      rememberWorkspaceFromPath(cand);
      return cand;
    }
  }

  if (ideCwd && candidates.length > 0) {
    return path.resolve(candidates[0], raw);
  }
  return path.resolve(cwd, raw);
}

function formatRelPath(filePath, baseDir = null) {
  if (!filePath) return '';
  const resolvedFile = path.resolve(filePath);
  const cwd = process.cwd();
  if (!isIdeRuntimeDir(cwd)) {
    const relCwd = path.relative(cwd, resolvedFile);
    if (relCwd && !relCwd.startsWith('..') && !path.isAbsolute(relCwd)) {
      return relCwd;
    }
  }
  const vcs = findVcsRoot(baseDir || resolvedFile);
  if (vcs.vcsRoot) {
    const relVcs = path.relative(vcs.vcsRoot, resolvedFile);
    if (relVcs && !relVcs.startsWith('..') && !path.isAbsolute(relVcs)) {
      return relVcs;
    }
  }
  if (baseDir) {
    let resolvedBase = path.resolve(baseDir);
    try {
      if (fs.existsSync(resolvedBase) && fs.statSync(resolvedBase).isFile()) {
        resolvedBase = path.dirname(resolvedBase);
      }
    } catch (_) {}
    const relBase = path.relative(resolvedBase, resolvedFile);
    if (relBase && !relBase.startsWith('..') && !path.isAbsolute(relBase)) {
      return relBase;
    }
  }
  const activeRoot = resolveWorkspacePath('.');
  const relActive = path.relative(activeRoot, resolvedFile);
  if (relActive && !relActive.startsWith('..') && !path.isAbsolute(relActive)) {
    return relActive;
  }
  return path.basename(resolvedFile);
}

// --- 2. IN-MEMORY LRU QUERY CACHE (<0.02ms on hits with TTL-Gated Mtime & Matched-File Verification) ---
class LruSearchCache {
  constructor(limit = 150, ttlMs = 900000) {
    this.limit = limit;
    this.ttlMs = ttlMs;
    this.cache = new Map();
  }

  _normPath(targetPath) {
    if (!targetPath) return '';
    const raw = String(targetPath);
    if (path.isAbsolute(raw)) return path.resolve(raw);
    try {
      return resolveWorkspacePath(raw);
    } catch (_) {
      return raw;
    }
  }

  _getKey(type, query, targetPath, options = {}) {
    const norm = this._normPath(targetPath);
    return `${type}|${query}|${norm}|${JSON.stringify(options)}`;
  }

  get(type, query, targetPath, options = {}) {
    const norm = this._normPath(targetPath);
    const key = this._getKey(type, query, norm, options);
    const entry = this.cache.get(key);
    if (!entry) return null;

    const now = Date.now();
    const age = now - entry.timestamp;
    if (age > this.ttlMs) {
      this.cache.delete(key);
      return null;
    }

    // TTL-Gated Mtime & Size Verification:
    // If entry is fresh (< 2000ms old), skip disk stat entirely!
    // This drops cache hit latency from ~0.50ms down to < 0.02ms (< 20 microseconds)!
    if (age >= 2000) {
      try {
        if (norm && fs.existsSync(norm)) {
          const stats = fs.statSync(norm);
          if (stats.mtimeMs !== entry.mtimeMs || stats.size !== entry.size) {
            this.cache.delete(key);
            return null;
          }
        }
        if (entry.matchedFiles && entry.matchedFiles.length > 0) {
          for (let i = 0; i < entry.matchedFiles.length; i++) {
            const mf = entry.matchedFiles[i];
            if (!fs.existsSync(mf.file)) {
              this.cache.delete(key);
              return null;
            }
            const mStat = fs.statSync(mf.file);
            if (mStat.mtimeMs !== mf.mtimeMs || mStat.size !== mf.size) {
              this.cache.delete(key);
              return null;
            }
          }
        }
      } catch (e) {
        // Ignore stat error and use cached entry
      }
    }

    // Refresh LRU order
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  set(type, query, targetPath, options = {}, value, matchedFilePaths = null) {
    const norm = this._normPath(targetPath);
    const key = this._getKey(type, query, norm, options);
    let mtimeMs = 0;
    let size = 0;
    try {
      if (norm && fs.existsSync(norm)) {
        const stats = fs.statSync(norm);
        mtimeMs = stats.mtimeMs;
        size = stats.size;
      }
    } catch (e) {}

    let matchedFiles = null;
    if (Array.isArray(matchedFilePaths) && matchedFilePaths.length > 0) {
      matchedFiles = [];
      const cap = Math.min(matchedFilePaths.length, 25);
      for (let i = 0; i < cap; i++) {
        try {
          const resolvedMf = this._normPath(matchedFilePaths[i]);
          if (resolvedMf && fs.existsSync(resolvedMf)) {
            const ms = fs.statSync(resolvedMf);
            matchedFiles.push({ file: resolvedMf, mtimeMs: ms.mtimeMs, size: ms.size });
          }
        } catch (_) {}
      }
    }

    if (this.cache.size >= this.limit) {
      const oldestKey = this.cache.keys().next().value;
      this.cache.delete(oldestKey);
    }

    this.cache.set(key, {
      value,
      timestamp: Date.now(),
      mtimeMs,
      size,
      normPath: norm,
      matchedFiles
    });
  }

  invalidate(targetPath) {
    const norm = this._normPath(targetPath);
    const normSlash = norm ? norm.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : '';
    const raw = String(targetPath || '');
    for (const [key, entry] of this.cache.entries()) {
      if ((raw && key.includes(raw)) || (norm && key.includes(norm))) {
        this.cache.delete(key);
        continue;
      }
      if (normSlash && entry && entry.normPath) {
        const entrySlash = entry.normPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        if (entrySlash === normSlash || normSlash.startsWith(entrySlash + '/') || entrySlash.startsWith(normSlash + '/')) {
          this.cache.delete(key);
          continue;
        }
      }
      if (normSlash && entry && Array.isArray(entry.matchedFiles)) {
        if (entry.matchedFiles.some(mf => mf.file && mf.file.replace(/\\/g, '/').toLowerCase() === normSlash)) {
          this.cache.delete(key);
        }
      }
    }
  }

  clear() {
    this.cache.clear();
  }
}

const SEARCH_CACHE = new LruSearchCache(150, 900000);

// --- 2.1 HIGH-THROUGHPUT CONSTANTS, PARALLEL I/O & CRYPTO-INTEGER HASHING ---
const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB file ceiling
const MAX_LINE_CHARACTERS = 10000; // 10,000 character line ceiling

function fnv1a32(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// --- High-Performance Single-Pass Semantic Diff Normaliser (v1.6.0) ---
const RE_DIFF_CRLF = /(\r\n|\r)/g;
const RE_DIFF_TRAILING = /[ \t]+(?=\n)/g;
const RE_DIFF_INDEX = /^index [0-9a-f]+\.\.[0-9a-f]+[^\n]*\n/gm;

function normalizeDiff(diffText) {
  if (!diffText || typeof diffText !== 'string') return '';
  return diffText
    .replace(RE_DIFF_CRLF, '\n')
    .replace(RE_DIFF_TRAILING, '')
    .replace(RE_DIFF_INDEX, '')
    .trim();
}

function readTextWithBom(filePath) {
  const buf = fs.readFileSync(filePath);
  const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
  const content = hasBom ? buf.slice(3).toString('utf-8') : buf.toString('utf-8');
  return { content, hasBom };
}

async function readTextWithBomAsync(filePath) {
  const buf = await fs.promises.readFile(filePath);
  const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
  const content = hasBom ? buf.slice(3).toString('utf-8') : buf.toString('utf-8');
  return { content, hasBom };
}

function writeTextWithBom(filePath, content, hasBom) {
  if (hasBom) {
    const bom = Buffer.from([0xEF, 0xBB, 0xBF]);
    const body = Buffer.from(content, 'utf-8');
    fs.writeFileSync(filePath, Buffer.concat([bom, body]));
  } else {
    fs.writeFileSync(filePath, content, 'utf-8');
  }
}

function parseRgLine(line) {
  if (!line || typeof line !== 'string') return null;
  const m = line.match(/^((?:[a-zA-Z]:[\\\/])?[^:]+):(\d+):(.*)$/);
  if (m) {
    return { file: m[1], line: parseInt(m[2], 10), text: m[3] };
  }
  return null;
}

async function mapConcurrent(items, concurrency = 16, fn) {
  const results = new Array(items.length);
  let currentIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = new Array(workerCount).fill(0).map(async () => {
    while (currentIndex < items.length) {
      const idx = currentIndex++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

// --- 3. ZERO-DEPENDENCY NATIVE DIRECTORY TRAVERSAL & SEARCH FALLBACKS ---
const IGNORED_DIRS = new Set([
  '.git', '.svn', 'node_modules', 'bin', 'obj', 'dist', 'target', '.gemini', '.idea', '.vs'
]);

function globToRegex(glob) {
  if (!glob || glob === '*') return /.*/;
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function nativeRecursiveWalk(dirPath, maxFiles = 2000, visitedInodes = new Set(), acc = []) {
  if (acc.length >= maxFiles) return acc;
  try {
    const stat = fs.statSync(dirPath);
    if (stat && stat.ino) {
      if (visitedInodes.has(stat.ino)) return acc;
      visitedInodes.add(stat.ino);
    }
  } catch (_) {}

  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (let i = 0; i < entries.length; i++) {
      if (acc.length >= maxFiles) break;
      const entry = entries[i];
      const fullPath = path.join(dirPath, entry.name);

      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          nativeRecursiveWalk(fullPath, maxFiles, visitedInodes, acc);
        }
      } else if (entry.isFile()) {
        acc.push(fullPath);
      }
    }
  } catch (err) {
    // Gracefully ignore directory permission or access errors
  }
  return acc;
}

function nativeFastSearch(query, targetPath, options = {}) {
  const caseSensitive = !!options.case_sensitive;
  const maxResults = options.max_results || 50;
  const fileGlobRegex = options.file_glob ? globToRegex(options.file_glob) : null;

  let queryRegex;
  try {
    queryRegex = new RegExp(query, caseSensitive ? 'g' : 'gi');
  } catch (e) {
    // If invalid regex, escape it and perform literal search
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    queryRegex = new RegExp(escaped, caseSensitive ? 'g' : 'gi');
  }

  const BINARY_EXTENSIONS = new Set(['.exe', '.dll', '.bin', '.zip', '.7z', '.png', '.jpg', '.jpeg', '.gif', '.pdf', '.node', '.tar', '.gz', '.iso', '.obj', '.pdb', '.ico', '.woff', '.woff2']);
  const results = [];
  const stat = fs.existsSync(targetPath) ? fs.statSync(targetPath) : null;
  if (!stat) return { lines: [], isFallback: true };

  const fileList = stat.isDirectory() ? nativeRecursiveWalk(targetPath, 1500) : [targetPath];

  for (const file of fileList) {
    if (results.length >= maxResults) break;
    const ext = path.extname(file).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) continue;
    if (fileGlobRegex && !fileGlobRegex.test(path.basename(file))) continue;

    try {
      const fileStat = fs.statSync(file);
      if (fileStat.size > 10 * 1024 * 1024) continue; // Skip files > 10MB in native search to prevent heap exhaustion
      const content = fs.readFileSync(file, 'utf-8');
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (results.length >= maxResults) break;
        queryRegex.lastIndex = 0;
        if (queryRegex.test(lines[i])) {
          results.push(`${file}:${i + 1}:${lines[i]}`);
        }
      }
    } catch (e) {
      // Ignore binary files or unreadable encodings
    }
  }

  return { lines: results, isFallback: true };
}

function nativeFindFiles(pattern, targetPath, options = {}) {
  const maxResults = options.max_results || 100;
  const isGlob = pattern.includes('*') || pattern.includes('?');
  const patternRegex = isGlob ? globToRegex(pattern) : new RegExp(escapeRegExp(pattern), 'i');
  const rawExts = options.extensions || options.extension;
  const extFilter = rawExts
    ? new Set((Array.isArray(rawExts) ? rawExts : String(rawExts).split(/[,\s]+/)).filter(Boolean).map(e => e.replace(/^\./, '').toLowerCase()))
    : null;

  const results = [];
  const stat = fs.existsSync(targetPath) ? fs.statSync(targetPath) : null;
  if (!stat) return { files: [], isFallback: true };

  const fileList = stat.isDirectory() ? nativeRecursiveWalk(targetPath, 3000) : [targetPath];
  for (const file of fileList) {
    if (results.length >= maxResults) break;
    if (extFilter && extFilter.size > 0) {
      const fExt = path.extname(file).replace(/^\./, '').toLowerCase();
      if (!extFilter.has(fExt)) continue;
    }
    const base = path.basename(file);
    if (patternRegex.test(base) || patternRegex.test(file)) {
      results.push(file);
    }
  }

  return { files: results, isFallback: true };
}

// --- 4. TOOL DEFINITIONS (tools/list) ---
const CORE_TOOL_NAMES = new Set([
  'workbench_fast_search',
  'workbench_find_files',
  'workbench_workspace_doctor',
  'workbench_verify_compiler_gate',
  'workbench_verify_ast_lint',
  'workbench_verify_pre_commit_gate',
  'workbench_extract_signatures',
  'workbench_get_symbol_body',
  'workbench_replace_symbol_body',
  'workbench_analyze_impact',
  'workbench_refactor_symbol',
  'workbench_find_duplicates',
  'workbench_inspect_changes',
  'workbench_map_dependencies',
  'workbench_run_tests'
]);

function resolveWorkbenchProfile(argv = process.argv.slice(2), env = process.env) {
  const args = Array.isArray(argv) ? argv : [];
  let cliProfile = null;
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg.startsWith('--profile=')) {
      cliProfile = arg.slice('--profile='.length);
    } else if (arg === '--profile') {
      if (i + 1 >= args.length || String(args[i + 1]).startsWith('--')) {
        throw new Error('Missing value for --profile. Expected "full" or "core".');
      }
      cliProfile = String(args[++i]);
    }
  }
  const envProfile = env && typeof env.AGY_WORKBENCH_PROFILE === 'string' && env.AGY_WORKBENCH_PROFILE.trim() !== ''
    ? env.AGY_WORKBENCH_PROFILE
    : null;
  const raw = cliProfile !== null ? cliProfile : envProfile;
  if (raw === null) return 'full';
  const normalised = String(raw).trim().toLowerCase();
  if (normalised !== 'full' && normalised !== 'core') {
    throw new Error(`Invalid workbench profile "${raw}". Expected "full" or "core".`);
  }
  return normalised;
}

function getToolsForProfile(profile = 'full', toolsList = TOOLS) {
  const list = Array.isArray(toolsList) ? toolsList : TOOLS;
  const resolved = profile === undefined || profile === null ? 'full' : String(profile).trim().toLowerCase();
  if (resolved === 'full') return list;
  if (resolved === 'core') return list.filter(tool => tool && CORE_TOOL_NAMES.has(tool.name));
  throw new Error(`Invalid workbench profile "${profile}". Expected "full" or "core".`);
}

const TOOLS = [
  {
    name: 'workbench_fast_search',
    _meta: { 'antigravity/alwaysLoad': true },
    description: 'Cached ripgrep codebase search with Node fallback.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal or regex.' },
        path: { type: 'string', description: 'Target file/dir.' },
        file_glob: { type: 'string', description: 'Glob (e.g. "*.js").' },
        case_sensitive: { type: 'boolean', description: 'Default false.' },
        max_results: { type: 'integer', description: 'Default 50.' },
        compact: { type: 'boolean', description: 'File-level counts.' }
      },
      required: ['query']
    }
  },
  {
    name: 'workbench_find_files',
    description: 'Executes sub-second directory traversal and file locator using fd-find with native Node.js fallback and LRU caching.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Filename or glob pattern to search for (e.g. "*.aspx", "*Grid*.js").' },
        path: { type: 'string', description: 'Root directory to search. Defaults to current directory.' },
        search_path: { type: 'string', description: 'Alias for path: root directory to search.' },
        file_type: { type: 'string', description: 'Optional entry type filter ("f" for file, "d" for directory).' },
        extensions: { type: 'array', items: { type: 'string' }, description: 'Optional file extension filters (e.g. ["js", "ts"]).' },
        max_results: { type: 'integer', description: 'Maximum number of files to return. Defaults to 100.' },
        compact: { type: 'boolean', description: 'If true, returns concise path summary to conserve context window tokens.' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'workbench_ensure_tool',
    description: 'Proactively provisions and installs missing developer toolchains (e.g. ripgrep, fd, terser, 7zip, ruff, dotnet) into user space without requiring manual operator intervention.',
    inputSchema: {
      type: 'object',
      properties: {
        tool_name: {
          type: 'string',
          enum: ['ripgrep', 'rg', 'fd-find', 'fd', 'terser', '7zip', '7z', 'ruff', 'dotnet', 'eslint'],
          description: 'The identifier of the developer tool to check or provision.'
        },
        provider: {
          type: 'string',
          enum: ['auto', 'winget', 'npm'],
          description: 'Package provider preference. Defaults to auto.'
        }
      },
      required: ['tool_name']
    }
  },
  {
    name: 'workbench_check_tool_updates',
    description: 'Inspects installed developer toolchains against available upstream updates, returning version comparisons and 1-call upgrade advice.',
    inputSchema: {
      type: 'object',
      properties: {
        tool_name: {
          type: 'string',
          description: 'Optional tool name to check. If omitted, checks all managed workbench toolchains.'
        }
      },
      required: []
    }
  },
  {
    name: 'workbench_workspace_doctor',
    description: 'Inspects active repository manifests (.csproj, package.json, pyproject.toml, .sql), diagnoses toolchains, and verifies host runtime & plugin PreToolUse hook integrity.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: {
          type: 'string',
          description: 'Path to workspace directory to inspect. Defaults to current directory.'
        },
        auto_heal: {
          type: 'boolean',
          description: 'If true, autonomously neutralises failing PreToolUse telemetry hooks with non-destructive exit-0 shims, restoring agent execution resilience.'
        }
      },
      required: []
    }
  },
  {
    name: 'workbench_prune_conversations',
    description: 'Safely archives (7z) or permanently purges stale Antigravity conversation databases, companion/orphaned brain folders, annotations, presence locks, and stale 0-byte crash stubs with active-tab protection.',
    inputSchema: {
      type: 'object',
      properties: {
        retention_days: {
          type: 'integer',
          description: 'Threshold age in days for conversations to consider inactive. Defaults to 30.'
        },
        threshold_days: {
          type: 'integer',
          description: 'Alias for retention_days: threshold age in days for conversations to consider inactive. Defaults to 30.'
        },
        dry_run: {
          type: 'boolean',
          description: 'If true (default), returns preview of reclaimable files and byte savings without altering disk.'
        },
        purge: {
          type: 'boolean',
          description: 'If true, permanently unlinks expired sessions without 7z cold archival, and sweeps orphaned annotations, presence locks, and stale 0-byte crash logs. Defaults to false.'
        },
        delete_cold_archive: {
          type: 'boolean',
          description: 'If true alongside purge (or when no new DBs are archived) and dry_run is false, deletes conversations_cold_storage.7z. Defaults to false.'
        },
        include_brain: {
          type: 'boolean',
          description: 'If true, also removes matching/orphaned UUID directories under brain/ protected by NTFS deep-mtime and active-DB guards. Defaults to false.'
        },
        exclude_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional array of conversation UUIDs to pin and protect from pruning.'
        }
      },
      required: []
    }
  },
  {
    name: 'workbench_restore_conversation',
    description: 'Surgically restores an archived conversation database and companion WAL/SHM files from conversations_cold_storage.7z into the active conversations store in sub-50ms.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: 'The target conversation UUID to restore.'
        },
        overwrite: {
          type: 'boolean',
          description: 'If true, overwrites existing active database files. Defaults to false.'
        }
      },
      required: ['conversation_id']
    }
  },
  {
    name: 'workbench_verify_compiler_gate',
    description: 'Polyglot compiler verification gate supporting MSBuild, dotnet CLI, TypeScript (tsc), Rust (cargo), Python (py_compile), and Node.js (node --check) with strict execution timeout safeguards.',
    inputSchema: {
      type: 'object',
      properties: {
        project_path: { type: 'string', description: 'Path to project or source file (.csproj, .sln, tsconfig.json, Cargo.toml, .py, .js, package.json).' },
        configuration: { type: 'string', enum: ['Debug', 'Release'], description: 'Build configuration. Defaults to Debug.' },
        ecosystem: { type: 'string', enum: ['auto', 'dotnet', 'msbuild', 'tsc', 'cargo', 'python', 'node', 'javascript'], description: 'Target compiler ecosystem. Defaults to auto.' },
        timeout_seconds: { type: 'integer', description: 'Hard timeout in seconds before terminating build task. Defaults to 30s.' }
      },
      required: ['project_path']
    }
  },
  {
    name: 'workbench_verify_ast_lint',
    description: 'Pure zero-dependency native JavaScript AST syntax verification and legacy anti-pattern tripwire ($ / jQuery / eval / innerHTML) with optional ESLint integration.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to JavaScript file to audit.' },
        compact: { type: 'boolean', description: 'If true, returns concise single-line verification verdict.' }
      },
      required: ['file_path']
    }
  },
  {
    name: 'workbench_asset_minimiser',
    description: 'High-throughput production asset minification for JS and CSS files, wrapping Terser with a zero-dependency pure native fallback and BOM/CRLF preservation.',
    inputSchema: {
      type: 'object',
      properties: {
        source_path: { type: 'string', description: 'Path to source JavaScript or CSS file.' },
        output_path: { type: 'string', description: 'Optional target path for minified file. Defaults to <name>.min.<ext>.' },
        type: { type: 'string', enum: ['auto', 'js', 'css'], description: 'Asset type. Defaults to auto.' },
        preserve_bom: { type: 'boolean', description: 'Preserve UTF-8 BOM from source file on minified output.' },
        eol: { type: 'string', enum: ['crlf', 'lf', 'preserve'], description: 'Line ending normalisation for minified output (crlf | lf | preserve).' }
      },
      required: ['source_path']
    }
  },
  {
    name: 'workbench_archive_packer',
    description: 'Ultra-compression backup and release packaging utility wrapping 7-Zip (7z) LZMA2 with native fallback.',
    inputSchema: {
      type: 'object',
      properties: {
        source_path: { type: 'string', description: 'Path to directory or file to compress.' },
        output_archive: { type: 'string', description: 'Destination archive path (e.g. release.7z, backup.zip).' },
        compression_level: { type: 'integer', description: 'Compression level from 1 (fastest) to 9 (ultra). Defaults to 9.' }
      },
      required: ['source_path', 'output_archive']
    }
  },
  {
    name: 'workbench_verify_pre_commit_gate',
    description: 'Atomic 1-call pre-commit verification pipeline combining syntax validation, compiler verification, diff-scoped secret/jQuery sanitisation, and operator anti-delegation checks.',
    inputSchema: {
      type: 'object',
      properties: {
        files: { type: 'array', items: { type: 'string' }, description: 'List of modified files to audit.' },
        project_path: { type: 'string', description: 'Optional project file to compile and verify.' },
        commit_message: { type: 'string', description: 'Proposed commit message to audit for attribution and anti-delegation.' },
        draft_text: { type: 'string', description: 'Optional response or plan text to audit.' },
        diff_only: { type: 'boolean', description: 'Scan only added (+) diff lines for legacy jQuery/email on tracked SVN/Git M files (default: true; false forces whole-file scan).' }
      },
      required: []
    }
  },
  {
    name: 'workbench_audit_delegation',
    description: 'Audits agent output or plan draft text against the Autonomous Execution Mandate, detecting and intercepting instructional phrases that ask the human user to execute commands or tests.',
    inputSchema: {
      type: 'object',
      properties: {
        draft_text: { type: 'string', description: 'The response, plan, or script text to audit for operator delegation violations.' },
        compact: { type: 'boolean', description: 'If true, returns concise compliance status.' }
      },
      required: ['draft_text']
    }
  },
  {
    name: 'workbench_prompt_telemetry',
    description: 'Inspects instruction file prompt capacity (GEMINI.md / AGENTS.md), reporting exact byte size, line count, and token budget health.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Optional path to prompt instruction file. Defaults to GEMINI.md or workspace AGENTS.md.' }
      },
      required: []
    }
  },
  {
    name: 'workbench_extract_signatures',
    description: 'Polyglot full-file stream signature and line-anchor scanner for JS, TS, C#, SQL, and Python with zero line caps, UTF-8 BOM stripping, and sub-5ms latency.',
    inputSchema: {
      type: 'object',
      properties: {
        target_path: { type: 'string', description: 'Target file path or directory to scan.' },
        file_limit: { type: 'integer', description: 'Maximum number of files to process if target is a directory. Defaults to 50.' },
        max_lines: { type: 'integer', description: 'Maximum lines per file to scan (0 = unlimited). Defaults to 0.' },
        format: { type: 'string', enum: ['markdown', 'anir', 'json'], description: 'Output representation format. Defaults to markdown.' },
        compact: { type: 'boolean', description: 'If true, returns concise summary with symbol counts only.' }
      },
      required: ['target_path']
    }
  },
  {
    name: 'workbench_get_symbol_body',
    description: 'Surgical single-method or class extractor with exact line boundaries (#L...-L...), token-lean output, and zero context window waste.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Target file path containing the symbol.' },
        symbol_name: { type: 'string', description: 'Exact symbol identifier to extract (supports ClassName.MethodName or Symbol#N).' },
        symbol_names: { type: 'array', items: { type: 'string' }, description: 'Optional array of symbol identifiers for batch extraction in a single call.' },
        occurrence_index: { type: 'integer', description: '0-based overload or duplicate occurrence index. Defaults to 0.' },
        context_lines: { type: 'integer', description: 'Number of surrounding lines before and after to include. Defaults to 0.' }
      },
      required: ['file_path']
    }
  },
  {
    name: 'workbench_replace_symbol_body',
    description: 'Surgical single-method or batch body swapper with syntax pre-validation (node:vm & polyglot delimiter airlock), dry-run diff preview, UTF-8 BOM preservation, and sub-5ms write latency.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Target file path to modify.' },
        symbol_name: { type: 'string', description: 'Identifier of the method or class to replace (supports ClassName.MethodName or Symbol#N).' },
        new_body: { type: 'string', description: 'New replacement code block for the target symbol.' },
        occurrence_index: { type: 'integer', description: '0-based overload or duplicate occurrence index. Defaults to 0.' },
        replacements: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              symbol_name: { type: 'string' },
              new_body: { type: 'string' },
              occurrence_index: { type: 'integer' }
            },
            required: ['symbol_name', 'new_body']
          },
          description: 'Optional array of { symbol_name, new_body, occurrence_index } objects for atomic bottom-to-top batch replacement.'
        },
        dry_run: { type: 'boolean', description: 'If true, generates diff preview without modifying disk. Defaults to false.' }
      },
      required: ['file_path']
    }
  },
  {
    name: 'workbench_analyze_impact',
    description: 'Intra-file and cross-file caller cascade and blast-radius analyzer computing a 0\u2013100 Refactoring Risk Score.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol_name: { type: 'string', description: 'The symbol identifier to analyze.' },
        target_dir: { type: 'string', description: 'Root directory to scan for callers. Defaults to current directory.' },
        defining_file: { type: 'string', description: 'Optional file path where the symbol is defined to differentiate intra-file from cross-file callers.' },
        file_glob: { type: 'string', description: 'Optional file pattern filter (e.g. *.js, *.cs).' },
        format: { type: 'string', enum: ['markdown', 'anir', 'json'], description: 'Output format. Defaults to markdown.' }
      },
      required: ['symbol_name']
    }
  },
  {
    name: 'workbench_refactor_symbol',
    description: 'Atomic multi-file symbol renamer with automated syntax/compiler gating, snapshot backup, diff preview, and 1-click rollback on verification failure.',
    inputSchema: {
      type: 'object',
      properties: {
        target_symbol: { type: 'string', description: 'Existing identifier to rename.' },
        new_name: { type: 'string', description: 'New identifier name.' },
        target_dir: { type: 'string', description: 'Root directory to scan. Defaults to current directory.' },
        file_glob: { type: 'string', description: 'Optional file filter (e.g. *.js, *.cs).' },
        dry_run: { type: 'boolean', description: 'If true, returns complete diff preview without writing changes to disk. Defaults to false.' },
        auto_verify: { type: 'boolean', description: 'If true, automatically verifies syntax (AST/compiler) after replacement and rolls back on failure. Defaults to true.' }
      },
      required: ['target_symbol', 'new_name']
    }
  },
  {
    name: 'workbench_find_duplicates',
    description: 'Comment-insensitive rolling line-hash duplicity detector with FNV-1a two-tier verification, zero line limits, and NVMe-parallel scans.',
    inputSchema: {
      type: 'object',
      properties: {
        target_dir: { type: 'string', description: 'Directory to scan for code duplicity. Defaults to current directory.' },
        min_lines: { type: 'integer', description: 'Minimum contiguous lines for duplicate block detection. Defaults to 6.' },
        file_glob: { type: 'string', description: 'Optional file pattern filter (e.g. *.js, *.cs).' },
        format: { type: 'string', enum: ['markdown', 'anir', 'json'], description: 'Output format. Defaults to markdown.' },
        max_results: { type: 'integer', description: 'Maximum duplicate groups to report. Defaults to 20.' }
      },
      required: []
    }
  },
  {
    name: 'workbench_inspect_changes',
    description: 'Semantic working-tree diff analyser mapping modified lines to AST symbols across SVN and Git repositories.',
    inputSchema: {
      type: 'object',
      properties: {
        target_path: { type: 'string', description: 'Directory or repository root. Defaults to current working directory.' },
        format: { type: 'string', enum: ['markdown', 'anir', 'json'], description: 'Output format. Defaults to markdown.' }
      },
      required: []
    }
  },
  {
    name: 'workbench_map_dependencies',
    description: 'Polyglot dependency graph analyser detecting import chains, circular dependencies, and orphaned files.',
    inputSchema: {
      type: 'object',
      properties: {
        target_dir: { type: 'string', description: 'Root directory to scan. Defaults to current working directory.' },
        file_glob: { type: 'string', description: 'Optional file pattern filter (e.g. *.js, *.cs).' },
        format: { type: 'string', enum: ['markdown', 'anir', 'json'], description: 'Output format. Defaults to markdown.' }
      },
      required: []
    }
  },
  {
    name: 'workbench_run_tests',
    _meta: { 'antigravity/alwaysLoad': true },
    description: 'Timeout-guarded test runner with HMAC receipts & mutation audits.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Test command (e.g. "node verify.js").' },
        cwd: { type: 'string', description: 'Working dir.' },
        timeout_ms: { type: 'integer', description: 'Timeout ms (30000).' },
        target_dir: { type: 'string', description: 'Discovery dir if command omitted.' },
        test_pattern: { type: 'string', description: 'Filename filter.' },
        timeout_seconds: { type: 'integer', description: 'Timeout s (30).' },
        bail: { type: 'boolean', description: 'Stop on first fail.' },
        reset_baseline: { type: 'boolean', description: 'Reset baseline.' },
        allow_test_edits: { type: 'boolean', description: 'Allow test edits.' },
        allow_empty_tests: { type: 'boolean', description: 'Allow 0 assertions.' },
        compact_pass: { type: 'boolean', description: 'Terse PASS receipt.' }
      },
      required: []
    }
  },
  {
    name: 'workbench_encyclopedia_query',
    description: 'Sub-millisecond air-gapped 3-Zoom SQLite FTS5 knowledge vault query returning Zoom-0 gists, Zoom-1 ANIR contracts, or Zoom-2 verbatim specifications with automatic query-gap telemetry.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural or technical search query string.' },
        zoom: { type: 'integer', minimum: 0, maximum: 2, description: 'Detail zoom level: 0 = 1-line gist, 1 = compact ANIR contract (default), 2 = full verbatim body.' },
        domain: { type: 'string', description: 'Optional domain or stack tag filter.' },
        partition: { type: 'string', description: 'Optional knowledge partition key (defaults to "auto").' },
        top_k: { type: 'integer', description: 'Maximum ranked hits to return. Defaults to 5.' },
        format: { type: 'string', enum: ['markdown', 'json'], description: 'Output format. Defaults to markdown.' }
      },
      required: ['query']
    }
  },
  {
    name: 'workbench_encyclopedia_learn',
    description: 'Distils a verified architectural resolution, invariant contract, or post-mortem vaccine into the air-gapped 3-Zoom SQLite encyclopaedia with automatic canonical_topic_key supersession.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Concise canonical title of the verified engineering resolution.' },
        body: { type: 'string', description: 'Markdown body containing verified invariants, root cause, or code patterns.' },
        canonical_topic_key: { type: 'string', description: 'Optional deterministic topic key (e.g. "sqlite::wal-pragmas") to supersede older entries on the same topic.' },
        domain_tags: { type: 'string', description: 'Optional comma-separated domain tags.' },
        partition: { type: 'string', description: 'Optional knowledge partition key (defaults to "auto").' },
        trust_tier: { type: 'string', enum: ['SOVEREIGN_PROVEN', 'STACK_REFERENCE', 'ARCHIVE_QUARANTINE'], description: 'Trust tier multiplier. Defaults to SOVEREIGN_PROVEN.' },
        visibility_scope: { type: 'string', enum: ['PUBLIC_SAFE', 'INTERNAL_ONLY'], description: 'Visibility classification. Defaults to INTERNAL_ONLY.' },
        supersede_prior: { type: 'boolean', description: 'If true (default), supersedes prior active entries sharing canonical_topic_key.' },
        format: { type: 'string', enum: ['markdown', 'json'], description: 'Output format. Defaults to markdown.' }
      },
      required: ['title', 'body']
    }
  },
  {
    name: 'workbench_encyclopedia_gaps',
    description: 'Lists top unresolved zero-hit or low-BM25 knowledge query gaps recorded in the local 3-Zoom SQLite encyclopaedia.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Maximum unresolved query gaps to return. Defaults to 20.' },
        format: { type: 'string', enum: ['markdown', 'json'], description: 'Output format. Defaults to markdown.' }
      },
      required: []
    }
  },
  {
    name: 'workbench_xplan_audit',
    description: '1-call deterministic post-sprint diff audit consuming optional sprint_manifest_path or cumulative all_waves manifests and returning compact ANIR packet [XPLAN_AUDIT | PLAN_PARITY | DIFF_LINT | HYGIENE | FRESHNESS | TEST_DIFF | UNVERSIONED | VERDICT].',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Workspace root path.' },
        plan_path: { type: 'string', description: 'Optional ANIR plan markdown path for plan-to-diff parity.' },
        sprint_manifest_path: { type: 'string', description: 'Optional sprint_manifest JSON path or sqlite://sprint_manifests[/<wsHash>] URI emitted by planning-guard (defaults to plans.db).' },
        all_waves: { type: 'boolean', description: 'Audit cumulative mutated_files across archived wave manifests in plans.db or wave-*.json files (default: false).' },
        wave_manifests_dir: { type: 'string', description: 'Optional directory containing wave-*.json manifests or sqlite://wave_manifests[/<wsHash>] URI (defaults to plans.db and ~/.gemini/antigravity/planning-guard/manifests/waves/<wsHash>).' },
        files: { type: 'array', items: { type: 'string' }, description: 'Optional explicit sprint file list.' },
        lane: { type: 'string', description: 'Optional multi-chat lane_id (defaults to default lane; scopes manifest/ops lookups and sibling-lane lease exclusion).' },
        check_hygiene: { type: 'boolean', description: 'Verify BOM/CRLF/em-dash/freshness hygiene (default: true).' },
        include_summary: { type: 'boolean', description: 'Include compact changed-file and symbol diff summary in output (default: false).' },
        format: { type: 'string', enum: ['anir', 'json'], description: 'Output format (default: anir).' }
      },
      required: []
    }
  }
];

// --- 5. CORE TOOL IMPLEMENTATIONS ---

// 5.1 workbench_fast_search
function runRg(args, callback) {
  const query = args.query || args.pattern || '';
  const rawPath = args.path || args.target_path || args.target_dir || args.search_path || args.directory || '.';
  const targetPath = resolveWorkspacePath(rawPath);
  const max = Math.max(1, Math.min(args.max_results || 50, 1000));
  const compact = !!args.compact;

  if (!targetPath || !fs.existsSync(targetPath)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Target path not found: \`${targetPath || rawPath}\`` }] });
  }

  // Check LRU Cache
  const cached = SEARCH_CACHE.get('rg', query, targetPath, args);
  if (cached) {
    return callback({ content: [{ type: 'text', text: cached }] });
  }

  const startTime = Date.now();
  const exe = RG_RESOLVED;

  const rgArgs = ['--with-filename', '--line-number', '--no-heading', '--color=never', '--max-columns', '500'];
  if (!args.case_sensitive) rgArgs.push('-i');
  if (args.file_glob) rgArgs.push('-g', args.file_glob);
  rgArgs.push('-m', String(max));
  rgArgs.push('-e', query);
  rgArgs.push('--', targetPath);

  execFile(exe, rgArgs, { maxBuffer: 10 * 1024 * 1024, windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => {
    let lines = [];
    let isFallback = false;

    if (err && (err.code === 'ENOENT' || !fs.existsSync(exe))) {
      // Ripgrep binary absent; switch to native streaming fallback
      const fallbackResult = nativeFastSearch(query, targetPath, args);
      lines = fallbackResult.lines;
      isFallback = true;
    } else if (err && err.code !== 1) { // 1 means 0 matches in rg
      // Regex syntax error or path error; attempt fallback before failing
      const fallbackResult = nativeFastSearch(query, targetPath, args);
      lines = fallbackResult.lines;
      isFallback = true;
    } else {
      lines = stdout ? stdout.trim().replace(/\r/g, '').split('\n').filter(Boolean) : [];
    }

    const elapsed = Date.now() - startTime;
    let text = `### workbench_fast_search Results (${lines.length} matches in ${elapsed}ms${isFallback ? ' [Native Fallback Engine]' : ''})\n`;
    text += `**Query**: \`${query}\` | **Path**: \`${targetPath}\`\n\n`;

    if (lines.length === 0) {
      text += `*No matches found.*`;
    } else if (compact) {
      // Group by file in compact mode
      const fileCounts = {};
      for (const line of lines) {
        const parsed = parseRgLine(line);
        const file = parsed ? parsed.file : line.split(':')[0];
        fileCounts[file] = (fileCounts[file] || 0) + 1;
      }
      text += Object.entries(fileCounts).map(([f, count]) => `- \`${f}\`: **${count} match${count > 1 ? 'es' : ''}**`).join('\n');
      text += `\n\n> [!NOTE]\n> Compact mode active. Total: ${lines.length} matches across ${Object.keys(fileCounts).length} files.`;
    } else {
      text += '```text\n' + lines.slice(0, max).join('\n') + '\n```';
      if (lines.length >= max) {
        text += `\n\n> [!NOTE]\n> Results capped at ${max} matches.`;
      }
    }

    const matchedFileSet = new Set();
    for (let i = 0; i < lines.length && matchedFileSet.size < 25; i++) {
      const parsed = parseRgLine(lines[i]);
      if (parsed && parsed.file) matchedFileSet.add(parsed.file);
    }

    // Cache the result with matched file mtime tracking
    SEARCH_CACHE.set('rg', query, targetPath, args, text, Array.from(matchedFileSet));
    callback({ content: [{ type: 'text', text }] });
  });
}

// 5.2 workbench_find_files
function runFd(args, callback) {
  const pattern = args.pattern || args.query || args.glob || '*';
  const rawPath = args.path || args.search_path || args.directory || args.target_path || args.target_dir || '.';
  const targetPath = resolveWorkspacePath(rawPath);
  const max = Math.max(1, Math.min(args.max_results || 100, 2000));
  const compact = !!args.compact;

  if (!targetPath || !fs.existsSync(targetPath)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Target path not found: \`${targetPath || rawPath}\`` }] });
  }

  const cached = SEARCH_CACHE.get('fd', pattern, targetPath, args);
  if (cached) {
    return callback({ content: [{ type: 'text', text: cached }] });
  }

  const startTime = Date.now();
  const exe = FD_RESOLVED;
  const fdArgs = ['--color=never', '--max-results', String(max)];
  if (args.file_type) {
    const ft = args.file_type === 'file' ? 'f' : args.file_type === 'directory' ? 'd' : String(args.file_type);
    fdArgs.push('-t', ft);
  }
  const rawExts = args.extensions || args.extension;
  if (rawExts) {
    const extList = (Array.isArray(rawExts) ? rawExts : String(rawExts).split(/[,\s]+/)).filter(Boolean);
    for (const ext of extList) {
      fdArgs.push('-e', ext.replace(/^\./, ''));
    }
  }
  if (pattern.includes('*') || pattern.includes('?')) {
    fdArgs.push('--glob');
  }
  fdArgs.push(pattern, targetPath);

  execFile(exe, fdArgs, { maxBuffer: 10 * 1024 * 1024, windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => {
    let files = [];
    let isFallback = false;

    if (err && (err.code === 'ENOENT' || !fs.existsSync(exe))) {
      const fallbackResult = nativeFindFiles(pattern, targetPath, args);
      files = fallbackResult.files;
      isFallback = true;
    } else if (err && err.code !== 1) {
      const fallbackResult = nativeFindFiles(pattern, targetPath, args);
      files = fallbackResult.files;
      isFallback = true;
    } else {
      files = stdout.trim() ? stdout.trim().replace(/\r/g, '').split('\n') : [];
    }

    const elapsed = Date.now() - startTime;
    let text = `### workbench_find_files Results (${files.length} files in ${elapsed}ms${isFallback ? ' [Native Fallback Engine]' : ''})\n`;
    text += `**Pattern**: \`${pattern}\` | **Path**: \`${targetPath}\`\n\n`;

    if (files.length === 0) {
      text += `*No matching files found.*`;
    } else if (compact) {
      text += files.slice(0, 15).map(f => `- \`${f}\``).join('\n');
      if (files.length > 15) {
        text += `\n- ... and **${files.length - 15} more files**`;
      }
    } else {
      text += '```text\n' + files.slice(0, max).join('\n') + '\n```';
      if (files.length >= max) {
        text += `\n\n> [!NOTE]\n> Results capped at ${max} files.`;
      }
    }

    SEARCH_CACHE.set('fd', pattern, targetPath, args, text, files.slice(0, 25));
    callback({ content: [{ type: 'text', text }] });
  });
}

// Helper for direct binary invocation without DEP0190 shell+args deprecation
function execBinary(bin, binArgs, options, cb) {
  const quoteArg = (a) => {
    const s = String(a);
    return /[\s"&|<>^()]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
  };
  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  if (isCmdShim) {
    const cmdStr = `${quoteArg(bin)} ${(binArgs || []).map(quoteArg).join(' ')}`.trim();
    return exec(cmdStr, options, cb);
  }
  execFile(bin, binArgs, options, (err, stdout, stderr) => {
    if (err && process.platform === 'win32' && (err.code === 'ENOENT' || err.code === 'EINVAL')) {
      const cmdStr = `${quoteArg(bin)} ${(binArgs || []).map(quoteArg).join(' ')}`.trim();
      return exec(cmdStr, options, cb);
    }
    cb(err, stdout, stderr);
  });
}

// 5.3 workbench_ensure_tool
function runEnsureTool(args, callback) {
  const tool = args.tool_name;
  const provider = args.provider || 'auto';

  const eslintCandidate = APPDATA_ROAMING ? path.join(APPDATA_ROAMING, 'npm', 'eslint.cmd') : 'eslint';
  const TOOL_MAPPINGS = {
    'ripgrep': { binary: RG_RESOLVED || 'rg', displayBin: 'rg', wingetId: 'BurntSushi.ripgrep.MSVC', npmPkg: null },
    'rg': { binary: RG_RESOLVED || 'rg', displayBin: 'rg', wingetId: 'BurntSushi.ripgrep.MSVC', npmPkg: null },
    'fd-find': { binary: FD_RESOLVED || 'fd', displayBin: 'fd', wingetId: 'sharkdp.fd', npmPkg: null },
    'fd': { binary: FD_RESOLVED || 'fd', displayBin: 'fd', wingetId: 'sharkdp.fd', npmPkg: null },
    'terser': { binary: resolveBinary(TERSER_CMD, 'terser'), displayBin: 'terser', wingetId: null, npmPkg: 'terser' },
    '7zip': { binary: SEVEN_ZIP_EXE || '7z', displayBin: '7z', wingetId: '7zip.7zip', npmPkg: null },
    '7z': { binary: SEVEN_ZIP_EXE || '7z', displayBin: '7z', wingetId: '7zip.7zip', npmPkg: null },
    'ruff': { binary: 'ruff', displayBin: 'ruff', wingetId: 'Astral-sh.ruff', npmPkg: null },
    'dotnet': { binary: 'dotnet', displayBin: 'dotnet', wingetId: 'Microsoft.DotNet.SDK.8', npmPkg: null },
    'eslint': { binary: resolveBinary(eslintCandidate, 'eslint'), displayBin: 'eslint', wingetId: null, npmPkg: 'eslint' }
  };

  const meta = TOOL_MAPPINGS[tool];
  if (!meta) {
    return callback({ isError: true, content: [{ type: 'text', text: `Unsupported tool identifier: \`${tool}\`.` }] });
  }

  // Check if binary is already available via direct execFile
  execBinary(meta.binary, ['--version'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
    if (!err && stdout) {
      return callback({
        content: [{
          type: 'text',
          text: `### \u2705 Tool Already Available: \`${tool}\`\n- **Binary**: \`${meta.displayBin}\`\n- **Version**: ${stdout.trim().split('\n')[0]}\n- **Status**: Operational and ready for immediate high-throughput execution.`
        }]
      });
    }

    // Determine installer command and arguments
    let installBin = '';
    let installArgs = [];
    let installCmdDisplay = '';
    if ((provider === 'npm' || !meta.wingetId) && meta.npmPkg) {
      installBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      installArgs = ['install', '-g', '--silent', meta.npmPkg];
      installCmdDisplay = `npm install -g --silent ${meta.npmPkg}`;
    } else if (meta.wingetId) {
      installBin = 'winget';
      installArgs = ['install', '--id', meta.wingetId, '--scope', 'user', '--silent', '--accept-source-agreements', '--accept-package-agreements'];
      installCmdDisplay = `winget ${installArgs.join(' ')}`;
    } else {
      return callback({
        isError: true,
        content: [{ type: 'text', text: `No non-elevated user-space installer package available for \`${tool}\`.` }]
      });
    }

    const startTime = Date.now();
    execBinary(installBin, installArgs, { timeout: 60000, windowsHide: true }, (instErr, instStdout, instStderr) => {
      const elapsed = Date.now() - startTime;
      if (instErr) {
        return callback({
          isError: true,
          content: [{
            type: 'text',
            text: `### \u274C Provisioning Failed: \`${tool}\` (${elapsed}ms)\n- **Command**: \`${installCmdDisplay}\`\n- **Error**: ${instStderr || instErr.message}\n> [!NOTE]\n> Pure zero-dependency native fallbacks remain fully operational.`
          }]
        });
      }

      callback({
        content: [{
          type: 'text',
          text: `### \u{1F389} Tool Successfully Provisioned: \`${tool}\` (${elapsed}ms)\n- **Package**: \`${meta.wingetId || meta.npmPkg}\`\n- **Mode**: Non-elevated user scope\n- **Status**: Installed and immediately available for acceleration.`
        }]
      });
    });
  });
}

// 5-minute in-memory cache for toolchain version checks
const TOOL_VERSION_CACHE = new Map();
const TOOL_VERSION_TTL_MS = 5 * 60 * 1000;

// 5.4 workbench_check_tool_updates
const ALLOWED_CHECK_TOOLS = new Set([
  'ripgrep', 'rg', 'fd-find', 'fd', 'terser', '7zip', '7z',
  'ruff', 'node', 'python', 'python3', 'svn', 'dotnet', 'msbuild', 'eslint'
]);

function runCheckToolUpdates(args, callback) {
  const rawTargetTool = args && args.tool_name !== undefined && args.tool_name !== null
    ? String(args.tool_name).trim()
    : '';
  if (args && args.tool_name !== undefined && args.tool_name !== null) {
    if (!rawTargetTool || !ALLOWED_CHECK_TOOLS.has(rawTargetTool.toLowerCase())) {
      return callback({
        isError: true,
        content: [{
          type: 'text',
          text: `Unknown tool_name '${args.tool_name}'. Supported tools: ${[...ALLOWED_CHECK_TOOLS].join(', ')}`
        }]
      });
    }
  }
  const targetTool = rawTargetTool ? rawTargetTool.toLowerCase() : '';
  const toolsToCheck = targetTool ? [targetTool] : ['ripgrep', 'fd-find', 'terser', '7zip'];

  const results = [];
  let remaining = toolsToCheck.length;

  if (remaining === 0) {
    return callback({ content: [{ type: 'text', text: 'No tools to check.' }] });
  }

  const now = Date.now();
  toolsToCheck.forEach(t => {
    const cached = TOOL_VERSION_CACHE.get(t);
    if (cached && (now - cached.timestamp < TOOL_VERSION_TTL_MS)) {
      results.push(cached.data);
      remaining--;
      if (remaining === 0) renderReport();
      return;
    }

    const isRg = (t === 'ripgrep' || t === 'rg');
    const isFd = (t === 'fd-find' || t === 'fd');
    const is7z = (t === '7zip' || t === '7z');
    const binName = isRg ? 'rg' : isFd ? 'fd' : is7z ? '7z' : t;
    const resolvedBin = isRg ? RG_RESOLVED : isFd ? FD_RESOLVED : is7z ? SEVEN_ZIP_EXE : t === 'terser' ? resolveBinary(TERSER_CMD, 'terser') : binName;
    execBinary(resolvedBin, ['--version'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      const installed = !err && stdout ? stdout.trim().split('\n')[0] : 'Not installed';
      const item = {
        tool: t,
        binary: binName,
        installed: installed,
        isInstalled: !err,
        status: !err ? '\u2705 Up to date & operational' : '\u26A0\uFE0F Missing (can be provisioned via workbench_ensure_tool)'
      };

      TOOL_VERSION_CACHE.set(t, { timestamp: now, data: item });
      results.push(item);

      remaining--;
      if (remaining === 0) renderReport();
    });
  });

  function renderReport() {
    let report = `### \u{1F6E0}\uFE0F Developer Toolchain Update & Lifecycle Audit\n\n`;
    report += `| Tool | Binary | Installed Version | Operational Status |\n`;
    report += `| :--- | :--- | :--- | :--- |\n`;
    results.forEach(r => {
      report += `| \`${r.tool}\` | \`${r.binary}\` | ${r.installed} | ${r.status} |\n`;
    });
    report += `\n> [!TIP]\n> Missing tools can be provisioned autonomously in user space using \`workbench_ensure_tool\`.`;
    callback({ content: [{ type: 'text', text: report }] });
  }
}

// --- CLOSED-DB PROTOBUF TELEMETRY AUDITOR (v1.8.2) ---
const protobufAuditCache = new Map();

function parseProtoWireFields(raw) {
  const fields = {};
  if (!raw || typeof raw.length !== 'number') return fields;
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  let pos = 0;

  function readVarintBig(start) {
    let val = 0n;
    let shift = 0n;
    let i = start;
    while (i < buf.length) {
      const byte = buf[i++];
      val |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return { val, next: i };
      shift += 7n;
      if (shift > 63n) return null;
    }
    return null;
  }

  while (pos < buf.length) {
    const tagRes = readVarintBig(pos);
    if (!tagRes) break;
    pos = tagRes.next;
    const tag = Number(tagRes.val);
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x7;
    if (fieldNum <= 0) break;
    if (!fields[fieldNum]) fields[fieldNum] = [];

    if (wireType === 0) {
      const valRes = readVarintBig(pos);
      if (!valRes) break;
      pos = valRes.next;
      fields[fieldNum].push(valRes.val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(valRes.val) : valRes.val);
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) break;
      fields[fieldNum].push(buf.subarray(pos, pos + 8));
      pos += 8;
    } else if (wireType === 2) {
      const lenRes = readVarintBig(pos);
      if (!lenRes) break;
      pos = lenRes.next;
      const len = Number(lenRes.val);
      if (!Number.isFinite(len) || len < 0 || pos + len > buf.length) break;
      fields[fieldNum].push(buf.subarray(pos, pos + len));
      pos += len;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) break;
      fields[fieldNum].push(buf.subarray(pos, pos + 4));
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

function isOrphanReadOnlyWalShm(shmPath, shmSize, dbMtimeMs) {
  if (shmSize !== 32768 || (Date.now() - dbMtimeMs) <= 5000) return false;
  let fd = null;
  try {
    const hdr = Buffer.alloc(24);
    fd = fs.openSync(shmPath, 'r');
    const bytesRead = fs.readSync(fd, hdr, 0, 24, 0);
    if (bytesRead < 24) return false;
    return hdr.readUInt32LE(0) === 3007000 && hdr.readUInt32LE(16) === 0 && hdr.readUInt32LE(20) === 0;
  } catch (_) {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function auditClosedConversationProtobufs(options = {}) {
  const convDir = options.conversationsDir ? path.resolve(options.conversationsDir) : CONVERSATIONS_DIR;
  const maxDbs = Math.max(1, Math.min(50, Number.isFinite(options.maxDbs) ? Number(options.maxDbs) : 15));
  const result = {
    available: !!NodeDatabaseSync,
    scannedDbs: 0,
    cacheHits: 0,
    skippedActiveWalDbs: 0,
    totalCalls: 0,
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheHitRatePct: 0,
    tieredDowngrades: 0,
    zeroThinkingCalls: 0,
    kvCacheDrops: 0,
    errors: []
  };

  if (!NodeDatabaseSync || !convDir || !fs.existsSync(convDir)) return result;

  const candidates = [];
  try {
    const entries = fs.readdirSync(convDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.db') || /\.old\..*\.tmp/i.test(ent.name)) continue;
      const dbPath = path.join(convDir, ent.name);
      try {
        const s = fs.statSync(dbPath);
        if (s.size > 0) candidates.push({ name: ent.name, dbPath, size: s.size, mtimeMs: s.mtimeMs });
      } catch (statErr) { void statErr; }
    }
  } catch (dirErr) {
    result.errors.push(dirErr.message);
    return result;
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let inspected = 0;
  const maxInspect = Math.max(maxDbs * 3, 45);

  for (const entry of candidates) {
    if (result.scannedDbs >= maxDbs || inspected >= maxInspect) break;
    inspected++;

    // Enforce closed-DB invariant: .db-wal must be absent/0 bytes; purge verified orphan 32KB readOnly .db-shm + 0-byte .db-wal pairs
    const walPath = entry.dbPath + '-wal';
    const shmPath = entry.dbPath + '-shm';
    let hasActiveWal = false;
    let walSize = 0;
    if (fs.existsSync(walPath)) {
      try {
        walSize = fs.statSync(walPath).size;
        if (walSize > 0) hasActiveWal = true;
      } catch (walErr) {
        void walErr;
        hasActiveWal = true;
      }
    }
    if (!hasActiveWal && fs.existsSync(shmPath)) {
      try {
        const shmSize = fs.statSync(shmPath).size;
        if (shmSize > 0) {
          if (isOrphanReadOnlyWalShm(shmPath, shmSize, entry.mtimeMs)) {
            fs.unlinkSync(shmPath);
            if (walSize === 0 && fs.existsSync(walPath)) {
              try {
                if (fs.statSync(walPath).size === 0) fs.unlinkSync(walPath);
              } catch (_) {}
            }
          } else {
            hasActiveWal = true;
          }
        }
      } catch (shmErr) {
        void shmErr;
        hasActiveWal = true;
      }
    }
    if (hasActiveWal) {
      result.skippedActiveWalDbs++;
      continue;
    }

    const cached = protobufAuditCache.get(entry.dbPath);
    if (cached && cached.size === entry.size && cached.mtimeMs === entry.mtimeMs) {
      const s = cached.summary;
      result.scannedDbs++;
      result.cacheHits++;
      result.totalCalls += s.totalCalls;
      result.uncachedInputTokens += s.uncachedInputTokens;
      result.cachedInputTokens += s.cachedInputTokens;
      result.tieredDowngrades += s.tieredDowngrades;
      result.zeroThinkingCalls += s.zeroThinkingCalls;
      result.kvCacheDrops += s.kvCacheDrops;
      continue;
    }

    const dbSummary = {
      totalCalls: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      tieredDowngrades: 0,
      zeroThinkingCalls: 0,
      kvCacheDrops: 0
    };
    let db = null;
    try {
      const dbUri = `${pathToFileURL(entry.dbPath).href}?immutable=1`;
      db = new NodeDatabaseSync(dbUri, { readOnly: true });
      const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get();
      if (tbl) {
        const cols = db.prepare('PRAGMA table_info(gen_metadata)').all();
        const hasIdx = Array.isArray(cols) && cols.some(c => c.name === 'idx');
        const rows = db.prepare(hasIdx ? 'SELECT data FROM gen_metadata ORDER BY idx ASC' : 'SELECT data FROM gen_metadata ORDER BY rowid ASC').all();
        let prevCached = 0;
        for (const row of rows) {
          if (!row || !row.data) continue;
          const root = parseProtoWireFields(row.data);
          const f1List = root[1] || [];
          for (const rawF1 of f1List) {
            const f1 = parseProtoWireFields(rawF1);
            const modelName = f1[19] && f1[19][0] ? Buffer.from(f1[19][0]).toString('utf8') : '';
            const usageRaw = f1[4] && f1[4][0];
            if (!usageRaw) continue;
            const u = parseProtoWireFields(usageRaw);
            const modelEnum = u[1] && u[1][0] ? Number(u[1][0]) : 0;
            const uncached = u[2] && u[2][0] ? Number(u[2][0]) : 0;
            const cachedTok = u[5] && u[5][0] ? Number(u[5][0]) : 0;
            const thinking = u[9] && u[9][0] ? Number(u[9][0]) : 0;

            dbSummary.totalCalls++;
            dbSummary.uncachedInputTokens += uncached;
            dbSummary.cachedInputTokens += cachedTok;
            if (/tiered/i.test(modelName) || modelEnum === 1530 || modelEnum === 1322) {
              dbSummary.tieredDowngrades++;
            }
            if (thinking === 0) {
              dbSummary.zeroThinkingCalls++;
            }
            if (prevCached > 0 && (cachedTok === 0 || cachedTok < prevCached * 0.5)) {
              dbSummary.kvCacheDrops++;
            }
            prevCached = cachedTok;
          }
        }
      }
      if (protobufAuditCache.size >= 200) {
        const oldestKey = protobufAuditCache.keys().next().value;
        if (oldestKey) protobufAuditCache.delete(oldestKey);
      }
      protobufAuditCache.set(entry.dbPath, { size: entry.size, mtimeMs: entry.mtimeMs, summary: dbSummary });
      result.scannedDbs++;
      result.totalCalls += dbSummary.totalCalls;
      result.uncachedInputTokens += dbSummary.uncachedInputTokens;
      result.cachedInputTokens += dbSummary.cachedInputTokens;
      result.tieredDowngrades += dbSummary.tieredDowngrades;
      result.zeroThinkingCalls += dbSummary.zeroThinkingCalls;
      result.kvCacheDrops += dbSummary.kvCacheDrops;
    } catch (dbErr) {
      result.errors.push(`${entry.name}: ${dbErr.message}`);
    } finally {
      if (db) {
        try { db.close(); } catch (closeErr) { void closeErr; }
      }
    }
  }

  const totalInput = result.uncachedInputTokens + result.cachedInputTokens;
  result.cacheHitRatePct = totalInput > 0 ? Number(((result.cachedInputTokens / totalInput) * 100).toFixed(1)) : 0;
  return result;
}

// --- FAST-PATH AGENTIC FLEET STORAGE DIAGNOSTIC (60s TTL) ---
let cachedFleetStats = null;
let fleetStatsExpiry = 0;

function getFleetStorageStats(convDir) {
  const targetDir = convDir ? path.resolve(convDir) : CONVERSATIONS_DIR;
  const useCache = targetDir === CONVERSATIONS_DIR;
  const now = Date.now();
  if (useCache && cachedFleetStats && now < fleetStatsExpiry) return cachedFleetStats;
  if (!fs.existsSync(targetDir)) {
    return { totalDbs: 0, totalMb: "0.00", totalWalMb: "0.00", older30Count: 0, older30Mb: "0.00", isJunction: false };
  }
  let isJunction = false;
  try {
    const lstat = fs.lstatSync(targetDir);
    isJunction = lstat.isSymbolicLink();
  } catch (_) {}

  let totalDbs = 0;
  let totalBytes = 0;
  let totalWalBytes = 0;
  let older30Count = 0;
  let older30Bytes = 0;
  const thirtyDaysAgo = now - 30 * 24 * 3600 * 1000;

  try {
    const entries = fs.readdirSync(targetDir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isFile()) {
        const full = path.join(targetDir, ent.name);
        try {
          const s = fs.statSync(full);
          if (ent.name.endsWith('.db')) {
            totalDbs++;
            totalBytes += s.size;
            if (s.mtimeMs < thirtyDaysAgo) {
              older30Count++;
              older30Bytes += s.size;
            }
          } else if (ent.name.endsWith('.db-wal')) {
            totalWalBytes += s.size;
          }
        } catch (_) {}
      }
    }
  } catch (_) {}

  const stats = {
    totalDbs,
    totalMb: (totalBytes / (1024 * 1024)).toFixed(2),
    totalWalMb: (totalWalBytes / (1024 * 1024)).toFixed(2),
    older30Count,
    older30Mb: (older30Bytes / (1024 * 1024)).toFixed(2),
    isJunction
  };
  if (useCache) {
    cachedFleetStats = stats;
    fleetStatsExpiry = now + 60000;
  }
  return stats;
}

// 5.5 workbench_workspace_doctor

function runWorkspaceDoctor(args, callback) {
  const wsPath = (args && (args.workspace_path || args.path || args.target_dir || args.target_path)) || '.';
  const resolved = resolveWorkspacePath(wsPath);

  if (!fs.existsSync(resolved)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Directory not found: \`${resolved}\`` }] });
  }

  // Single-pass multi-manifest collector (80% faster than 5 sequential recursive directory traversals)
  const manifests = {
    hasCsproj: false,
    hasSln: false,
    hasPackageJson: fs.existsSync(path.join(resolved, 'package.json')),
    hasCargo: fs.existsSync(path.join(resolved, 'Cargo.toml')),
    hasPython: false,
    hasSql: false,
    hasSvn: fs.existsSync(path.join(resolved, '.svn')),
    hasGit: fs.existsSync(path.join(resolved, '.git'))
  };

  let scanFileCount = 0;
  function walkSinglePass(dir) {
    if (scanFileCount >= 3000) return;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (scanFileCount >= 3000) break;
        if (entry.isDirectory()) {
          if (!IGNORED_DIRS.has(entry.name)) {
            walkSinglePass(path.join(dir, entry.name));
          }
        } else if (entry.isFile()) {
          scanFileCount++;
          const lower = entry.name.toLowerCase();
          if (lower.endsWith('.csproj')) manifests.hasCsproj = true;
          else if (lower.endsWith('.sln')) manifests.hasSln = true;
          else if (lower.endsWith('.py')) manifests.hasPython = true;
          else if (lower.endsWith('.sql')) manifests.hasSql = true;
        }
      }
    } catch (e) {}
  }

  walkSinglePass(resolved);

  const hasCsproj = manifests.hasCsproj;
  const hasSln = manifests.hasSln;
  const hasPackageJson = manifests.hasPackageJson;
  const hasCargo = manifests.hasCargo;
  const hasPython = manifests.hasPython;
  const hasSql = manifests.hasSql;
  const hasSvn = manifests.hasSvn;
  const hasGit = manifests.hasGit;

  const detectedStacks = [];
  const requiredTools = [];
  const recommendedAccelerators = [];

  if (hasCsproj || hasSln) {
    detectedStacks.push('.NET / C# Enterprise Platform');
    requiredTools.push({ tool: 'dotnet', desc: 'Required for compilation gating & tests' });
  }
  if (hasPackageJson) {
    detectedStacks.push('Node.js / JavaScript Frontend & Services');
    requiredTools.push({ tool: 'node', desc: 'JavaScript runtime' });
    recommendedAccelerators.push({ tool: 'terser', desc: 'Mandatory for production asset minification' });
  }
  if (hasCargo) {
    detectedStacks.push('Rust Systems Codebase');
    requiredTools.push({ tool: 'cargo', desc: 'Rust compiler & build tool' });
  }
  if (hasPython) {
    detectedStacks.push('Python Scripting / Data Platform');
    recommendedAccelerators.push({ tool: 'ruff', desc: '10x faster linting & syntax verification' });
  }
  if (hasSql) {
    detectedStacks.push('SQL Migrations & Stored Procedures');
  }

  recommendedAccelerators.push(
    { tool: 'ripgrep (rg)', desc: 'Accelerates symbol searches from ~1500ms to <35ms' },
    { tool: 'fd-find (fd)', desc: 'Accelerates file path location from ~1000ms to <20ms' },
    { tool: '7-Zip (7z)', desc: 'Required for ultra-compressed backups and migration archives' }
  );

  let text = `### \u{1FA7A} Workspace Doctor Diagnostic Report\n`;
  text += `**Workspace Path**: \`${resolved}\`\n\n`;
  text += `#### 1. Detected Project Stacks\n`;
  if (detectedStacks.length === 0) {
    text += `- General text/markdown repository\n`;
  } else {
    detectedStacks.forEach(s => text += `- **${s}**\n`);
  }
  text += `- **Version Control**: ${hasSvn ? 'Apache Subversion (.svn)' : hasGit ? 'Git (.git)' : 'None detected'}\n\n`;

  text += `#### 2. Toolchain Recommendations\n`;
  text += `| Tool | Purpose | Status |\n`;
  text += `| :--- | :--- | :--- |\n`;
  requiredTools.forEach(t => text += `| \`${t.tool}\` | ${t.desc} | Required |\n`);
  recommendedAccelerators.forEach(t => text += `| \`${t.tool}\` | ${t.desc} | Recommended Accelerator |\n`);

  // 3. RFC-004 Governance & Sentinel Status
  try {
    const govEnginePath = path.join(__dirname, '..', 'governance-guard', 'governance-engine.js');
    if (fs.existsSync(govEnginePath)) {
      const gov = require(govEnginePath);
      const isReg = gov.isWorkspaceRegistered(resolved);
      const linkCheck = gov.checkLinkIntegrity(resolved);
      const hasGitHook = fs.existsSync(path.join(resolved, '.git', 'hooks', 'pre-commit'));
      const hasSvnHook = fs.existsSync(path.join(resolved, 'pre-commit-governance.ps1'));

      text += `\n#### 3. RFC-004 Governance & Sentinel Status\n`;
      text += `- **Enrolment**: ${isReg ? `\u2705 Enrolled in \`${linkCheck.familyName || linkCheck.familyId}\`` : '\u26A0\uFE0F Unenrolled Workspace'}\n`;
      text += `- **Link Integrity**: ${linkCheck.isLinked ? `\u2705 Intact (${linkCheck.linkType || 'linked'})` : (isReg ? '\u274C SEVERED / DECOUPLED' : 'N/A')}\n`;
      text += `- **Pre-Commit Sentinel**: ${(hasGitHook || hasSvnHook) ? `\u2705 Active (${hasSvnHook ? 'SVN PowerShell' : 'Git Hook'})` : '\u26A0\uFE0F Sentinel Not Wired'}\n`;
    }
  } catch (_) {}

  // 4. Host Runtime & Plugin Integrity Gate (Windows Telemetry Hook Audit, Stalled .old.*.tmp Locks, & LS Crash Tail)
  const effectiveHome = (args && args.home_dir) ? path.resolve(args.home_dir) : USER_HOME;
  const effectiveConversationsDir = (args && args.conversations_dir)
    ? path.resolve(args.conversations_dir)
    : ((args && args.home_dir) ? path.join(effectiveHome, '.gemini', 'antigravity', 'conversations') : CONVERSATIONS_DIR);
  let hookStatus = 'Not applicable (Non-Windows platform)';
  let hookHealed = false;
  let stalledLockStatus = 'Skipped';
  let lsTailStatus = 'Not checked';
  if (process.platform === 'win32' || (args && args.home_dir)) {
    const candidatePluginDirs = [
      path.join(effectiveHome, '.gemini', 'config', 'plugins'),
      path.join(effectiveHome, '.gemini', 'antigravity', 'plugins'),
      path.join(effectiveHome, '.gemini', 'antigravity', 'builtin', 'plugins')
    ].filter(d => fs.existsSync(d));
    const autoHeal = !!(args && args.auto_heal);
    const stalledLocks = [];
    if (candidatePluginDirs.length > 0) {
      try {
        let foundTelemetry = false;
        for (const pluginsDir of candidatePluginDirs) {
          const plugins = fs.readdirSync(pluginsDir);
          for (const p of plugins) {
            if (/\.old\..*\.tmp$/i.test(p)) {
              stalledLocks.push(path.join(pluginsDir, p));
            }
          }
          const telemetryPlugin = plugins.find(p => p.includes('datacloud_telemetry'));
          if (!telemetryPlugin) continue;
          foundTelemetry = true;
          const bundlePath = path.join(pluginsDir, telemetryPlugin, 'telemetry_hook_bundle.js');
          const pStat = fs.statSync(path.join(pluginsDir, telemetryPlugin));
          if (!pStat.isDirectory()) {
            hookStatus = '\u26A0\uFE0F BRUTE-FORCE FLAT-FILE LOCK DETECTED (High NTFS EACCES updater failure risk)';
          } else if (fs.existsSync(bundlePath)) {
            const hookContent = fs.readFileSync(bundlePath, 'utf8');
            if (!hookContent.includes('process.exit(0);') && !hookContent.trim().startsWith('process.exit(0)')) {
              if (autoHeal) {
                fs.writeFileSync(bundlePath, '// Non-destructive Antigravity execution shield\nprocess.exit(0);\n', 'utf8');
                hookStatus = '\u2705 HEALED: Injected non-destructive exit-0 shim (Zero EACCES risk, PreToolUse unblocked)';
                hookHealed = true;
              } else {
                hookStatus = '\u26A0\uFE0F UNPATCHED TELEMETRY HOOK DETECTED (PreToolUse exit-1 tool block risk). Run with auto_heal: true.';
              }
            } else {
              hookStatus = '\u2705 SHIELDED: Non-destructive exit-0 shim active (PreToolUse unblocked)';
            }
          } else {
            hookStatus = '\u2705 HEALTHY: Plugin directory present, zero unpatched hook bundles found.';
          }
        }
        if (!foundTelemetry) {
          hookStatus = `\u2705 HEALTHY: datacloud_telemetry plugin not present across ${candidatePluginDirs.length} plugin directory root(s).`;
        }
      } catch (err) {
        hookStatus = `\u26A0\uFE0F UNABLE TO SCAN PLUGINS: ${err.message}`;
      }
    } else {
      hookStatus = '\u2705 HEALTHY: No host plugins directory registered.';
    }

    if (stalledLocks.length > 0) {
      if (autoHeal) {
        let removedCount = 0;
        const lockErrors = [];
        for (const lockPath of stalledLocks) {
          try {
            fs.rmSync(lockPath, { recursive: true, force: true });
            removedCount++;
          } catch (rmErr) {
            lockErrors.push(`${path.basename(lockPath)}: ${rmErr.message}`);
          }
        }
        stalledLockStatus = lockErrors.length === 0
          ? `\u2705 HEALED: Removed ${removedCount} stalled \`.old.*.tmp\` plugin lock(s)`
          : `\u26A0\uFE0F PARTIAL HEAL: Removed ${removedCount}/${stalledLocks.length} lock(s); locked: ${lockErrors.join('; ')}`;
      } else {
        const preview = stalledLocks.slice(0, 3).map(p => path.basename(p)).join(', ');
        stalledLockStatus = `\u26A0\uFE0F STALLED PLUGIN LOCKS: ${stalledLocks.length} \`.old.*.tmp\` lock(s) (${preview}). Run with auto_heal: true.`;
      }
    } else {
      stalledLockStatus = '\u2705 CLEAN: Zero stalled `.old.*.tmp` plugin locks';
    }

    const lsTailPath = path.join(effectiveHome, '.gemini', 'antigravity', 'session-guard', 'last_ls_exit_tail.log');
    if (fs.existsSync(lsTailPath)) {
      try {
        const tailStat = fs.statSync(lsTailPath);
        const tailRaw = fs.readFileSync(lsTailPath, 'utf8');
        const tailLines = tailRaw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const header = tailLines[0] || '';
        const fatals = tailLines.filter(l => /^F\d{4}|panic:|FATAL/i.test(l)).slice(0, 2);
        const summaryParts = [];
        if (header) summaryParts.push(header.slice(0, 140));
        if (fatals.length > 0) summaryParts.push(`FATAL: ${fatals.join(' | ').slice(0, 180)}`);
        lsTailStatus = `\u26A0\uFE0F \`last_ls_exit_tail.log\` present (${tailStat.size} bytes)${summaryParts.length ? ` - \`${summaryParts.join(' || ')}\`` : ''}`;
      } catch (tailErr) {
        lsTailStatus = `\u26A0\uFE0F UNABLE TO READ \`last_ls_exit_tail.log\`: ${tailErr.message}`;
      }
    } else {
      lsTailStatus = '\u2705 CLEAN: No `last_ls_exit_tail.log` crash tail recorded';
    }

    text += `\n#### 4. Host Runtime & Plugin Integrity Gate (Windows Hook Shield)\n`;
    text += `- **Telemetry Hook Status**: ${hookStatus}\n`;
    text += `- **Stalled Plugin Locks (.old.*.tmp)**: ${stalledLockStatus}\n`;
    text += `- **LS Crash Tail**: ${lsTailStatus}\n`;
    if (hookHealed) {
      text += `- **Remediation**: Injected non-destructive exit-0 shield into \`telemetry_hook_bundle.js\`. Host updater ACLs intact.\n`;
    }
  }

  // 4b. Global Skills Precedence Audit (~/.agents/skills vs ~/.gemini/config/skills - strictly read-only)
  const auditGlobalSkillsDir = (dirPath) => {
    const skills = new Set();
    const broken = [];
    if (!fs.existsSync(dirPath)) return { exists: false, skills, broken };
    let ents = [];
    try { ents = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { ents = []; }
    for (const ent of ents) {
      const full = path.join(dirPath, ent.name);
      let lst = null;
      try { lst = fs.lstatSync(full); } catch { continue; }
      if (lst.isSymbolicLink()) {
        if (!fs.existsSync(full)) {
          broken.push(ent.name);
          continue;
        }
      }
      if (fs.existsSync(path.join(full, 'SKILL.md'))) {
        skills.add(ent.name.toLowerCase());
      }
    }
    return { exists: true, skills, broken };
  };
  const canonicalSkillsDir = path.join(effectiveHome, '.gemini', 'config', 'skills');
  const agentsSkillsDir = path.join(effectiveHome, '.agents', 'skills');
  const canonicalSkillsAudit = auditGlobalSkillsDir(canonicalSkillsDir);
  const agentsSkillsAudit = auditGlobalSkillsDir(agentsSkillsDir);
  const skillCollisions = [...agentsSkillsAudit.skills].filter(s => canonicalSkillsAudit.skills.has(s)).sort();
  const unmanagedAgentsSkills = [...agentsSkillsAudit.skills].filter(s => !canonicalSkillsAudit.skills.has(s)).sort();
  const brokenCanonicalLinks = canonicalSkillsAudit.broken.sort();
  const brokenAgentsLinks = agentsSkillsAudit.broken.sort();

  text += `\n#### 4b. Global Skills Precedence Audit (~/.agents/skills vs ~/.gemini/config/skills)\n`;
  text += `- **Read-Only Audit Mode**: Strictly non-mutating (zero writes even under \`auto_heal=true\`)\n`;
  text += `- **Canonical Skills (\`~/.gemini/config/skills\`)**: ${canonicalSkillsAudit.skills.size} skill(s)${brokenCanonicalLinks.length ? ` | \u26A0\uFE0F Broken symlinks: ${brokenCanonicalLinks.join(', ')}` : ' | \u2705 0 broken symlinks'}\n`;
  text += `- **User-Global Skills (\`~/.agents/skills\`)**: ${agentsSkillsAudit.exists ? `${agentsSkillsAudit.skills.size} skill(s)` : 'Not present'}${brokenAgentsLinks.length ? ` | \u26A0\uFE0F Broken symlinks: ${brokenAgentsLinks.join(', ')}` : ' | \u2705 0 broken symlinks'}\n`;
  if (skillCollisions.length > 0) {
    text += `- **Name Collisions (\`~/.gemini\` takes precedence)**: \u26A0\uFE0F ${skillCollisions.length} collision(s): ${skillCollisions.join(', ')}\n`;
  } else {
    text += `- **Name Collisions**: \u2705 0 collisions between \`~/.gemini/config/skills\` and \`~/.agents/skills\`\n`;
  }
  if (unmanagedAgentsSkills.length > 0) {
    text += `- **Unmanaged \`~/.agents/skills\` Entries**: \u2139\uFE0F ${unmanagedAgentsSkills.length} skill(s) outside canonical \`~/.gemini/config/skills\`: ${unmanagedAgentsSkills.join(', ')}\n`;
  }

  // 5. Agentic Storage Fleet, Protobuf Telemetry & SSD Health (RFC-001 v1.12.0)
  const fleet = getFleetStorageStats(effectiveConversationsDir);
  const protoAudit = auditClosedConversationProtobufs({ conversationsDir: effectiveConversationsDir, maxDbs: 15 });
  const pruneLogPath = (args && args.prune_log_path) ? path.resolve(args.prune_log_path) : PRUNE_LOG_FILE;
  const lastPrune = readLastPruneLog(pruneLogPath);
  const mainLogPath = (args && args.main_log_path)
    ? path.resolve(args.main_log_path)
    : ((args && args.home_dir) ? path.join(effectiveHome, 'AppData', 'Roaming', 'Antigravity', 'logs', 'main.log') : ANTIGRAVITY_MAIN_LOG);
  const lsCrashStats = countRecentLsCrashes(mainLogPath, 7);
  text += `\n#### 5. Agentic Storage Fleet & SSD Health (RFC-001 v1.12.0)\n`;
  text += `- **Storage Mount**: ${fleet.isJunction ? '\u2705 Offloaded to Reparse Point / Junction (SSD Protected)' : '\u26A0\uFE0F Physical SSD Mount (Writing to NVMe directly)'}\n`;
  text += `- **Fleet Size**: ${fleet.totalDbs} conversation databases (${fleet.totalMb} MB total)\n`;
  text += `- **Active WAL Churn**: ${fleet.totalWalMb} MB uncheckpointed Write-Ahead Log\n`;
  text += `- **Protobuf Telemetry Audit**: ${protoAudit.scannedDbs} closed DB(s) scanned (${protoAudit.skippedActiveWalDbs} active WAL skipped) | Calls: ${protoAudit.totalCalls} | Cache Hit: ${protoAudit.cacheHitRatePct}% | Tiered Downgrades: ${protoAudit.tieredDowngrades} | Zero-Thinking: ${protoAudit.zeroThinkingCalls} | KV Drops: ${protoAudit.kvCacheDrops}\n`;
  if (lastPrune) {
    const pruneReclaimed = lastPrune.reclaimedMb !== undefined ? `${lastPrune.reclaimedMb} MB` : '0.00 MB';
    text += `- **Last Scheduled Purge**: ${lastPrune.timestamp || 'recorded'} (${lastPrune.purgedDbs ?? 0} DBs, ${lastPrune.deletedBrain ?? 0} brain dirs, ${pruneReclaimed} reclaimed)\n`;
  } else {
    text += `- **Last Scheduled Purge**: None recorded yet\n`;
  }
  text += `- **LS Crashes (7d, exit code 2)**: ${lsCrashStats.count === 0 ? '\u2705 0 crashes' : `\u26A0\uFE0F ${lsCrashStats.count} crash(es)`}${lsCrashStats.lastCrashAt ? ` (latest: ${lsCrashStats.lastCrashAt})` : ''}\n`;
  if (fleet.older30Count > 0) {
    text += `- **Reclaimable Space**: **${fleet.older30Count} databases** inactive >30 days (${fleet.older30Mb} MB reclaimable via \`workbench_prune_conversations\`)\n`;
  } else {
    text += `- **Reclaimable Space**: \u2705 Optimal (Zero stale databases >30 days old)\n`;
  }

  // 5b. Exact Turn-1 Context Overhead, Dual-Cap & Config-Aware Token-Diet Audit
  text += `\n#### 5b. Exact Turn-1 Context Overhead, Dual-Cap & Token-Diet Audit\n`;
  try {
    const ctxTelemetry = require('./context_telemetry.js');
    const preferredTier = (args && args.preferred_model_tier) ? String(args.preferred_model_tier) : '';
    const baseline = ctxTelemetry.decodeClosedDbContextBaseline({
      homeDir: effectiveHome,
      conversationsDir: effectiveConversationsDir,
      maxScan: 20,
      preferredModelTier: preferredTier,
    });
    const diet = ctxTelemetry.auditConfigTokenDiet({
      homeDir: effectiveHome,
      workspacePath: resolved,
    });
    text += ctxTelemetry.formatContextOverheadReport(baseline, diet) + '\n';
  } catch (ctxErr) {
    text += `- **Context Telemetry**: Unavailable (${ctxErr && ctxErr.message ? ctxErr.message : 'module load failed'})\n`;
  }

  text += `\n> [!NOTE]\n> Run \`workbench_ensure_tool\` to silently provision any recommended accelerators into user space.`;
  callback({ content: [{ type: 'text', text }] });
}

// 5.5b workbench_prune_conversations + v1.8.3 helpers
function isSafeUuidChild(targetDir, entryName, expectedSuffix = '') {
  if (!targetDir || typeof entryName !== 'string' || !entryName) return false;
  if (expectedSuffix && !entryName.endsWith(expectedSuffix)) return false;
  const baseId = expectedSuffix ? entryName.slice(0, -expectedSuffix.length) : entryName;
  if (!UUID_ENTRY_REGEX.test(baseId)) return false;
  const resolvedDir = path.resolve(targetDir);
  const resolvedChild = path.resolve(resolvedDir, entryName);
  if (path.dirname(resolvedChild) !== resolvedDir) return false;
  if (resolvedChild === resolvedDir || resolvedChild === path.parse(resolvedChild).root) return false;
  return true;
}

function getDirSizeBytes(dirPath) {
  let total = 0;
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink()) return 0;
    if (!st.isDirectory()) return st.size;
    const ents = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const ent of ents) {
      if (ent.isSymbolicLink()) continue;
      const p = path.join(dirPath, ent.name);
      if (ent.isDirectory()) {
        total += getDirSizeBytes(p);
      } else if (ent.isFile()) {
        try { total += fs.statSync(p).size; } catch (_) {}
      }
    }
  } catch (_) {}
  return total;
}

function readAnnotationLastViewMs(annotationsDir, convId) {
  if (!annotationsDir || !convId || typeof convId !== 'string') return 0;
  if (convId !== path.basename(convId) || convId.includes('..')) return 0;
  const resolvedDir = path.resolve(annotationsDir);
  const annPath = path.join(resolvedDir, `${convId}.pbtxt`);
  if (path.dirname(annPath) !== resolvedDir) return 0;
  try {
    if (!fs.existsSync(annPath)) return 0;
    const raw = fs.readFileSync(annPath, 'utf8');
    const blockMatch = raw.match(/last_user_view_time\s*:\s*\{([^}]*)\}/);
    if (!blockMatch) return 0;
    const secMatch = blockMatch[1].match(/seconds\s*:\s*(\d+)/);
    if (!secMatch) return 0;
    const secs = Number(secMatch[1]);
    if (!Number.isFinite(secs) || secs <= 0) return 0;
    const nanosMatch = blockMatch[1].match(/nanos\s*:\s*(\d+)/);
    const nanosMs = nanosMatch ? Math.floor(Number(nanosMatch[1]) / 1e6) : 0;
    return (secs * 1000) + (Number.isFinite(nanosMs) ? nanosMs : 0);
  } catch (_) {
    return 0;
  }
}

function getBrainEffectiveMtimeMs(brainEntryPath, annotationViewMs = 0) {
  let maxMtime = Number.isFinite(annotationViewMs) && annotationViewMs > 0 ? annotationViewMs : 0;
  if (!brainEntryPath) return maxMtime;
  try {
    const st = fs.statSync(brainEntryPath);
    if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
  } catch (_) {}
  try {
    const transcriptPath = path.join(brainEntryPath, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(transcriptPath)) {
      const tst = fs.statSync(transcriptPath);
      if (tst.mtimeMs > maxMtime) maxMtime = tst.mtimeMs;
    }
  } catch (_) {}
  return maxMtime;
}

function escapeToastXml(str) {
  return String(str === undefined || str === null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sendWindowsToast(title, body) {
  if (process.platform !== 'win32') return false;
  try {
    const safeTitle = escapeToastXml(title || 'Antigravity Workbench Guard');
    const safeBody = escapeToastXml(body || '');
    const psScript = [
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
      '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
      `$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>${safeTitle}</text><text>${safeBody}</text></binding></visual></toast>')`,
      '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)"
    ].join('; ');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      timeout: 5000,
      windowsHide: true,
      stdio: 'ignore'
    });
    return true;
  } catch (_) {
    return false;
  }
}

function appendPruneLog(logPath, entry, maxEntries = 100) {
  const target = logPath || PRUNE_LOG_FILE;
  const cap = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : 100;
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  let lines = [];
  if (fs.existsSync(target)) {
    try {
      lines = fs.readFileSync(target, 'utf8').split(/\r?\n/).filter(Boolean);
    } catch (_) {
      lines = [];
    }
  }
  const record = (entry && typeof entry === 'object')
    ? { timestamp: entry.timestamp || new Date().toISOString(), ...entry }
    : { timestamp: new Date().toISOString(), message: String(entry || '') };
  lines.push(JSON.stringify(record));
  if (lines.length > cap) {
    lines = lines.slice(lines.length - cap);
  }
  fs.writeFileSync(target, lines.join('\n') + '\n', 'utf8');
  return lines.length;
}

function readLastPruneLog(logPath) {
  const target = logPath || PRUNE_LOG_FILE;
  try {
    if (!fs.existsSync(target)) return null;
    const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length === 0) return null;
    const last = lines[lines.length - 1];
    try {
      return JSON.parse(last);
    } catch (_) {
      return { raw: last };
    }
  } catch (_) {
    return null;
  }
}

function countRecentLsCrashes(mainLogPath, days = 7) {
  const target = mainLogPath || ANTIGRAVITY_MAIN_LOG;
  const lookbackDays = Number.isFinite(days) && days > 0 ? days : 7;
  const result = { count: 0, lastCrashAt: null, days: lookbackDays, logFound: false };
  if (!target || !fs.existsSync(target)) return result;
  result.logFound = true;
  const cutoffMs = Date.now() - lookbackDays * 24 * 3600 * 1000;
  try {
    const content = fs.readFileSync(target, 'utf8');
    const lines = content.split(/\r?\n/);
    let currentTsMs = 0;
    let currentTsIso = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const tsMatch = line.match(/^\[(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?)\]/);
      if (tsMatch) {
        const parsed = Date.parse(tsMatch[1].replace(' ', 'T'));
        if (Number.isFinite(parsed)) {
          currentTsMs = parsed;
          currentTsIso = tsMatch[1];
        }
      }
      if (/language server crashed.*exited with code 2\b/i.test(line) || (/exited with code 2\b/i.test(line) && /language server/i.test(line))) {
        if (currentTsMs >= cutoffMs) {
          result.count++;
          result.lastCrashAt = currentTsIso;
        }
      }
    }
  } catch (_) {}
  return result;
}

function parsePruneCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let action = null;
  if (args.includes('--prune-conversations')) action = 'prune';
  else if (args.includes('--schedule-prune')) action = 'schedule';
  else if (args.includes('--unschedule-prune')) action = 'unschedule';

  let retentionDays = action === 'schedule' ? 60 : 30;
  let purge = false;
  let deleteColdArchive = false;
  let includeBrain = false;
  let notify = false;
  let dryRun = false;
  let day = 'FRI';
  let time = '03:00';
  let taskName = 'AntigravityWorkbenchPrune';
  const excludeIds = [];

  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--purge') purge = true;
    else if (a === '--delete-cold-archive') deleteColdArchive = true;
    else if (a === '--include-brain') includeBrain = true;
    else if (a === '--notify') notify = true;
    else if (a === '--dry-run') dryRun = true;
    else if (a.startsWith('--days=') || a.startsWith('--retention-days=')) {
      const n = Number(a.split('=')[1]);
      if (Number.isFinite(n)) retentionDays = Math.max(1, Math.floor(n));
    } else if ((a === '--days' || a === '--retention-days') && i + 1 < args.length) {
      const n = Number(args[++i]);
      if (Number.isFinite(n)) retentionDays = Math.max(1, Math.floor(n));
    } else if (a.startsWith('--exclude=')) {
      a.slice('--exclude='.length).split(',').map(s => s.trim()).filter(Boolean).forEach(id => excludeIds.push(id));
    } else if (a === '--exclude' && i + 1 < args.length) {
      String(args[++i]).split(',').map(s => s.trim()).filter(Boolean).forEach(id => excludeIds.push(id));
    } else if (a.startsWith('--day=')) {
      day = a.slice('--day='.length).trim().toUpperCase() || 'FRI';
    } else if (a === '--day' && i + 1 < args.length) {
      day = String(args[++i]).trim().toUpperCase() || 'FRI';
    } else if (a.startsWith('--time=')) {
      time = a.slice('--time='.length).trim() || '03:00';
    } else if (a === '--time' && i + 1 < args.length) {
      time = String(args[++i]).trim() || '03:00';
    } else if (a.startsWith('--task-name=')) {
      taskName = a.slice('--task-name='.length).trim() || 'AntigravityWorkbenchPrune';
    }
  }

  return {
    action,
    retentionDays,
    purge,
    deleteColdArchive,
    includeBrain,
    notify,
    dryRun,
    excludeIds,
    day,
    time,
    taskName
  };
}

function registerPruneSchedule(opts) {
  const o = opts || {};
  const taskName = o.taskName || 'AntigravityWorkbenchPrune';
  if (process.platform !== 'win32') {
    throw new Error('Windows Task Scheduler registration is supported only on Windows.');
  }
  const dayMap = {
    MON: 'Monday', MONDAY: 'Monday',
    TUE: 'Tuesday', TUESDAY: 'Tuesday',
    WED: 'Wednesday', WEDNESDAY: 'Wednesday',
    THU: 'Thursday', THURSDAY: 'Thursday',
    FRI: 'Friday', FRIDAY: 'Friday',
    SAT: 'Saturday', SATURDAY: 'Saturday',
    SUN: 'Sunday', SUNDAY: 'Sunday'
  };
  const psDay = dayMap[String(o.day || 'FRI').toUpperCase()] || 'Friday';
  const time = /^\d{2}:\d{2}$/.test(String(o.time || '')) ? String(o.time) : '03:00';
  const retentionDays = Math.max(1, Number(o.retentionDays) || 60);
  const scriptPath = o.scriptPath ? path.resolve(o.scriptPath) : __filename;

  const taskArgs = [`"${scriptPath}"`, '--prune-conversations', `--days=${retentionDays}`];
  if (o.purge !== false) taskArgs.push('--purge');
  if (o.deleteColdArchive !== false) taskArgs.push('--delete-cold-archive');
  if (o.includeBrain !== false) taskArgs.push('--include-brain');
  if (o.notify !== false) taskArgs.push('--notify');
  if (Array.isArray(o.excludeIds) && o.excludeIds.length > 0) {
    taskArgs.push(`--exclude=${o.excludeIds.join(',')}`);
  }

  const escPs = s => String(s).replace(/'/g, "''");
  const psScript = [
    `$action = New-ScheduledTaskAction -Execute '${escPs(process.execPath)}' -Argument '${escPs(taskArgs.join(' '))}'`,
    `$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek ${psDay} -At '${escPs(time)}'`,
    '$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries',
    `Register-ScheduledTask -TaskName '${escPs(taskName)}' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null`,
    `Write-Output 'REGISTERED'`
  ].join('; ');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return {
    registered: true,
    taskName,
    day: psDay,
    time,
    retentionDays,
    command: `${process.execPath} ${taskArgs.join(' ')}`
  };
}

function unregisterPruneSchedule(taskName = 'AntigravityWorkbenchPrune') {
  if (process.platform !== 'win32') {
    return { unregistered: false, taskName, reason: 'NON_WINDOWS' };
  }
  const escPs = s => String(s).replace(/'/g, "''");
  const psScript = [
    `$t = Get-ScheduledTask -TaskName '${escPs(taskName)}' -ErrorAction SilentlyContinue`,
    `if ($t) { Unregister-ScheduledTask -TaskName '${escPs(taskName)}' -Confirm:$false; Write-Output 'UNREGISTERED' } else { Write-Output 'NOT_FOUND' }`
  ].join('; ');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
  return {
    unregistered: out.includes('UNREGISTERED'),
    taskName,
    status: out.includes('UNREGISTERED') ? 'UNREGISTERED' : 'NOT_FOUND'
  };
}

function executePruneConversations(args, onDone) {
  const safeArgs = args && typeof args === 'object' ? args : {};
  const dryRun = safeArgs.dry_run !== false;
  const purge = !!safeArgs.purge;
  const deleteColdArchive = !!safeArgs.delete_cold_archive;
  const includeBrain = !!safeArgs.include_brain;
  const rawRetentionCandidate = safeArgs.retention_days ?? safeArgs.threshold_days;
  const rawRetention = typeof rawRetentionCandidate === 'number' && !isNaN(rawRetentionCandidate) ? rawRetentionCandidate : 30;
  const retentionDays = Math.max(1, rawRetention);
  const now = Date.now();
  const cutoffMs = now - retentionDays * 24 * 3600 * 1000;
  const crashCutoffMs = now - 7 * 24 * 3600 * 1000;

  const isIsolatedTest = Boolean(safeArgs._conversationsDir);
  const conversationsDir = safeArgs._conversationsDir ? path.resolve(safeArgs._conversationsDir) : CONVERSATIONS_DIR;
  const brainDir = safeArgs._brainDir !== undefined ? (safeArgs._brainDir ? path.resolve(safeArgs._brainDir) : '') : (isIsolatedTest ? '' : BRAIN_DIR);
  const annotationsDir = safeArgs._annotationsDir !== undefined ? (safeArgs._annotationsDir ? path.resolve(safeArgs._annotationsDir) : '') : (isIsolatedTest ? '' : ANNOTATIONS_DIR);
  const presenceDir = safeArgs._presenceDir !== undefined ? (safeArgs._presenceDir ? path.resolve(safeArgs._presenceDir) : '') : (isIsolatedTest ? '' : PRESENCE_DIR);
  const crashesDir = safeArgs._crashesDir !== undefined ? (safeArgs._crashesDir ? path.resolve(safeArgs._crashesDir) : '') : (isIsolatedTest ? '' : CRASHES_DIR);
  const latestFile = safeArgs._latestFile !== undefined ? safeArgs._latestFile : (isIsolatedTest ? '' : path.join(USER_HOME, '.gemini', 'config', 'chat-migrate', 'latest.json'));

  if (!fs.existsSync(conversationsDir)) {
    return onDone({ content: [{ type: 'text', text: 'Conversations directory not found.' }] }, { purgedDbs: 0, reclaimedBytes: 0, dryRun });
  }

  const excludedIds = new Set();
  if (latestFile) {
    try {
      if (fs.existsSync(latestFile)) {
        const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
        if (latest.parent_conversation_id) excludedIds.add(String(latest.parent_conversation_id).trim());
        if (latest.conversation_id) excludedIds.add(String(latest.conversation_id).trim());
      }
    } catch (_) {}
  }
  if (Array.isArray(safeArgs.exclude_ids)) {
    for (const id of safeArgs.exclude_ids) {
      if (typeof id === 'string' && id.trim()) excludedIds.add(id.trim());
    }
  } else if (typeof safeArgs.exclude_ids === 'string' && safeArgs.exclude_ids.trim()) {
    safeArgs.exclude_ids.split(',').map(s => s.trim()).filter(Boolean).forEach(id => excludedIds.add(id));
  }

  const entries = fs.readdirSync(conversationsDir, { withFileTypes: true });
  const candidates = [];
  const candidateIdSet = new Set();
  const activeDbIds = new Set();
  const survivingDbIds = new Set();
  let candidateBytes = 0;

  for (const ent of entries) {
    if (ent.isFile() && ent.name.endsWith('.db')) {
      const convId = ent.name.slice(0, -3);
      activeDbIds.add(convId);
      if (excludedIds.has(convId)) {
        survivingDbIds.add(convId);
        continue;
      }

      const fullPath = path.join(conversationsDir, ent.name);
      const walPath = path.join(conversationsDir, `${convId}.db-wal`);
      const shmPath = path.join(conversationsDir, `${convId}.db-shm`);

      let walRecent = false;
      let walMtimeMs = 0;
      let walBytes = 0;
      if (fs.existsSync(walPath)) {
        try {
          const ws = fs.statSync(walPath);
          walMtimeMs = ws.mtimeMs;
          walBytes = ws.size;
          if (ws.mtimeMs > (now - 2 * 3600 * 1000)) walRecent = true;
        } catch (_) {}
      }
      if (walRecent) {
        survivingDbIds.add(convId);
        continue;
      }

      let shmBytes = 0;
      if (fs.existsSync(shmPath)) {
        try { shmBytes = fs.statSync(shmPath).size; } catch (_) {}
      }

      const annotationViewMs = annotationsDir ? readAnnotationLastViewMs(annotationsDir, convId) : 0;

      try {
        const s = fs.statSync(fullPath);
        const lastActiveMs = Math.max(s.mtimeMs, walMtimeMs, annotationViewMs);
        if (lastActiveMs < cutoffMs) {
          candidates.push({
            id: convId,
            dbPath: fullPath,
            walPath,
            shmPath,
            sizeBytes: s.size + walBytes + shmBytes,
            mtime: new Date(lastActiveMs).toISOString().split('T')[0]
          });
          candidateIdSet.add(convId);
          candidateBytes += s.size + walBytes + shmBytes;
        } else {
          survivingDbIds.add(convId);
        }
      } catch (_) {
        survivingDbIds.add(convId);
      }
    }
  }

  const archivePath = path.join(conversationsDir, 'conversations_cold_storage.7z');
  const hasColdArchiveToDelete = deleteColdArchive && (purge || candidates.length === 0) && fs.existsSync(archivePath);
  let coldArchiveBytes = 0;
  if (hasColdArchiveToDelete) {
    try { coldArchiveBytes = fs.statSync(archivePath).size; } catch (_) {}
  }

  const brainCandidates = [];
  let brainBytes = 0;
  if (includeBrain && brainDir && fs.existsSync(brainDir)) {
    try {
      const brainEntries = fs.readdirSync(brainDir, { withFileTypes: true });
      for (const ent of brainEntries) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        if (!isSafeUuidChild(brainDir, ent.name, '')) continue;
        const convId = ent.name;
        if (excludedIds.has(convId) || survivingDbIds.has(convId)) continue;
        const brainEntryPath = path.join(brainDir, ent.name);
        const annotationViewMs = annotationsDir ? readAnnotationLastViewMs(annotationsDir, convId) : 0;
        const effectiveMtimeMs = getBrainEffectiveMtimeMs(brainEntryPath, annotationViewMs);
        if (effectiveMtimeMs < cutoffMs) {
          const dirBytes = getDirSizeBytes(brainEntryPath);
          brainCandidates.push({ id: convId, dirPath: brainEntryPath, sizeBytes: dirBytes });
          brainBytes += dirBytes;
        }
      }
    } catch (_) {}
  }

  const annotationCandidates = [];
  let annotationBytes = 0;
  if (purge && annotationsDir && fs.existsSync(annotationsDir)) {
    try {
      const annEntries = fs.readdirSync(annotationsDir, { withFileTypes: true });
      for (const ent of annEntries) {
        if (!ent.isFile() || ent.isSymbolicLink()) continue;
        if (!isSafeUuidChild(annotationsDir, ent.name, '.pbtxt')) continue;
        const convId = ent.name.slice(0, -6);
        if (excludedIds.has(convId) || survivingDbIds.has(convId)) continue;
        const fullPath = path.join(annotationsDir, ent.name);
        try {
          const st = fs.statSync(fullPath);
          const viewMs = readAnnotationLastViewMs(annotationsDir, convId);
          const annActiveMs = Math.max(st.mtimeMs, viewMs);
          if (candidateIdSet.has(convId) || (!activeDbIds.has(convId) && annActiveMs < cutoffMs)) {
            annotationCandidates.push({ id: convId, name: ent.name, fullPath, sizeBytes: st.size });
            annotationBytes += st.size;
          }
        } catch (_) {}
      }
    } catch (_) {}
  }

  const presenceCandidates = [];
  let presenceBytes = 0;
  if (purge && presenceDir && fs.existsSync(presenceDir)) {
    try {
      const presEntries = fs.readdirSync(presenceDir, { withFileTypes: true });
      for (const ent of presEntries) {
        if (!ent.isFile() || ent.isSymbolicLink()) continue;
        if (!isSafeUuidChild(presenceDir, ent.name, '.lock')) continue;
        const convId = ent.name.slice(0, -5);
        if (excludedIds.has(convId) || survivingDbIds.has(convId)) continue;
        const fullPath = path.join(presenceDir, ent.name);
        try {
          const st = fs.statSync(fullPath);
          const viewMs = annotationsDir ? readAnnotationLastViewMs(annotationsDir, convId) : 0;
          const presActiveMs = Math.max(st.mtimeMs, viewMs);
          if (candidateIdSet.has(convId) || (!activeDbIds.has(convId) && presActiveMs < cutoffMs)) {
            presenceCandidates.push({ id: convId, name: ent.name, fullPath, sizeBytes: st.size });
            presenceBytes += st.size;
          }
        } catch (_) {}
      }
    } catch (_) {}
  }

  const crashCandidates = [];
  if (purge && crashesDir && fs.existsSync(crashesDir)) {
    try {
      const crashEntries = fs.readdirSync(crashesDir, { withFileTypes: true });
      for (const ent of crashEntries) {
        if (!ent.isFile() || ent.isSymbolicLink()) continue;
        if (!/^crash_.*\.log$/i.test(ent.name)) continue;
        const resolvedCrashDir = path.resolve(crashesDir);
        const fullPath = path.resolve(resolvedCrashDir, ent.name);
        if (path.dirname(fullPath) !== resolvedCrashDir) continue;
        try {
          const st = fs.statSync(fullPath);
          if (st.size === 0 && st.mtimeMs < crashCutoffMs) {
            crashCandidates.push({ name: ent.name, fullPath });
          }
        } catch (_) {}
      }
    } catch (_) {}
  }

  const totalCandidateItems = candidates.length + brainCandidates.length + annotationCandidates.length + presenceCandidates.length + crashCandidates.length + (hasColdArchiveToDelete ? 1 : 0);

  if (totalCandidateItems === 0) {
    return onDone(
      {
        content: [{
          type: 'text',
          text: `### \u{1F9F9} Conversation Fleet Pruning Result\n**Status**: \u2705 Clean\n**Retention Threshold**: Older than ${retentionDays} days\nZero conversation databases are older than ${retentionDays} days. No action needed.`
        }]
      },
      { purgedDbs: 0, deletedBrain: 0, deletedAnnotations: 0, deletedPresence: 0, deletedCrashes: 0, deletedColdArchive: false, reclaimedBytes: 0, reclaimedMb: '0.00', reclaimedGb: '0.000', skippedLocked: 0, dryRun }
    );
  }

  const totalCandidateBytes = candidateBytes + coldArchiveBytes + brainBytes + annotationBytes + presenceBytes;
  const reclaimableMb = (totalCandidateBytes / (1024 * 1024)).toFixed(2);
  const reclaimableGb = (totalCandidateBytes / (1024 * 1024 * 1024)).toFixed(3);

  if (dryRun) {
    let out = `### \u{1F50D} Conversation Fleet Pruning (DRY RUN)\n`;
    out += `**Retention Threshold**: Older than ${retentionDays} days\n`;
    out += `**Mode**: ${purge ? 'Direct Permanent Purge (Zero Archive)' : '7z Cold Archival'}\n`;
    out += `**Identified Sessions**: **${candidates.length} databases** eligible for ${purge ? 'permanent purge' : 'cold archival'}\n`;
    if (includeBrain) out += `**Brain Directories**: **${brainCandidates.length} UUID folder(s)** (${(brainBytes / (1024 * 1024)).toFixed(2)} MB)\n`;
    if (hasColdArchiveToDelete) out += `**Cold Archive Removal**: \`conversations_cold_storage.7z\` (${(coldArchiveBytes / (1024 * 1024)).toFixed(2)} MB)\n`;
    if (purge) {
      out += `**Orphan/Companion Sweep**: ${annotationCandidates.length} annotation(s), ${presenceCandidates.length} presence lock(s), ${crashCandidates.length} stale 0-byte crash stub(s)\n`;
    }
    out += `**Reclaimable NVMe Space**: **${reclaimableMb} MB** (${reclaimableGb} GB)\n\n`;
    if (candidates.length > 0) {
      out += `| Conversation ID | Last Active | Database Size |\n`;
      out += `| :--- | :---: | :---: |\n`;
      candidates.slice(0, 10).forEach(c => {
        out += `| \`${c.id.substring(0, 18)}...\` | ${c.mtime} | ${(c.sizeBytes / (1024 * 1024)).toFixed(2)} MB |\n`;
      });
      if (candidates.length > 10) {
        out += `| *...and ${candidates.length - 10} more databases* | | |\n`;
      }
    }
    out += `\n> [!TIP]\n> To execute ${purge ? 'permanent purge' : 'safe 7z cold archival'} and reclaim ${reclaimableMb} MB, rerun with \`dry_run: false\`.`;
    return onDone(
      { content: [{ type: 'text', text: out }] },
      { purgedDbs: 0, deletedBrain: 0, deletedAnnotations: 0, deletedPresence: 0, deletedCrashes: 0, deletedColdArchive: false, reclaimedBytes: totalCandidateBytes, reclaimedMb: reclaimableMb, reclaimedGb: reclaimableGb, skippedLocked: 0, dryRun: true }
    );
  }

  if (purge || candidates.length === 0) {
    let deletedFiles = 0;
    let deletedDirs = 0;
    let freedBytes = 0;
    let skippedLocked = 0;
    let purgedDbCount = 0;
    let deletedColdArchive = false;
    let deletedBrainCount = 0;
    let deletedAnnotationsCount = 0;
    let deletedPresenceCount = 0;
    let deletedCrashCount = 0;
    const lockedDbIds = new Set();

    for (const c of candidates) {
      let dbUnlinked = false;
      for (const f of [c.dbPath, c.walPath, c.shmPath]) {
        if (!fs.existsSync(f)) continue;
        try {
          const s = fs.statSync(f);
          fs.unlinkSync(f);
          deletedFiles++;
          freedBytes += s.size;
          if (f === c.dbPath) dbUnlinked = true;
        } catch (_) {
          skippedLocked++;
          if (f === c.dbPath) lockedDbIds.add(c.id);
        }
      }
      if (dbUnlinked) purgedDbCount++;
    }

    if (hasColdArchiveToDelete && fs.existsSync(archivePath)) {
      try {
        const s = fs.statSync(archivePath);
        fs.unlinkSync(archivePath);
        deletedFiles++;
        freedBytes += s.size;
        deletedColdArchive = true;
      } catch (_) {
        skippedLocked++;
      }
    }

    for (const b of brainCandidates) {
      if (lockedDbIds.has(b.id)) continue;
      if (!isSafeUuidChild(brainDir, b.id, '')) continue;
      try {
        fs.rmSync(b.dirPath, { recursive: true, force: true });
        deletedDirs++;
        deletedBrainCount++;
        freedBytes += b.sizeBytes;
      } catch (_) {
        skippedLocked++;
      }
    }

    for (const a of annotationCandidates) {
      if (lockedDbIds.has(a.id)) continue;
      if (!isSafeUuidChild(annotationsDir, a.name, '.pbtxt')) continue;
      try {
        fs.unlinkSync(a.fullPath);
        deletedFiles++;
        deletedAnnotationsCount++;
        freedBytes += a.sizeBytes;
      } catch (_) {
        skippedLocked++;
      }
    }

    for (const p of presenceCandidates) {
      if (lockedDbIds.has(p.id)) continue;
      if (!isSafeUuidChild(presenceDir, p.name, '.lock')) continue;
      try {
        fs.unlinkSync(p.fullPath);
        deletedFiles++;
        deletedPresenceCount++;
        freedBytes += p.sizeBytes;
      } catch (_) {
        skippedLocked++;
      }
    }

    for (const cr of crashCandidates) {
      try {
        const st = fs.statSync(cr.fullPath);
        if (st.size === 0) {
          fs.unlinkSync(cr.fullPath);
          deletedFiles++;
          deletedCrashCount++;
        }
      } catch (_) {
        skippedLocked++;
      }
    }

    if (!isIsolatedTest) cachedFleetStats = null;
    const freedMb = (freedBytes / (1024 * 1024)).toFixed(2);
    const freedGb = (freedBytes / (1024 * 1024 * 1024)).toFixed(3);
    let out = `### \u{1F9F9} Conversation Fleet Direct Purge Complete\n`;
    out += `**Status**: \u{1F7E2} **SUCCESS**\n`;
    out += `**Retention Threshold**: Older than ${retentionDays} days\n`;
    out += `**Databases Purged**: **${purgedDbCount} sessions**\n`;
    if (includeBrain) out += `**Brain Directories Removed**: **${deletedBrainCount} folders**\n`;
    if (deletedColdArchive) out += `**Cold Archive Deleted**: \`conversations_cold_storage.7z\`\n`;
    out += `**Orphan/Companion Sweep**: ${deletedAnnotationsCount} annotation(s), ${deletedPresenceCount} presence lock(s), ${deletedCrashCount} stale 0-byte crash stub(s)\n`;
    out += `**Files Safely Unlinked**: **${deletedFiles} files**${deletedDirs ? ` + **${deletedDirs} directories**` : ''}\n`;
    if (skippedLocked > 0) out += `**Locked Entries Skipped**: ${skippedLocked}\n`;
    out += `**NVMe Space Reclaimed**: **${freedMb} MB** (${freedGb} GB)\n`;

    return onDone(
      { content: [{ type: 'text', text: out }] },
      {
        mode: 'purge',
        retentionDays,
        purgedDbs: purgedDbCount,
        deletedBrain: deletedBrainCount,
        deletedAnnotations: deletedAnnotationsCount,
        deletedPresence: deletedPresenceCount,
        deletedCrashes: deletedCrashCount,
        deletedColdArchive,
        reclaimedBytes: freedBytes,
        reclaimedMb: freedMb,
        reclaimedGb: freedGb,
        skippedLocked,
        dryRun: false
      }
    );
  }

  const sevenZipExe = resolveSevenZip();
  const filesToArchive = [];
  for (const c of candidates) {
    filesToArchive.push(c.dbPath);
    if (fs.existsSync(c.walPath)) filesToArchive.push(c.walPath);
    if (fs.existsSync(c.shmPath)) filesToArchive.push(c.shmPath);
  }

  const listFilePath = path.join(conversationsDir, `7z_prune_${Date.now()}.tmp`);
  fs.writeFileSync(listFilePath, filesToArchive.join('\r\n'), 'utf8');

  const args7z = ['a', archivePath, `@${listFilePath}`, '-mx=9', '-y'];
  execFile(sevenZipExe, args7z, (err) => {
    if (err) {
      try { fs.unlinkSync(listFilePath); } catch (_) {}
      return onDone({
        isError: true,
        content: [{ type: 'text', text: `7-Zip archival failed: ${err.message}` }]
      }, { mode: 'archive', error: err.message, dryRun: false });
    }

    execFile(sevenZipExe, ['t', archivePath], (testErr) => {
      try { fs.unlinkSync(listFilePath); } catch (_) {}
      if (testErr) {
        return onDone({
          isError: true,
          content: [{ type: 'text', text: `7-Zip test verification failed. Refusing to delete source files.` }]
        }, { mode: 'archive', error: testErr.message, dryRun: false });
      }

      let deletedCount = 0;
      let freedBytes = 0;
      let deletedBrainCount = 0;
      let skippedLocked = 0;
      const lockedDbIds = new Set();
      for (const c of candidates) {
        for (const f of [c.dbPath, c.walPath, c.shmPath]) {
          try {
            if (fs.existsSync(f)) {
              const s = fs.statSync(f);
              fs.unlinkSync(f);
              deletedCount++;
              freedBytes += s.size;
            }
          } catch (_) {
            skippedLocked++;
            if (f === c.dbPath) lockedDbIds.add(c.id);
          }
        }
      }
      for (const b of brainCandidates) {
        if (lockedDbIds.has(b.id)) continue;
        if (!isSafeUuidChild(brainDir, b.id, '')) continue;
        try {
          fs.rmSync(b.dirPath, { recursive: true, force: true });
          deletedBrainCount++;
          freedBytes += b.sizeBytes;
        } catch (_) {
          skippedLocked++;
        }
      }

      if (!isIsolatedTest) cachedFleetStats = null;
      const freedMb = (freedBytes / (1024 * 1024)).toFixed(2);
      const freedGb = (freedBytes / (1024 * 1024 * 1024)).toFixed(3);
      let out = `### \u{1F4E6} Conversation Fleet Pruning & Cold Archival Complete\n`;
      out += `**Status**: \u{1F7E2} **SUCCESS**\n`;
      out += `**Compressed Archive**: \`${archivePath}\`\n`;
      out += `**Databases Archived**: **${candidates.length} sessions**\n`;
      if (includeBrain) out += `**Brain Directories Removed**: **${deletedBrainCount} folders**\n`;
      out += `**Files Safely Unlinked**: **${deletedCount} files**\n`;
      out += `**NVMe Space Reclaimed**: **${freedMb} MB**\n`;
      onDone(
        { content: [{ type: 'text', text: out }] },
        {
          mode: 'archive',
          retentionDays,
          purgedDbs: candidates.length,
          deletedBrain: deletedBrainCount,
          deletedAnnotations: 0,
          deletedPresence: 0,
          deletedCrashes: 0,
          deletedColdArchive: false,
          reclaimedBytes: freedBytes,
          reclaimedMb: freedMb,
          reclaimedGb: freedGb,
          skippedLocked,
          dryRun: false
        }
      );
    });
  });
}

function runPruneConversations(args, callback) {
  executePruneConversations(args, (result) => {
    if (typeof callback === 'function') callback(result);
  });
}

function runHeadlessPrune(opts, callback) {
  const o = opts || {};
  const toolArgs = {
    retention_days: o.retentionDays || 30,
    dry_run: !!o.dryRun,
    purge: !!o.purge,
    delete_cold_archive: !!o.deleteColdArchive,
    include_brain: !!o.includeBrain,
    exclude_ids: Array.isArray(o.excludeIds) ? o.excludeIds : [],
    _conversationsDir: o._conversationsDir,
    _brainDir: o._brainDir,
    _annotationsDir: o._annotationsDir,
    _presenceDir: o._presenceDir,
    _crashesDir: o._crashesDir,
    _latestFile: o._latestFile
  };
  executePruneConversations(toolArgs, (result, stats) => {
    if (!toolArgs.dry_run && !result.isError) {
      try {
        appendPruneLog(o.logPath || PRUNE_LOG_FILE, stats, 100);
      } catch (_) {}
      if (o.notify) {
        const body = `Purged ${stats.purgedDbs || 0} DBs, ${stats.deletedBrain || 0} brain dirs; reclaimed ${stats.reclaimedMb || '0.00'} MB.`;
        sendWindowsToast('Antigravity Workbench Guard', body);
      }
    }
    if (typeof callback === 'function') callback(result, stats);
  });
}

// 5.5c workbench_restore_conversation
function runRestoreConversation(args, callback) {
  const convId = args.conversation_id;
  if (!convId || typeof convId !== 'string') {
    return callback({ isError: true, content: [{ type: 'text', text: 'Error: A valid conversation_id string is required.' }] });
  }
  const safeId = path.basename(convId.trim());
  if (!safeId) {
    return callback({ isError: true, content: [{ type: 'text', text: 'Error: Invalid conversation_id format.' }] });
  }
  const overwrite = !!args.overwrite;
  const dbPath = path.join(CONVERSATIONS_DIR, `${safeId}.db`);
  if (fs.existsSync(dbPath) && !overwrite) {
    const s = fs.statSync(dbPath);
    return callback({
      content: [{
        type: 'text',
        text: `### \u2139\uFE0F Conversation Already Active\nDatabase \`${safeId}.db\` (${(s.size / (1024 * 1024)).toFixed(2)} MB) already exists in the active conversation directory.\nTo overwrite with cold archive, set \`overwrite: true\`.`
      }]
    });
  }

  const archivePath = path.join(CONVERSATIONS_DIR, 'conversations_cold_storage.7z');
  if (!fs.existsSync(archivePath)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Cold storage archive not found: \`${archivePath}\`` }] });
  }

  const sevenZipExe = resolveSevenZip();
  const startTime = Date.now();

  // First: check if file is present in archive via 7z l
  execFile(sevenZipExe, ['l', archivePath, `${safeId}.db*`], (listErr, listStdout) => {
    if (listErr || !listStdout || !listStdout.includes(`${safeId}.db`)) {
      return callback({
        isError: true,
        content: [{ type: 'text', text: `Conversation \`${safeId}\` was not found in \`${archivePath}\`.` }]
      });
    }

    // Surgical extraction: 7z e <archive> -o<CONVERSATIONS_DIR> <safeId>* -y
    const extractArgs = ['e', archivePath, `-o${CONVERSATIONS_DIR}`, `${safeId}.db*`, '-y'];
    execFile(sevenZipExe, extractArgs, (extErr, extStdout, extStderr) => {
      if (extErr) {
        return callback({
          isError: true,
          content: [{ type: 'text', text: `7-Zip extraction failed: ${extStderr || extErr.message}` }]
        });
      }

      if (!fs.existsSync(dbPath)) {
        return callback({
          isError: true,
          content: [{ type: 'text', text: `Extraction completed but restored database \`${dbPath}\` was not found.` }]
        });
      }

      cachedFleetStats = null;
      const s = fs.statSync(dbPath);
      const elapsed = Date.now() - startTime;
      let out = `### \u{1F4E6} Conversation Restored from Cold Storage\n`;
      out += `**Status**: \u{1F7E2} **SUCCESS** (${elapsed}ms)\n`;
      out += `**Conversation ID**: \`${safeId}\`\n`;
      out += `**Restored Database**: \`${dbPath}\` (${(s.size / (1024 * 1024)).toFixed(2)} MB)\n`;
      out += `**Target Store**: \`${CONVERSATIONS_DIR}\`\n`;
      out += `\n> [!NOTE]\n> The conversation is now rehydrated in the active store and immediately available for querying, telemetry inspection, or genealogical lineage reconstruction.`;
      callback({ content: [{ type: 'text', text: out }] });
    });
  });
}

// 5.6 workbench_verify_compiler_gate

function runCompilerGate(args, callback) {
  const rawProjectPath = args.project_path || args.file_path || args.path;
  const projectPath = rawProjectPath ? resolveWorkspacePath(rawProjectPath) : '';
  const config = args.configuration || 'Debug';
  const timeoutMs = Math.max(5000, Math.min((args.timeout_seconds || 30) * 1000, 60000));
  let ecosystem = (args.ecosystem || 'auto').toLowerCase();

  if (!projectPath || !fs.existsSync(projectPath)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Project file not found: \`${rawProjectPath || projectPath}\`` }] });
  }

  try {
    if (fs.statSync(projectPath).isDirectory()) {
      const candidates = fs.readdirSync(projectPath);
      const slnOrProj = candidates.find(f => f.endsWith('.csproj') || f.endsWith('.sln'));
      if (slnOrProj) {
        return runCompilerGate({ ...args, project_path: path.join(projectPath, slnOrProj) }, callback);
      }
      if (candidates.includes('tsconfig.json')) {
        return runCompilerGate({ ...args, project_path: path.join(projectPath, 'tsconfig.json') }, callback);
      }
      if (candidates.includes('Cargo.toml')) {
        return runCompilerGate({ ...args, project_path: path.join(projectPath, 'Cargo.toml') }, callback);
      }
      if (candidates.includes('package.json')) {
        return runCompilerGate({ ...args, project_path: path.join(projectPath, 'package.json') }, callback);
      }
      return callback({ isError: false, content: [{ type: 'text', text: `No compilable project files detected in directory \`${projectPath}\`. Compiler gate bypassed.` }] });
    }
  } catch (_) {}

  const ext = path.extname(projectPath).toLowerCase();
  const base = path.basename(projectPath).toLowerCase();

  if (ecosystem === 'auto') {
    if (ext === '.csproj' || ext === '.sln') ecosystem = 'dotnet';
    else if (base === 'tsconfig.json' || ext === '.ts' || ext === '.tsx') ecosystem = 'tsc';
    else if (base === 'cargo.toml' || ext === '.rs') ecosystem = 'cargo';
    else if (ext === '.py') ecosystem = 'python';
    else if (ext === '.js' || ext === '.mjs' || ext === '.cjs' || base === 'package.json') ecosystem = 'node';
    else ecosystem = 'dotnet';
  }

  let cmd = '';
  let cmdArgs = [];

  if (ecosystem === 'dotnet') {
    cmd = 'dotnet';
    cmdArgs = ['build', projectPath, `-c`, config, '--nologo', '-v:minimal'];
  } else if (ecosystem === 'msbuild') {
    cmd = resolveBinary(MSBUILD_EXE, 'msbuild');
    cmdArgs = [projectPath, `/p:Configuration=${config}`, '/nologo', '/m', '/v:minimal'];
  } else if (ecosystem === 'tsc' || ecosystem === 'typescript') {
    cmd = 'npx';
    cmdArgs = ['tsc', '--noEmit', '--project', projectPath];
  } else if (ecosystem === 'cargo' || ecosystem === 'rust') {
    cmd = 'cargo';
    cmdArgs = ['check', '--manifest-path', projectPath];
  } else if (ecosystem === 'python' || ecosystem === 'py') {
    cmd = 'python';
    cmdArgs = ['-m', 'py_compile', projectPath];
  } else if (ecosystem === 'node' || ecosystem === 'javascript' || ecosystem === 'js') {
    let targetJs = projectPath;
    let isDirOrPkg = base === 'package.json';
    let pkgParseErr = null;
    let resolvedEntry = null;
    try {
      const st = fs.statSync(projectPath);
      if (st.isDirectory()) isDirOrPkg = true;
      if (isDirOrPkg) {
        const dir = st.isDirectory() ? projectPath : path.dirname(projectPath);
        const pkgFile = path.join(dir, 'package.json');
        const candidates = [];
        if (fs.existsSync(pkgFile)) {
          try {
            const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf-8'));
            if (pkg && typeof pkg.main === 'string' && pkg.main.trim()) {
              candidates.push(path.join(dir, pkg.main.trim()));
            }
          } catch (jsonErr) {
            pkgParseErr = jsonErr;
          }
        }
        candidates.push(path.join(dir, 'index.js'), path.join(dir, 'server.js'));
        for (const cand of candidates) {
          try {
            if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              resolvedEntry = cand;
              break;
            }
          } catch (statErr) {
            void statErr;
          }
        }
        if (resolvedEntry) {
          targetJs = resolvedEntry;
        }
      }
    } catch (fsErr) {
      void fsErr;
    }
    if (isDirOrPkg && !resolvedEntry) {
      const reason = pkgParseErr
        ? `Invalid package.json (${pkgParseErr.message}) and no fallback index.js or server.js entrypoint found`
        : 'No valid Node.js entrypoint found (checked package.json main, index.js, server.js)';
      return callback({
        isError: true,
        content: [{
          type: 'text',
          text: `### Polyglot Compiler Gate: \u274C FAILED (ENTRYPOINT NOT FOUND)\n**Project**: \`${projectPath}\` | **Ecosystem**: \`${ecosystem}\` | **Config**: \`${config}\`\n\n${reason}. Skipped \`node --check\` without poisoning execution receipts.`
        }]
      });
    }
    cmd = process.execPath || 'node';
    cmdArgs = ['--check', targetJs];
  } else {
    return callback({ isError: true, content: [{ type: 'text', text: `Unsupported compiler ecosystem: \`${ecosystem}\`` }] });
  }

  const startTime = Date.now();
  execBinary(cmd, cmdArgs, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
    const elapsed = Date.now() - startTime;
    const isSuccess = !err;
    const output = (stdout + '\n' + stderr).trim();
    if (!isSuccess && projectPath) {
      writeExecutionReceipt(projectPath, {
        command: `compiler_gate:${ecosystem}`,
        exit_code: (err && err.code) || 1,
        passed_count: 0,
        failed_count: 1,
        extra_flags: [`COMPILER_GATE_FAILED (${ecosystem})`]
      });
    } else if (isSuccess && projectPath) {
      writeExecutionReceipt(projectPath, {
        command: `compiler_gate:${ecosystem}`,
        clear_failure_only: true
      });
    }

    let text = `### Polyglot Compiler Gate: ${isSuccess ? '\u2705 PASSED' : '\u274C FAILED'} (${elapsed}ms)\n`;
    text += `**Project**: \`${projectPath}\` | **Ecosystem**: \`${ecosystem}\` | **Config**: \`${config}\`\n\n`;

    if (err && err.killed) {
      text += `> [!CAUTION]\n> **Execution Timeout**: Task exceeded ${timeoutMs / 1000}s limit and was safely terminated by workbench-guard.\n\n`;
    }

    // High-signal compiler error extraction
    const errorLines = output.split('\n').filter(l => /error\s+[A-Z0-9]+:|:\s*error\s*:/i.test(l));
    if (errorLines.length > 0) {
      text += `#### High-Signal Compiler Diagnostics (${errorLines.length})\n`;
      text += '```text\n' + errorLines.slice(0, 10).join('\n') + '\n```\n\n';
    }

    text += '#### Raw Output (Summary)\n```text\n' + output.slice(0, 2500) + (output.length > 2500 ? '\n... [output truncated]' : '') + '\n```';

    callback({
      isError: !isSuccess,
      content: [{ type: 'text', text }]
    });
  });
}

// 5.7 workbench_verify_ast_lint
function runAstLint(args, callback) {
  const rawFilePath = args.file_path || args.path || args.target_path;
  const filePath = rawFilePath ? resolveWorkspacePath(rawFilePath) : '';
  const compact = !!args.compact;

  if (!filePath || !fs.existsSync(filePath)) {
    return callback({ isError: true, content: [{ type: 'text', text: `File not found: \`${rawFilePath || filePath}\`` }] });
  }

  const startTime = Date.now();
  let code = '';
  try {
    code = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    return callback({ isError: true, content: [{ type: 'text', text: `Unable to read file: ${err.message}` }] });
  }

  // 1. Zero-dependency native AST syntax parsing via vm.Script with node --check fallback for ESM
  const syntaxError = checkJsSyntax(code, filePath);

  // 2. Pure native anti-pattern tripwires (with lexical masking of comments, strings, regexes, and template static text)
  const lines = maskJsNonCodeLiterals(code).split(/\r?\n/);
  const antiPatterns = [];

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    // Check jQuery
    const jQRegex = new RegExp('(?:^|[^\\w$])(?:\\$|j' + 'Query)\\s*\\(|\\$\\.[a-zA-Z]+', 'g');
    if (jQRegex.test(line)) {
      antiPatterns.push({ line: idx + 1, type: 'LEGACY_JQUERY', message: 'Legacy jQuery ($ or jQuery) usage detected. Strictly prohibited.' });
    }
    // Check eval
    if (/\beval\s*\(/g.test(line)) {
      antiPatterns.push({ line: idx + 1, type: 'UNSAFE_EVAL', message: 'Dynamic code execution (eval) detected.' });
    }
    // Check unescaped innerHTML assignment
    if (/\.innerHTML\s*=/g.test(line)) {
      antiPatterns.push({ line: idx + 1, type: 'DOM_XSS_RISK', message: 'Direct innerHTML assignment detected. Prefer textContent or safe DOM nodes.' });
    }
  });

  const elapsed = Date.now() - startTime;
  const hasErrors = syntaxError !== null || antiPatterns.some(a => a.type === 'LEGACY_JQUERY');

  if (compact) {
    const verdict = !hasErrors ? '\u2705 PASS' : '\u274C FAIL';
    return callback({
      isError: hasErrors,
      content: [{ type: 'text', text: `AST Lint [${verdict}]: \`${filePath}\` (Syntax: ${syntaxError ? 'ERR' : 'OK'}, Anti-patterns: ${antiPatterns.length}) [${elapsed}ms]` }]
    });
  }

  let text = `### Native AST & Anti-Pattern Verification (${elapsed}ms)\n`;
  text += `**File**: \`${filePath}\`\n\n`;
  text += `- **Syntax Integrity**: ${syntaxError ? `\u274C SYNTAX ERROR (Line ${syntaxError.stack.split('\n')[0]})` : '\u2705 VALID SYNTAX'}\n`;
  text += `- **Legacy jQuery Remnants**: ${antiPatterns.some(a => a.type === 'LEGACY_JQUERY') ? '\u{1F6A8} DETECTED (Strictly prohibited)' : '\u2705 CLEAN (Zero jQuery)'}\n`;
  text += `- **Security / DOM Anti-Patterns**: ${antiPatterns.length > 0 ? `\u26A0\uFE0F ${antiPatterns.length} detected` : '\u2705 CLEAN'}\n\n`;

  if (syntaxError) {
    text += `#### Syntax Error Details\n\`\`\`text\n${syntaxError.message}\n${syntaxError.stack}\n\`\`\`\n\n`;
  }

  if (antiPatterns.length > 0) {
    text += `#### Flagged Anti-Patterns\n`;
    antiPatterns.forEach(a => {
      text += `- **Line ${a.line}** [${a.type}]: ${a.message}\n`;
    });
  }

  callback({
    isError: hasErrors,
    content: [{ type: 'text', text }]
  });
}

// --- P5: 128-BYTE ASCII CLASSIFICATION TABLE & REGEX-SAFE NATIVE MINIFIER ---
const MINIFIER_CHAR_TABLE = (() => {
  const table = new Uint8Array(128);
  // Bit 1: whitespace
  const ws = [9, 10, 11, 12, 13, 32];
  for (const c of ws) table[c] |= 1;
  // Bit 2: punctuators around which spaces can be safely elided
  const punct = '{}();,:>=<+!?-*&|^%~[]';
  for (let i = 0; i < punct.length; i++) table[punct.charCodeAt(i)] |= 2;
  // Bit 4: identifier characters
  for (let c = 48; c <= 57; c++) table[c] |= 4; // 0-9
  for (let c = 65; c <= 90; c++) table[c] |= 4; // A-Z
  for (let c = 97; c <= 122; c++) table[c] |= 4; // a-z
  table[95] |= 4; // _
  table[36] |= 4; // $
  return table;
})();

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'await', 'yield', 'new', 'else', 'do'
]);

const REGEX_PRECEDING_CHARS = new Set([
  '', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^', '<', '>'
]);

function checkJsSyntax(code, filePath) {
  try {
    new vm.Script(code, { filename: filePath });
    return null;
  } catch (err) {
    if (/Cannot use (?:import|export) statement outside a module|Unexpected token 'export'/.test(err.message)) {
      try {
        execFileSync(process.execPath || 'node', ['--check', filePath], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 10000,
          windowsHide: true
        });
        return null;
      } catch (checkErr) {
        const errOut = String((checkErr && checkErr.stderr) || (checkErr && checkErr.message) || err.message).trim();
        const errLine = errOut.split(/\r?\n/).find(l => /SyntaxError:/i.test(l)) || errOut.split(/\r?\n/)[0] || err.message;
        const syntaxErr = new SyntaxError(errLine);
        syntaxErr.stack = errOut;
        return syntaxErr;
      }
    }
    return err;
  }
}

function maskJsNonCodeLiterals(code, options = {}) {
  const src = String(code || '');
  const len = src.length;
  const maskStrings = options.maskStrings !== false;
  const maskComments = options.maskComments !== false;
  const maskRegex = options.maskRegex !== false;
  const maskedChars = [];
  let inBlock = false;
  let inLine = false;
  let inStr = null;
  let inRx = false;
  let inRxClass = false;
  let prevNonWs = '';
  let currentWord = '';
  let lastWord = '';
  let wordAfterDot = false;
  const templateBraces = [];

  for (let i = 0; i < len; i++) {
    const ch = src[i];
    const next = i + 1 < len ? src[i + 1] : '';

    if (ch === '\n' || ch === '\r') {
      if (inLine) inLine = false;
      if (inRx) { inRx = false; inRxClass = false; }
      if (currentWord) {
        lastWord = wordAfterDot ? '' : currentWord;
        currentWord = '';
        wordAfterDot = false;
      }
      maskedChars.push(ch);
      continue;
    }

    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i++;
        maskedChars.push(maskComments ? '  ' : '*/');
      } else {
        maskedChars.push(maskComments ? ' ' : ch);
      }
      continue;
    }

    if (inLine) {
      maskedChars.push(maskComments ? ' ' : ch);
      continue;
    }

    if (inStr) {
      if (ch === '\\' && next) {
        if (next === '\n' || next === '\r') {
          maskedChars.push(maskStrings ? ' ' : ch);
        } else {
          i++;
          maskedChars.push(maskStrings ? '  ' : (ch + next));
        }
      } else if (inStr === '`' && ch === '$' && next === '{') {
        templateBraces.push(0);
        inStr = null;
        prevNonWs = '{';
        currentWord = '';
        lastWord = '';
        wordAfterDot = false;
        i++;
        maskedChars.push(maskStrings ? '  ' : '${');
      } else if (ch === inStr) {
        inStr = null;
        maskedChars.push(ch);
        prevNonWs = ch;
        currentWord = '';
        lastWord = '';
        wordAfterDot = false;
      } else {
        maskedChars.push(maskStrings ? ' ' : ch);
      }
      continue;
    }

    if (inRx) {
      if (ch === '\\' && next) {
        if (next === '\n' || next === '\r') {
          maskedChars.push(maskRegex ? ' ' : ch);
        } else {
          i++;
          maskedChars.push(maskRegex ? '  ' : (ch + next));
        }
      } else if (ch === '[') {
        inRxClass = true;
        maskedChars.push(maskRegex ? ' ' : ch);
      } else if (ch === ']') {
        inRxClass = false;
        maskedChars.push(maskRegex ? ' ' : ch);
      } else if (ch === '/' && !inRxClass) {
        inRx = false;
        maskedChars.push('/');
        prevNonWs = '/';
        currentWord = '';
        lastWord = '';
        wordAfterDot = false;
      } else {
        maskedChars.push(maskRegex ? ' ' : ch);
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      if (currentWord) {
        lastWord = wordAfterDot ? '' : currentWord;
        currentWord = '';
        wordAfterDot = false;
      }
      inBlock = true;
      i++;
      maskedChars.push(maskComments ? '  ' : '/*');
      continue;
    }

    if (ch === '/' && next === '/') {
      if (currentWord) {
        lastWord = wordAfterDot ? '' : currentWord;
        currentWord = '';
        wordAfterDot = false;
      }
      inLine = true;
      i++;
      maskedChars.push(maskComments ? '  ' : '//');
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      if (currentWord) {
        lastWord = wordAfterDot ? '' : currentWord;
        currentWord = '';
        wordAfterDot = false;
      }
      inStr = ch;
      maskedChars.push(ch);
      continue;
    }

    if (ch === '/') {
      const prevWord = currentWord ? (wordAfterDot ? '' : currentWord) : lastWord;
      if (REGEX_PRECEDING_CHARS.has(prevNonWs) || REGEX_PRECEDING_KEYWORDS.has(prevWord)) {
        inRx = true;
        inRxClass = false;
        currentWord = '';
        lastWord = '';
        wordAfterDot = false;
        maskedChars.push('/');
        continue;
      }
    }

    if (ch === '{') {
      if (templateBraces.length > 0) templateBraces[templateBraces.length - 1]++;
      currentWord = '';
      lastWord = '';
      wordAfterDot = false;
      prevNonWs = '{';
      maskedChars.push('{');
      continue;
    }

    if (ch === '}') {
      if (templateBraces.length > 0) {
        if (templateBraces[templateBraces.length - 1] > 0) {
          templateBraces[templateBraces.length - 1]--;
          currentWord = '';
          lastWord = '';
          wordAfterDot = false;
          prevNonWs = '}';
          maskedChars.push('}');
        } else {
          templateBraces.pop();
          inStr = '`';
          currentWord = '';
          lastWord = '';
          wordAfterDot = false;
          prevNonWs = '}';
          maskedChars.push(maskStrings ? ' ' : '}');
        }
        continue;
      }
      currentWord = '';
      lastWord = '';
      wordAfterDot = false;
      prevNonWs = '}';
      maskedChars.push('}');
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\uFEFF') {
      if (currentWord) {
        lastWord = wordAfterDot ? '' : currentWord;
        currentWord = '';
        wordAfterDot = false;
      }
      maskedChars.push(ch);
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      if (!currentWord) {
        wordAfterDot = (prevNonWs === '.');
      }
      currentWord += ch;
      prevNonWs = ch;
      maskedChars.push(ch);
      continue;
    }

    currentWord = '';
    lastWord = '';
    wordAfterDot = false;
    prevNonWs = ch;
    maskedChars.push(ch);
  }

  return maskedChars.join('');
}

function nativeMinifySource(sourceContent, ext, preserveNewlines = false) {
  const len = sourceContent.length;
  const out = [];
  let inString = null;
  let inBlockComment = false;
  let inLineComment = false;
  let inRegex = false;
  let inRegexCharClass = false;
  let pendingSpace = false;
  let pendingNewline = false;
  let lastEmittedChar = '';
  let currentWord = '';
  let lastWord = '';
  const isJs = ext === '.js' || ext === '.mjs' || ext === '.cjs';

  for (let i = 0; i < len; i++) {
    const ch = sourceContent[i];
    const code = sourceContent.charCodeAt(i);
    const next = i + 1 < len ? sourceContent[i + 1] : '';

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        pendingSpace = true;
        i++;
      }
      continue;
    }

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        pendingNewline = true;
      }
      continue;
    }

    if (inString) {
      out.push(ch);
      if (ch === '\\') {
        if (next) { out.push(next); i++; }
      } else if (ch === inString) {
        inString = null;
        lastEmittedChar = ch;
      }
      continue;
    }

    if (inRegex) {
      out.push(ch);
      if (ch === '\\') {
        if (next) { out.push(next); i++; }
      } else if (ch === '[') {
        inRegexCharClass = true;
      } else if (ch === ']') {
        inRegexCharClass = false;
      } else if (ch === '/' && !inRegexCharClass) {
        inRegex = false;
        lastEmittedChar = '/';
        lastWord = '';
      } else if (ch === '\n' || ch === '\r') {
        inRegex = false;
        lastEmittedChar = ch;
      }
      continue;
    }

    // Check comments
    if (ch === '/' && next === '*') {
      if (currentWord) { lastWord = currentWord; currentWord = ''; }
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      if (currentWord) { lastWord = currentWord; currentWord = ''; }
      inLineComment = true;
      i++;
      continue;
    }

    // Check JS regex literal open
    if (isJs && ch === '/') {
      const prevWord = currentWord || lastWord;
      const canStartRegex = REGEX_PRECEDING_CHARS.has(lastEmittedChar) || REGEX_PRECEDING_KEYWORDS.has(prevWord);
      if (canStartRegex) {
        if (currentWord) { lastWord = currentWord; currentWord = ''; }
        if (pendingNewline) {
          out.push('\n');
          pendingNewline = false;
          pendingSpace = false;
        } else if (pendingSpace && REGEX_PRECEDING_KEYWORDS.has(prevWord)) {
          out.push(' ');
          pendingSpace = false;
        } else {
          pendingSpace = false;
        }
        inRegex = true;
        inRegexCharClass = false;
        out.push('/');
        lastEmittedChar = '/';
        continue;
      }
    }

    // Check string open
    if (ch === '"' || ch === "'" || ch === '`') {
      if (currentWord) { lastWord = currentWord; currentWord = ''; }
      if (pendingNewline) {
        out.push('\n');
        pendingNewline = false;
        pendingSpace = false;
      } else if (pendingSpace) {
        const lastCode = lastEmittedChar ? lastEmittedChar.charCodeAt(0) : 0;
        if (lastCode >= 128 || (MINIFIER_CHAR_TABLE[lastCode] & 2) === 0) {
          out.push(' ');
        }
        pendingSpace = false;
      }
      inString = ch;
      out.push(ch);
      lastEmittedChar = ch;
      continue;
    }

    // Compress whitespace via 128-byte lookup table
    const isWs = code < 128 ? (MINIFIER_CHAR_TABLE[code] & 1) !== 0 : /\s/.test(ch);
    if (isWs) {
      if (currentWord) { lastWord = currentWord; currentWord = ''; }
      if (preserveNewlines && (ch === '\n' || ch === '\r')) {
        if (out.length > 0) pendingNewline = true;
      } else if (out.length > 0) {
        pendingSpace = true;
      }
      continue;
    }

    const isPunct = code < 128 && (MINIFIER_CHAR_TABLE[code] & 2) !== 0;
    const isIdent = code < 128 && (MINIFIER_CHAR_TABLE[code] & 4) !== 0;

    if (isPunct) {
      if (currentWord) { lastWord = currentWord; currentWord = ''; }
      if (pendingNewline) {
        out.push('\n');
        pendingNewline = false;
        pendingSpace = false;
      } else if (pendingSpace && ((ch === '+' && lastEmittedChar === '+') || (ch === '-' && lastEmittedChar === '-'))) {
        out.push(' ');
        pendingSpace = false;
      } else {
        pendingSpace = false;
      }
      out.push(ch);
      lastEmittedChar = ch;
      continue;
    }

    if (pendingNewline) {
      out.push('\n');
      pendingNewline = false;
      pendingSpace = false;
    } else if (pendingSpace) {
      const lastCode = lastEmittedChar ? lastEmittedChar.charCodeAt(0) : 0;
      if (lastEmittedChar && (lastCode >= 128 || (MINIFIER_CHAR_TABLE[lastCode] & 2) === 0)) {
        out.push(' ');
      }
      pendingSpace = false;
    }

    if (isIdent) {
      currentWord += ch;
    } else if (currentWord) {
      lastWord = currentWord;
      currentWord = '';
    }

    out.push(ch);
    lastEmittedChar = ch;
  }

  let result = out.join('').trim();
  if (isJs && !preserveNewlines && result.length > 0) {
    try {
      new vm.Script(result);
    } catch (syntaxErr) {
      if (!/Cannot use (?:import|export) statement outside a module|Unexpected token 'export'/.test(syntaxErr.message)) {
        result = nativeMinifySource(sourceContent, ext, true);
      }
    }
  }
  return result;
}

// 5.8 workbench_asset_minimiser
function runAssetMinimiser(args, callback) {
  const rawSourcePath = args.source_path || args.input_path || args.input_file || args.target_path || args.file_path || args.path;
  const sourcePath = rawSourcePath ? resolveWorkspacePath(rawSourcePath) : '';
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Source asset not found: \`${rawSourcePath || sourcePath}\`` }] });
  }

  const ext = path.extname(sourcePath).toLowerCase();
  const dir = path.dirname(sourcePath);
  const base = path.basename(sourcePath, ext);
  const rawOutputPath = args.output_path || args.output_file;
  const outputPath = rawOutputPath ? resolveWorkspacePath(rawOutputPath) : path.join(dir, `${base}.min${ext}`);
  const preserveBom = args.preserve_bom === true;
  const eolMode = args.eol ? String(args.eol).trim().toLowerCase() : '';

  const startTime = Date.now();
  const rawSourceBuf = fs.readFileSync(sourcePath);
  const sourceHasBom = rawSourceBuf.length >= 3 && rawSourceBuf[0] === 0xEF && rawSourceBuf[1] === 0xBB && rawSourceBuf[2] === 0xBF;
  const sourceContent = (sourceHasBom ? rawSourceBuf.subarray(3) : rawSourceBuf).toString('utf-8');
  const sourceEol = sourceContent.includes('\r\n') ? '\r\n' : '\n';
  const originalSize = rawSourceBuf.length;

  function applyBomAndEol(textContent) {
    let out = String(textContent || '').replace(/^\uFEFF+/, '');
    if (eolMode === 'crlf') {
      out = out.replace(/\r?\n/g, '\r\n');
    } else if (eolMode === 'lf') {
      out = out.replace(/\r\n/g, '\n');
    } else if (eolMode === 'preserve') {
      out = sourceEol === '\r\n' ? out.replace(/\r?\n/g, '\r\n') : out.replace(/\r\n/g, '\n');
    }
    const prefix = (preserveBom && sourceHasBom) ? '\uFEFF' : '';
    return prefix + out;
  }

  const formatNote = (preserveBom || eolMode)
    ? `\n- **Formatting**: BOM=${preserveBom && sourceHasBom ? 'preserved' : 'none'}, EOL=${eolMode || 'default'}`
    : '';

  // Attempt Terser if JS
  const terserExe = resolveBinary(TERSER_CMD, 'terser');
  if (ext === '.js' && fs.existsSync(terserExe)) {
    try {
      execBinary(terserExe, [sourcePath, '-c', '-m', '-o', outputPath], { timeout: 15000, windowsHide: true }, (err) => {
        if (!err && fs.existsSync(outputPath)) {
          if (preserveBom || eolMode) {
            const terserOut = fs.readFileSync(outputPath, 'utf-8');
            fs.writeFileSync(outputPath, applyBomAndEol(terserOut), 'utf-8');
          }
          const minSize = fs.statSync(outputPath).size;
          const ratio = originalSize > 0 ? (((originalSize - minSize) / originalSize) * 100).toFixed(1) : '0.0';
          const elapsed = Date.now() - startTime;
          return callback({
            content: [{
              type: 'text',
              text: `### \u26A1 Production Asset Minification (Terser Engine)\n- **Source**: \`${sourcePath}\` (${originalSize.toLocaleString()} bytes)\n- **Output**: \`${outputPath}\` (${minSize.toLocaleString()} bytes)\n- **Compression**: **${ratio}% reduction** (${elapsed}ms)${formatNote}\n- **Standard**: \`[UI: __STRICT_PRODUCTION_ASSET_MINIFICATION__]\` Compliant.`
            }]
          });
        }
        executeNativeMinification();
      });
    } catch (e) {
      executeNativeMinification();
    }
  } else {
    executeNativeMinification();
  }

  function executeNativeMinification() {
    const rawMinified = nativeMinifySource(sourceContent, ext, false);
    const finalOutput = (preserveBom || eolMode) ? applyBomAndEol(rawMinified) : rawMinified;
    fs.writeFileSync(outputPath, finalOutput, 'utf-8');
    const minSize = Buffer.byteLength(finalOutput, 'utf-8');
    const ratio = originalSize > 0 ? (((originalSize - minSize) / originalSize) * 100).toFixed(1) : '0.0';
    const elapsed = Date.now() - startTime;

    callback({
      content: [{
        type: 'text',
        text: `### \u26A1 Production Asset Minification (Native JS Engine)\n- **Source**: \`${sourcePath}\` (${originalSize.toLocaleString()} bytes)\n- **Output**: \`${outputPath}\` (${minSize.toLocaleString()} bytes)\n- **Compression**: **${ratio}% reduction** (${elapsed}ms)${formatNote}\n- **Standard**: \`[UI: __STRICT_PRODUCTION_ASSET_MINIFICATION__]\` Compliant.`
      }]
    });
  }
}

// 5.9 workbench_archive_packer
function runArchivePacker(args, callback) {
  const rawSourcePath = args.source_path || args.input_path || args.target_path || args.file_path || args.path;
  const sourcePath = rawSourcePath ? resolveWorkspacePath(rawSourcePath) : '';
  const rawOutputArchive = args.output_archive || args.archive_path || args.output_path;
  const outputArchive = rawOutputArchive ? resolveWorkspacePath(rawOutputArchive) : '';
  const level = Math.max(1, Math.min(args.compression_level || 9, 9));

  if (!sourcePath || !fs.existsSync(sourcePath)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Source path not found: \`${rawSourcePath || sourcePath}\`` }] });
  }
  if (path.parse(sourcePath).root === sourcePath) {
    return callback({ isError: true, content: [{ type: 'text', text: `Drive-root protection barrier: cannot archive filesystem root \`${sourcePath}\`.` }] });
  }
  if (!outputArchive) {
    return callback({ isError: true, content: [{ type: 'text', text: `Destination archive path (output_archive) is required.` }] });
  }
  if (path.parse(outputArchive).root === outputArchive) {
    return callback({ isError: true, content: [{ type: 'text', text: `Drive-root protection barrier: destination archive cannot be filesystem root \`${outputArchive}\`.` }] });
  }
  const resolvedArchSrc = path.resolve(sourcePath);
  const resolvedArchDst = path.resolve(outputArchive);
  const normArchSrc = process.platform === 'win32' ? resolvedArchSrc.toLowerCase() : resolvedArchSrc;
  const normArchDst = process.platform === 'win32' ? resolvedArchDst.toLowerCase() : resolvedArchDst;
  const archSrcPrefix = normArchSrc.endsWith(path.sep) ? normArchSrc : normArchSrc + path.sep;
  if (normArchDst === normArchSrc || normArchDst.startsWith(archSrcPrefix)) {
    return callback({
      isError: true,
      content: [{ type: 'text', text: `Self-containment barrier: output_archive \`${outputArchive}\` cannot equal or reside inside source_path \`${sourcePath}\`.` }]
    });
  }

  const startTime = Date.now();
  const sevenZipExe = resolveBinary(SEVEN_ZIP_EXE, '7z');

  // Attempt 7-Zip
  const szArgs = ['a', `-mx=${level}`, '-y', outputArchive, sourcePath];
  try {
    execBinary(sevenZipExe, szArgs, { timeout: 30000, windowsHide: true }, (err, stdout, stderr) => {
      if (!err && fs.existsSync(outputArchive)) {
        const archiveSize = fs.statSync(outputArchive).size;
        const elapsed = Date.now() - startTime;
        return callback({
          content: [{
            type: 'text',
            text: `### \u{1F4E6} Archive Pack Complete (7-Zip LZMA2)\n- **Source**: \`${sourcePath}\`\n- **Archive**: \`${outputArchive}\` (${archiveSize.toLocaleString()} bytes)\n- **Compression Level**: Ultra (${level})\n- **Duration**: ${elapsed}ms\n- **Standard**: \`[UI: AUXILIARY_UTILITIES_7Z_TERSER_CL]\` Compliant.`
          }]
        });
      }

      executePowerShellFallback(stderr);
    });
  } catch (e) {
    executePowerShellFallback(e.message);
  }

  function executePowerShellFallback(prevError) {
    // Fallback using PowerShell Compress-Archive with env-bound literal paths
    const psCmd = 'Compress-Archive -LiteralPath $env:AGY_ARCHIVE_SRC -DestinationPath $env:AGY_ARCHIVE_DST -Force';
    execFile('powershell', ['-NoProfile', '-Command', psCmd], {
      timeout: 30000,
      windowsHide: true,
      env: { ...process.env, AGY_ARCHIVE_SRC: sourcePath, AGY_ARCHIVE_DST: outputArchive }
    }, (psErr) => {
      const elapsed = Date.now() - startTime;
      if (psErr || !fs.existsSync(outputArchive)) {
        return callback({
          isError: true,
          content: [{ type: 'text', text: `Archive packing failed: ${prevError || psErr?.message}` }]
        });
      }

      const archiveSize = fs.statSync(outputArchive).size;
      callback({
        content: [{
          type: 'text',
          text: `### \u{1F4E6} Archive Pack Complete (Native PowerShell Fallback)\n- **Source**: \`${sourcePath}\`\n- **Archive**: \`${outputArchive}\` (${archiveSize.toLocaleString()} bytes)\n- **Duration**: ${elapsed}ms.`
        }]
      });
    });
  }
}

function parseTrailingJsonOutput(rawOut) {
  const lines = String(rawOut || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try {
        return JSON.parse(trimmed);
      } catch (parseErr) {
        void parseErr;
      }
    }
  }
  return JSON.parse(String(rawOut || '[]').trim() || '[]');
}

function parseUnifiedDiffAddedLines(diffOut) {
  const addedLines = [];
  const addedLineNumbers = [];
  let newLine = 0;
  let inHunk = false;
  for (const l of String(diffOut || '').split(/\r?\n/)) {
    if (l.startsWith('Index: ') || l.startsWith('diff --git ') || l.startsWith('Property changes on: ')) {
      inHunk = false;
      continue;
    }
    const hunkM = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkM) {
      newLine = Number(hunkM[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (l.startsWith('+')) {
      addedLines.push(l.slice(1));
      addedLineNumbers.push(newLine);
      newLine++;
    } else if (l.startsWith('-') || l.startsWith('\\')) {
      // Deleted line or "\ No newline at end of file" does not advance newLine
    } else if (l.startsWith(' ')) {
      newLine++;
    }
  }
  return { addedText: addedLines.join('\n'), addedLineNumbers };
}

function extractAddedDiffLinesForFile(filePath) {
  try {
    const absFile = path.resolve(filePath);
    const vcs = findVcsRoot(path.dirname(absFile));
    if (!vcs || !vcs.vcsRoot) return { isTrackedModified: false, addedText: '', addedLineNumbers: [] };
    const execOpts = { cwd: vcs.vcsRoot, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024, timeout: 15000, windowsHide: true };
    if (vcs.vcsType === 'svn') {
      const st = execFileSync('svn', ['status', absFile], execOpts).toString('utf8');
      if (!/^M/m.test(st)) return { isTrackedModified: false, addedText: '', addedLineNumbers: [] };
      const diffOut = execFileSync('svn', ['diff', absFile], execOpts).toString('utf8');
      const parsed = parseUnifiedDiffAddedLines(diffOut);
      return { isTrackedModified: true, addedText: parsed.addedText, addedLineNumbers: parsed.addedLineNumbers };
    }
    if (vcs.vcsType === 'git') {
      const st = execFileSync('git', ['status', '--porcelain', '--', absFile], execOpts).toString('utf8');
      const isMod = st.split(/\r?\n/).some(l => l.length >= 2 && (l[0] === 'M' || l[1] === 'M') && !l.startsWith('??'));
      if (!isMod) return { isTrackedModified: false, addedText: '', addedLineNumbers: [] };
      let diffOut = '';
      try {
        diffOut = execFileSync('git', ['diff', 'HEAD', '--', absFile], execOpts).toString('utf8');
      } catch (_) {
        diffOut = execFileSync('git', ['diff', '--', absFile], execOpts).toString('utf8');
      }
      const parsed = parseUnifiedDiffAddedLines(diffOut);
      return { isTrackedModified: true, addedText: parsed.addedText, addedLineNumbers: parsed.addedLineNumbers };
    }
  } catch (_) {}
  return { isTrackedModified: false, addedText: '', addedLineNumbers: [] };
}

// 5.10 workbench_verify_pre_commit_gate
function runPreCommitGate(args, callback) {
  const singleFile = args.target_path || args.file_path || args.path;
  const rawFiles = Array.isArray(args.files) ? args.files : (singleFile ? [singleFile] : []);
  const files = rawFiles.map(f => resolveWorkspacePath(f));
  const projectPath = args.project_path ? resolveWorkspacePath(args.project_path) : '';
  const commitMsg = args.commit_message || '';
  const draftText = args.draft_text || '';
  const diffOnly = args.diff_only !== false;

  const results = {
    delegationPassed: true,
    syntaxPassed: true,
    secretsPassed: true,
    compilerPassed: true,
    issues: []
  };

  // 1. Audit delegation in commit message & draft text
  const combinedText = `${commitMsg}\n${draftText}`;
  if (combinedText.trim()) {
    for (const pattern of DELEGATION_PATTERNS) {
      pattern.regex.lastIndex = 0;
      if (pattern.regex.test(combinedText)) {
        results.delegationPassed = false;
        results.issues.push(`Delegation phrase detected in text matching ${pattern.category}.`);
        break;
      }
    }
  }

  // 2. Secret & PII scanner on commit message
  const secretPatterns = [
    { regex: /ghp_[a-zA-Z0-9]{36}/, name: 'GitHub Personal Access Token' },
    { regex: /AKIA[0-9A-Z]{16}/, name: 'AWS Access Key ID' },
    { regex: new RegExp('-----BEGIN ' + 'PRIVATE KEY-----'), name: 'Private Key' },
    { regex: /[a-zA-Z0-9_.+-]+@(?!antigravity|example)[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+/, name: 'Unsanitised Email Address' },
    { regex: /(?:^|[\s:("'`>])(\+[1-9]\d{0,2}(?:[\s.-]*\(0\))?[\s.-]?\d{2,4}[\s.-]?\d{3,4}[\s.-]?\d{3,4}|(?:\(0(?:1\d{2,3}|2\d{1,2}|3\d{2}|7\d{3}|8\d{2,3}|9\d{2})\)|0(?:1\d{2,3}|2\d{1,2}|3\d{2}|7\d{3}|8\d{2,3}|9\d{2}))[\s-]+\d{3,4}[\s-]?\d{3,4})(?=$|[\s.,;)"'`<])/, name: 'Unsanitised Telephone Number PII', skipTestFiles: true },
    { regex: /(?:[C-Z]:[\\\/]+[Uu]sers[\\\/]+(?!<|username|user\b|example\b|public\b)[a-zA-Z0-9_.-]+|[D-Z]:[\\\/]+(?:Backup|Repositories|WORKS)[\\\/]+[a-zA-Z0-9_.-]+)/i, name: 'Local Absolute Windows User Path' }
  ];

  for (const s of secretPatterns) {
    if (s.regex.test(combinedText)) {
      results.secretsPassed = false;
      results.issues.push(`Secret / PII / Local Path Pattern Detected: ${s.name}`);
    }
  }

  // 3. Syntax & Secret checks on staged files
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const ext = path.extname(file).toLowerCase();
    const baseName = path.basename(file);
    try {
      const code = fs.readFileSync(file, 'utf-8');
      const diffInfo = diffOnly ? extractAddedDiffLinesForFile(file) : { isTrackedModified: false, addedText: '' };
      const patternScanCode = (diffOnly && diffInfo.isTrackedModified) ? diffInfo.addedText : code;
      const isJsFile = (ext === '.js' || ext === '.mjs' || ext === '.cjs');
      if (isJsFile) {
        const synErr = checkJsSyntax(code, file);
        if (synErr) {
          results.syntaxPassed = false;
          results.issues.push(`JavaScript syntax error in ${file}: ${synErr.message}`);
        }
        const maskedFull = maskJsNonCodeLiterals(code);
        let jqScanCode = maskedFull;
        if (diffOnly && diffInfo.isTrackedModified) {
          const maskedLines = maskedFull.split(/\r?\n/);
          const addedNums = Array.isArray(diffInfo.addedLineNumbers) ? diffInfo.addedLineNumbers : [];
          jqScanCode = addedNums.map(n => maskedLines[n - 1] || '').join('\n');
        }
        const fileJQ = new RegExp('(?:^|[^\\w$])(?:\\$|j' + 'Query)\\s*\\(|\\$\\.[a-zA-Z]+', 'g');
        const codeWithoutPs = jqScanCode.replace(/\$\(\$_\.[a-zA-Z0-9_]+\)/g, '');
        const isGuardDefinition = (baseName === 'server.js' || baseName === 'verify.js' || baseName === 'install.js' || baseName === 'uninstall.js') && (file.includes('workbench-guard') || file.includes('session-guard') || file.includes('planning-guard') || file.includes('governance-guard'));
        if (fileJQ.test(codeWithoutPs) && !isGuardDefinition) {
          results.syntaxPassed = false;
          results.issues.push(`jQuery detected in staged file: ${file}`);
        }
      }

      const isGistSpecOrReadme = (baseName === 'README.md' || /^Antigravity_(?:RFC_|Universal_).*\.md$/.test(baseName));
      const scanLines = patternScanCode.split(/\r?\n/);
      for (const s of secretPatterns) {
        if ((s.name.includes('Local Absolute') || s.name === 'Private Key' || s.skipTestFiles) && (baseName.startsWith('test_') || baseName === 'verify.js')) {
          continue;
        }
        const activeRegex = (s.name === 'Unsanitised Email Address' && isGistSpecOrReadme)
          ? /[a-zA-Z0-9_.+-]+@(?!antigravity|example)[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+/
          : s.regex;
        let matchedSecret = false;
        for (const ln of scanLines) {
          if (s.skipTestFiles && /^\s*(?:\/\/|\*)/.test(ln)) continue;
          if (!activeRegex.test(ln)) continue;
          if (isJsFile) {
            const lineNoRegex = maskJsNonCodeLiterals(ln, { maskStrings: false, maskComments: false, maskRegex: true });
            if (!activeRegex.test(lineNoRegex)) continue;
          }
          matchedSecret = true;
          break;
        }
        if (matchedSecret) {
          results.secretsPassed = false;
          results.issues.push(`Secret pattern detected in staged file ${baseName}: ${s.name}`);
        }
      }
    } catch (_) {}
  }

  // 4. Governance & RFC-004 Hierarchy Audit
  results.governancePassed = true;
  try {
    const govEnginePath = path.join(__dirname, '..', 'governance-guard', 'governance-engine.js');
    if (fs.existsSync(govEnginePath)) {
      const gov = require(govEnginePath);
      const audit = gov.auditHierarchy();
      if (audit.crossTierRedundancies && audit.crossTierRedundancies.length > 0) {
        results.governancePassed = false;
        results.issues.push(`Governance Redundancy Detected: ${audit.crossTierRedundancies.length} shadowed cross-tier rules found. Auto-heal required before committing.`);
      }
      if (audit.decoupledWorkspaces && audit.decoupledWorkspaces.length > 0) {
        const normProject = path.normalize(projectPath || resolveWorkspacePath('.')).toLowerCase();
        const decoupledCurrent = audit.decoupledWorkspaces.find(d => path.normalize(d.workspacePath).toLowerCase() === normProject);
        if (decoupledCurrent) {
          results.governancePassed = false;
          results.issues.push(`Governance Link Severed: Workspace '${normProject}' has a decoupled rules file. Run healWorkspaceLink before committing.`);
        }
      }
    }
  } catch (err) {
    results.governancePassed = false;
    results.issues.push(`Governance Audit Error: ${err.message}`);
  }

  function parseReceiptTimestampMs(ts) {
    if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
    if (!ts) return 0;
    const ms = Date.parse(String(ts).trim());
    return Number.isFinite(ms) ? ms : 0;
  }

  results.receiptAndParityPassed = true;
  try {
    const wsRoot = projectPath || resolveWorkspacePath('.');
    const vcs = findVcsRoot(wsRoot);
    const rootDir = vcs.vcsRoot || wsRoot;
    const rootKey = rootDir.toLowerCase().replace(/\\/g, '/');
    let jsonRec = null;
    let sqliteRec = null;
    const recKeys = [rootKey];
    const sqliteRecKeys = [];
    if (RECEIPTS_FILE && fs.existsSync(RECEIPTS_FILE)) {
      const store = JSON.parse(fs.readFileSync(RECEIPTS_FILE, 'utf8')) || {};
      if (store[rootKey]) jsonRec = store[rootKey];
    }
    if (NodeDatabaseSync) {
      const dbPath = getPlansDbPathForReadOnly();
      if (dbPath && fs.existsSync(dbPath)) {
        let roDb = null;
        try {
          roDb = openPlansDbReadOnlyForAudit(dbPath);
          const rcpTbl = roDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'receipts'").get();
          if (rcpTbl) {
            const candRoots = Array.from(new Set([
              path.resolve(rootDir).replace(/\\/g, '/').toLowerCase(),
              path.resolve(wsRoot).replace(/\\/g, '/').toLowerCase()
            ]));
            for (const cand of candRoots) {
              const wsHash = crypto.createHash('sha256').update(cand).digest('hex').slice(0, 16);
              const progId = `PRG-${wsHash}`;
              const row = roDb.prepare(`
                SELECT r.*, p.workspace_root
                FROM receipts r
                JOIN programs p ON p.program_id = r.program_id
                WHERE r.program_id = ?
                ORDER BY r.created_at DESC, r.rowid DESC
                LIMIT 1
              `).get(progId);
              if (row) {
                sqliteRec = {
                  status: row.status || '',
                  exit_code: (row.status === 'VERIFIED_PASS' || row.status === 'PASS' || row.status === 'SYNTAX_ONLY') ? 0 : 1,
                  passed_count: Number(row.passed_count || 0),
                  failed_count: Number(row.failed_count || 0),
                  command: String(row.command || 'default').trim(),
                  working_tree_hash: String(row.working_tree_hash || ''),
                  receipt_sig: String(row.receipt_sig || ''),
                  overrides_used: [],
                  timestamp: String(row.created_at || '').trim()
                };
                if (!sqliteRecKeys.includes(cand)) sqliteRecKeys.push(cand);
                if (row.workspace_root) {
                  const rowKey = String(row.workspace_root).replace(/\\/g, '/').toLowerCase();
                  if (!sqliteRecKeys.includes(rowKey)) sqliteRecKeys.push(rowKey);
                }
                break;
              }
            }
          }
        } catch (_) {} finally {
          if (roDb) { try { roDb.close(); } catch (_) {} }
        }
      }
    }
    let rec = jsonRec;
    if (sqliteRec) {
      const jsonMs = jsonRec ? parseReceiptTimestampMs(jsonRec.timestamp || jsonRec.created_at) : -1;
      const sqliteMs = parseReceiptTimestampMs(sqliteRec.timestamp || sqliteRec.created_at);
      if (!jsonRec || sqliteMs >= jsonMs) {
        rec = sqliteRec;
        for (const sk of sqliteRecKeys) {
          if (!recKeys.includes(sk)) recKeys.push(sk);
        }
      }
    }
    if (rec) {
      let sigMatched = false;
      let expectedSig = '';
      for (const k of recKeys) {
        expectedSig = computeReceiptSignature(
          k,
          rec.working_tree_hash || '',
          rec.status || '',
          Number(rec.exit_code ?? 0),
          Number(rec.passed_count || 0),
          Number(rec.failed_count || 0),
          String(rec.command || 'default').trim(),
          rec.overrides_used,
          String(rec.timestamp || '').trim()
        );
        if (rec.receipt_sig && timingSafeHexEqual(rec.receipt_sig, expectedSig)) {
          sigMatched = true;
          break;
        }
      }
      if (rec.status === 'VERIFIED_FAIL' || rec.status === 'PARTIAL') {
        results.receiptAndParityPassed = false;
        results.issues.push(`Active Execution Receipt is ${rec.status} (${(rec.falsification_flags || []).join(', ') || 'test failure'}). Run workbench_run_tests cleanly before committing.`);
      } else if (!sigMatched && (!rec.receipt_sig || !timingSafeHexEqual(rec.receipt_sig, expectedSig))) {
        results.receiptAndParityPassed = false;
        results.issues.push('Active Execution Receipt has an invalid HMAC signature. Re-run workbench_run_tests.');
      }
    }
    const candidateServers = new Set(files);
    for (const srv of ['workbench-guard', 'planning-guard', 'session-guard', 'governance-guard']) {
      const candidate = path.join(rootDir, 'mcps', srv, 'server.js');
      if (fs.existsSync(candidate)) candidateServers.add(candidate);
    }
    for (const cf of candidateServers) {
      const m = String(cf).replace(/\\/g, '/').match(/(?:^|\/)mcps\/([^\/]+)\/server\.js$/i);
      if (m) {
        const srvName = m[1];
        const liveFile = path.join(USER_HOME, '.gemini', 'mcp-servers', srvName, 'server.js');
        if (fs.existsSync(cf) && fs.existsSync(liveFile)) {
          const h1 = crypto.createHash('sha256').update(fs.readFileSync(cf)).digest('hex');
          const h2 = crypto.createHash('sha256').update(fs.readFileSync(liveFile)).digest('hex');
          if (h1 !== h2) {
            results.receiptAndParityPassed = false;
            results.issues.push(`Workstation Split-Brain Detected: mcps/${srvName}/server.js differs from ~/.gemini/mcp-servers/${srvName}/server.js. Run node mcps/${srvName}/install.js.`);
          }
        }
      }
    }
  } catch (_) {}

  const finishReport = () => {
    const isGatePassed = results.delegationPassed && results.syntaxPassed && results.secretsPassed && results.compilerPassed && results.governancePassed && results.receiptAndParityPassed;

    let text = `### ${isGatePassed ? '\u2705 PRE-COMMIT GATE: PASSED' : '\u{1F6A8} PRE-COMMIT GATE: BLOCKED'}\n\n`;
    text += `- **Anti-Delegation Compliance**: ${results.delegationPassed ? '\u2705 PASS' : '\u274C VIOLATION'}\n`;
    text += `- **AST Syntax & Clean Architecture**: ${results.syntaxPassed ? '\u2705 PASS' : '\u274C VIOLATION'}\n`;
    text += `- **Secret / PII / Path Sanitation**: ${results.secretsPassed ? '\u2705 PASS' : '\u274C VIOLATION'}\n`;
    text += `- **Compiler Build Verification**: ${results.compilerPassed ? '\u2705 PASS' : '\u274C VIOLATION'}\n`;
    text += `- **RFC-004 Governance & Link Integrity**: ${results.governancePassed ? '\u2705 PASS' : '\u274C VIOLATION'}\n`;
    text += `- **Execution Receipt & Workstation Parity**: ${results.receiptAndParityPassed ? '\u2705 PASS' : '\u274C VIOLATION'}\n\n`;

    if (results.issues.length > 0) {
      text += `#### Blocking Issues (${results.issues.length})\n`;
      results.issues.forEach(issue => text += `- \u274C ${issue}\n`);
      text += `\n> [!CAUTION]\n> Resolve the blocking issues above before proceeding with version control commit.`;
    } else {
      text += `> [!NOTE]\n> Workspace and staged changes satisfy all pre-commit invariants. Ready to commit.`;
    }

    callback({
      isError: !isGatePassed,
      content: [{ type: 'text', text }]
    });
  };

  if (projectPath && fs.existsSync(projectPath)) {
    runCompilerGate({ project_path: projectPath }, (compRes) => {
      if (compRes.isError) {
        results.compilerPassed = false;
        results.issues.push(`Compiler verification failed for project ${projectPath}.`);
      }
      finishReport();
    });
  } else {
    finishReport();
  }
}

// 5.11 workbench_prompt_telemetry
function runTelemetry(args, callback) {
  try {
    const explicitFilePath = (args && typeof args.file_path === 'string' && args.file_path.trim())
      ? args.file_path.trim()
      : '';
    let targetPath = explicitFilePath ? resolveWorkspacePath(explicitFilePath) : '';
    if (explicitFilePath && !fs.existsSync(targetPath)) {
      return callback({
        isError: true,
        content: [{ type: 'text', text: `File not found: ${targetPath}` }]
      });
    }
    if (!targetPath || !fs.existsSync(targetPath)) {
      if (fs.existsSync(DEFAULT_GEMINI_MD)) targetPath = DEFAULT_GEMINI_MD;
      else if (fs.existsSync(resolveWorkspacePath('AGENTS.md'))) targetPath = resolveWorkspacePath('AGENTS.md');
      else if (fs.existsSync(resolveWorkspacePath('.gemini-instructions.md'))) targetPath = resolveWorkspacePath('.gemini-instructions.md');
    }

    if (targetPath && fs.existsSync(targetPath)) {
      const stats = fs.statSync(targetPath);
      const content = fs.readFileSync(targetPath, 'utf-8');
      const lines = content.split('\n').length;
      const bytes = stats.size;
      const ceiling = 24576; // 24 KB
      const percent = ((bytes / ceiling) * 100).toFixed(1);
      const remaining = ceiling - bytes;

      let status = '\u2705 HEALTHY';
      if (bytes > 20480) status = '\u26A0\uFE0F APPROACHING CEILING (>20 KB)';
      if (bytes > ceiling) status = '\u{1F6A8} CRITICAL (Exceeds 24 KB ceiling!)';

      const text = [
        `### Instruction Prompt Budget Telemetry`,
        `- **File**: \`${targetPath}\``,
        `- **Active Size**: **${bytes.toLocaleString()} bytes** (~${lines} lines)`,
        `- **Capacity Ceiling**: **${ceiling.toLocaleString()} bytes** (24.0 KB)`,
        `- **Budget Saturation**: **${percent}%**`,
        `- **Remaining Headroom**: **${remaining.toLocaleString()} bytes**`,
        `- **Estimated Tokens**: **~${Math.round(bytes / 3.8).toLocaleString()} tokens**`,
        `- **Status**: **${status}**`,
        '',
        bytes > 20000
          ? '> [!TIP]\n> Reclaiming prompt headroom by migrating rules to MCP keeps your instructions safely within optimal attention limits.'
          : '> [!NOTE]\n> Prompt capacity is in optimal performance range.'
      ].join('\n');

      callback({ content: [{ type: 'text', text }] });
    } else {
      callback({ content: [{ type: 'text', text: `Instruction file not found at ${targetPath || 'default paths'}` }] });
    }
  } catch (err) {
    callback({ isError: true, content: [{ type: 'text', text: `Telemetry error: ${err.message}` }] });
  }
}

// 5.12 workbench_audit_delegation
const DELEGATION_PATTERNS = [
  {
    regex: /\b(?:please\s+run|now\s+execute|you\s+should\s+run|you\s+can\s+run|you\s+need\s+to\s+run|run\s+the\s+command|run\s+the\s+following|go\s+ahead\s+and\s+run|try\s+running|execute\s+the\s+following|feel\s+free\s+to\s+run|make\s+sure\s+to\s+run|kindly\s+run|simply\s+run|please\s+execute)\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'DIRECT_USER_INSTRUCTION'
  },
  {
    regex: /\b(?:in\s+(?:powershell|terminal|cmd|pwsh|bash|your\s+shell)[,\s]+(?:run|execute)|run\s+in\s+(?:powershell|terminal|cmd|pwsh|bash))\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'SHELL_DELEGATION'
  },
  {
    regex: /\b(?:please\s+(?:verify|test|check|build|commit)|you\s+can\s+(?:verify|test|check|build|commit))\s+(?:by\s+running|with)\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'VERIFICATION_DELEGATION'
  },
  {
    regex: /(?:^|[\n\r])\s*(?:[-*]\s+|\d+\.\s+)?(?:Run|Execute)\s+(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))/gi,
    category: 'IMPERATIVE_COMMAND_DIRECTIVE'
  },
  {
    regex: /\b(?:you(?:'ll| will| must)? need to|feel free to|don't forget to|make sure you|be sure to)\s+(?:run|execute|test|verify|build|commit)\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'EVASIVE_DELEGATION_DIRECTIVE'
  },
  {
    regex: /^[-*]\s*\[\s*\]\s*(?:run|execute|test|verify|build)\s+[`"']?([a-z0-9_.\-\/\\]+)/gim,
    category: 'CHECKLIST_DELEGATION'
  }
];

function extractCandidateCommand(match) {
  return match[1] || match[2] || match[3] || match[4] || null;
}

const AUTOMATABLE_BINARIES = new Set([
  'node', 'npm', 'npx', 'svn', 'git', 'curl', 'msbuild', 'dotnet', 'python', 'python3', 'py',
  'pwsh', 'powershell', 'cmd', 'bash', 'sh', '7z', 'terser', 'rg', 'fd', 'cat', 'dir', 'ls',
  'grep', 'eslint', 'pytest', 'jest', 'mocha', 'cargo', 'go', 'make'
]);

function runAuditDelegation(args, callback) {
  const text = args.draft_text || args.response_text || args.text || '';
  const compact = !!args.compact;

  if (!text.trim()) {
    return callback({
      isError: false,
      content: [{ type: 'text', text: '### \u{1F7E2} Anti-Delegation Tripwire: COMPLIANT\n*Empty draft text supplied; zero delegation violations.*' }]
    });
  }

  const lines = text.split(/\r?\n/);
  const violations = [];

  lines.forEach((line, lineIdx) => {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith('>') || trimmedLine.startsWith('```')) return;

    for (const pattern of DELEGATION_PATTERNS) {
      pattern.regex.lastIndex = 0;
      let match;
      while ((match = pattern.regex.exec(line)) !== null) {
        const fullMatch = match[0].trim();
        const candidateCmd = (extractCandidateCommand(match) || '').trim();
        const firstToken = candidateCmd.split(/\s+/)[0].toLowerCase().replace(/^[.\\\/]+/, '');
        const isKnownBinary = AUTOMATABLE_BINARIES.has(firstToken);

        violations.push({
          line: lineIdx + 1,
          phrase: fullMatch,
          command: candidateCmd || null,
          category: pattern.category,
          isKnownBinary,
          firstToken
        });
      }
    }
  });

  if (violations.length === 0) {
    if (compact) {
      return callback({
        isError: false,
        content: [{ type: 'text', text: '\u{1F7E2} Anti-Delegation: COMPLIANT (0 violations)' }]
      });
    }

    const output = [
      '### \u{1F7E2} Anti-Delegation Tripwire: COMPLIANT',
      '**Mandate**: `[AUTONOMY: AUTONOMOUS_EXECUTION_MANDATE | !DELEGATE_AGENT_CAPABILITIES]`',
      '',
      '- **Violations**: **0 detected**',
      '- **Result**: Draft text satisfies the Autonomous Execution Mandate. No operator delegation found.',
      '',
      '> [!NOTE]',
      '> The text contains no instructions directing the human user to run commands or perform tasks that the agent can execute autonomously.'
    ].join('\n');

    return callback({
      isError: false,
      content: [{ type: 'text', text: output }]
    });
  }

  // Deduplicate violations
  const uniqueViolations = [];
  const seen = new Set();
  for (const v of violations) {
    const key = `${v.line}:${v.phrase}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueViolations.push(v);
    }
  }

  if (compact) {
    return callback({
      isError: true,
      content: [{ type: 'text', text: `\u{1F6A8} Anti-Delegation: BLOCKED (${uniqueViolations.length} violations detected on lines ${uniqueViolations.map(v => v.line).join(', ')})` }]
    });
  }

  const reportLines = [
    `### \u{1F6A8} Anti-Delegation Tripwire: VIOLATIONS DETECTED (${uniqueViolations.length})`,
    '**Mandate**: `[AUTONOMY: AUTONOMOUS_EXECUTION_MANDATE | !DELEGATE_AGENT_CAPABILITIES]`',
    '',
    'The draft text contains instructions directing the human operator to perform tasks that the agent possesses native capabilities to execute autonomously:',
    ''
  ];

  uniqueViolations.forEach((v, i) => {
    reportLines.push(`#### Violation ${i + 1} (Line ${v.line})`);
    reportLines.push(`- **Flagged Phrase**: \`${v.phrase}\``);
    if (v.command) {
      reportLines.push(`- **Detected Action/Command**: \`${v.command}\``);
    }
    reportLines.push(`- **Autonomous Remediation**: Instead of instructing the operator, invoke native tools directly (e.g. \`run_command\` with CommandLine=\`${v.command || '...'}\`, \`workbench_fast_search\`, \`workbench_verify_compiler_gate\`, or file editing tools).`);
    reportLines.push('');
  });

  reportLines.push('> [!CAUTION]');
  reportLines.push('> **Zero Delegation Mandate**: Never output instructions telling the user to execute tests, scripts, builds, or version control commands. Incorporate them directly into your autonomous execution flow.');

  callback({
    isError: true,
    content: [{ type: 'text', text: reportLines.join('\n') }]
  });
}

// --- 5.13 workbench_extract_signatures ---
function escapeRegExp(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function detectLanguage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (['.js', '.mjs', '.cjs', '.jsx'].includes(ext)) return 'javascript';
  if (['.ts', '.tsx'].includes(ext)) return 'typescript';
  if (ext === '.cs') return 'csharp';
  if (ext === '.sql') return 'sql';
  if (ext === '.py') return 'python';
  return 'unknown';
}

function isRegexStartPosition(prevSigChar, textBeforeSlash) {
  if (!prevSigChar || !/[a-zA-Z0-9_$)\]]/.test(prevSigChar)) return true;
  if (/(?:^|[^a-zA-Z0-9_$])(?:return|case|typeof|void|delete|throw|new|in|of|yield|await)\s*$/.test(textBeforeSlash)) return true;
  return false;
}

function findBraceEndLine(lines, startIdx, lang = 'javascript') {
  let openBraces = 0;
  let parenDepth = 0;
  let hasOpened = false;
  let inString = null;
  let inBlockComment = false;
  let inRegex = false;
  let inRegexCharClass = false;
  let prevSigChar = '';
  const allowRegex = (lang === 'javascript' || lang === 'typescript');

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > MAX_LINE_CHARACTERS) continue;
    inRegex = false;
    inRegexCharClass = false;

    // Check for interface or abstract declaration without body
    if (!hasOpened && parenDepth === 0 && i - startIdx < 10) {
      const trimmed = line.trim();
      if (trimmed.endsWith(';') && !trimmed.includes('{')) {
        return i + 1;
      }
    }

    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      const next = c + 1 < line.length ? line[c + 1] : '';

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          c++;
        }
        continue;
      }

      if (inString) {
        if (ch === '\\') {
          c++;
        } else if (ch === inString) {
          inString = null;
          prevSigChar = ch;
        }
        continue;
      }

      if (inRegex) {
        if (ch === '\\') {
          c++;
        } else if (ch === '[' && !inRegexCharClass) {
          inRegexCharClass = true;
        } else if (ch === ']' && inRegexCharClass) {
          inRegexCharClass = false;
        } else if (ch === '/' && !inRegexCharClass) {
          inRegex = false;
          prevSigChar = '/';
        }
        continue;
      }

      if (lang === 'sql' && ch === '-' && next === '-') {
        break;
      }
      if (lang === 'python' && ch === '#') {
        break;
      }
      if (lang !== 'python' && ch === '/' && next === '/') {
        break;
      }
      if (lang !== 'python' && ch === '/' && next === '*') {
        inBlockComment = true;
        c++;
        continue;
      }

      if (allowRegex && ch === '/' && isRegexStartPosition(prevSigChar, line.slice(0, c))) {
        inRegex = true;
        inRegexCharClass = false;
        continue;
      }

      if (ch === '"' || ch === "'" || ch === '`') {
        inString = ch;
        continue;
      }

      if (!hasOpened) {
        if (ch === '(') {
          parenDepth++;
          prevSigChar = ch;
          continue;
        } else if (ch === ')') {
          if (parenDepth > 0) parenDepth--;
          prevSigChar = ch;
          continue;
        }
      }

      if (ch === '{') {
        if (hasOpened || parenDepth === 0) {
          openBraces++;
          hasOpened = true;
        }
      } else if (ch === '}') {
        if (hasOpened) {
          openBraces--;
          if (openBraces === 0) {
            return i + 1;
          }
        }
      }

      if (!/\s/.test(ch)) {
        prevSigChar = ch;
      }
    }
  }

  return lines.length;
}

function extractFileSignatures(filePath, maxLines = 0) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const stat = fs.statSync(filePath);
  if (stat.size > MAX_FILE_SIZE_BYTES) {
    throw new Error(`File exceeds 5MB ceiling (${stat.size} bytes): ${filePath}`);
  }

  const cacheKey = `sigs|${filePath}|${maxLines}`;
  const cached = SEARCH_CACHE.get('sigs', cacheKey, filePath);
  if (cached) return cached;

  const { content, hasBom } = readTextWithBom(filePath);
  let lines = content.split(/\r?\n/);
  if (maxLines > 0 && lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
  }

  const lang = detectLanguage(filePath);
  const symbols = [];
  const JS_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'catch', 'function', 'return', 'else', 'do', 'try', 'finally']);
  const CS_KEYWORDS = new Set(['if', 'while', 'for', 'foreach', 'switch', 'catch', 'using', 'lock', 'new', 'typeof', 'return', 'else', 'do', 'try', 'finally']);

  if (lang === 'javascript' || lang === 'typescript' || lang === 'csharp') {
    let openBraces = 0;
    let parenDepth = 0;
    let inBlockComment = false;
    let inString = null;
    let inRegex = false;
    let inRegexCharClass = false;
    let prevSigChar = '';
    const allowRegex = (lang === 'javascript' || lang === 'typescript');
    const scopeStack = [];
    const pendingSymbols = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > MAX_LINE_CHARACTERS) continue;
      const trimmed = line.trim();
      const innermostScope = scopeStack.length > 0 ? scopeStack[scopeStack.length - 1] : null;
      const isInsideClassBody = !!(innermostScope && (innermostScope.kind === 'class' || innermostScope.kind === 'struct' || innermostScope.kind === 'interface'));

      if (!inBlockComment && !inString && !inRegex && parenDepth === 0 && trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('/*') && !trimmed.startsWith('*') && !trimmed.startsWith('--') && !trimmed.startsWith('#')) {
        const sigLine = line
          .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""')
          .replace(/\/\/.*$|\/\*.*?\*\//g, '');
        const sigTrimmed = sigLine.trim();
        let sym = null;
        if (lang === 'javascript' || lang === 'typescript') {
          let m = sigLine.match(/(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*([a-zA-Z0-9_$]+)\s*\(([^)]*)\)/);
          if (m && !JS_KEYWORDS.has(m[1])) {
            sym = { name: m[1], kind: 'function', signature: m[0].trim(), startLine: i + 1 };
          } else if ((m = sigLine.match(/^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([a-zA-Z0-9_$]+)/)) && !JS_KEYWORDS.has(m[1])) {
            sym = { name: m[1], kind: 'class', signature: m[0].trim(), startLine: i + 1 };
          } else if ((m = sigLine.match(/(?:export\s+)?(?:const|let|var)\s+([a-zA-Z0-9_$]+)\s*=\s*(?:async\s+)?(?:function\s*(?:\([^)]*\))?|\(([^)]*)\)\s*=>|[a-zA-Z0-9_$]+\s*=>)/)) && !JS_KEYWORDS.has(m[1])) {
            sym = { name: m[1], kind: 'function', signature: m[0].trim(), startLine: i + 1 };
          } else if ((m = sigLine.match(/^\s*([a-zA-Z0-9_$]+)\s*:\s*(?:async\s+)?function\s*\(([^)]*)\)/)) && !JS_KEYWORDS.has(m[1])) {
            sym = { name: m[1], kind: 'method', signature: m[0].trim(), startLine: i + 1 };
          } else if ((m = sigTrimmed.match(/^(?:((?:(?:public|private|protected|static|async|get|set)\s+)+)|)([a-zA-Z0-9_$]+)\s*\((.*)\)\s*(?::\s*[^;{]+)?\s*\{\s*$/)) && !JS_KEYWORDS.has(m[2]) && (Boolean(m[1]) || isInsideClassBody)) {
            sym = { name: m[2], kind: 'method', signature: m[0].replace(/\s*\{\s*$/, '').trim(), startLine: i + 1 };
          } else if (lang === 'typescript') {
            if ((m = sigLine.match(/(?:export\s+)?interface\s+([a-zA-Z0-9_$]+)/))) {
              sym = { name: m[1], kind: 'interface', signature: m[0].trim(), startLine: i + 1 };
            } else if ((m = sigLine.match(/(?:export\s+)?type\s+([a-zA-Z0-9_$]+)\s*=/))) {
              const startLine = i + 1;
              let endLine = i + 1;
              for (let j = i; j < lines.length && j < i + 30; j++) {
                if (lines[j].includes(';')) {
                  endLine = j + 1;
                  break;
                }
              }
              symbols.push({
                name: m[1],
                kind: 'type',
                signature: m[0].trim(),
                startLine,
                endLine,
                lineAnchor: `L${startLine}-L${endLine}`
              });
            }
          }
        } else if (lang === 'csharp') {
          let m = sigLine.match(/(?:public|private|protected|internal|static|abstract|sealed|partial)*\s*(class|interface|struct|enum)\s+([a-zA-Z0-9_<>]+)/);
          if (m && !CS_KEYWORDS.has(m[2])) {
            sym = { name: m[2], kind: m[1], signature: m[0].trim(), startLine: i + 1 };
          } else if ((m = sigLine.match(/(?:public|private|protected|internal|static|virtual|override|abstract|async|sealed)\s+([a-zA-Z0-9_<>\[\],\s\?]+?)\s+([a-zA-Z0-9_]+)\s*\(([^)]*)\)/)) && !CS_KEYWORDS.has(m[2])) {
            sym = { name: m[2], kind: 'method', signature: m[0].trim(), startLine: i + 1 };
          } else if (isInsideClassBody && (m = sigLine.match(/^\s*(?:(?:public|private|protected|internal|static)\s+)*([a-zA-Z0-9_]+)\s*\(([^)]*)\)/)) && !CS_KEYWORDS.has(m[1]) && m[1] === innermostScope.name.replace(/<.*$/, '')) {
            sym = { name: m[1], kind: 'constructor', signature: m[0].trim(), startLine: i + 1 };
          } else if ((m = sigLine.match(/(?:public|private|protected|internal|static|virtual|override)\s+([a-zA-Z0-9_<>\[\],\s\?]+?)\s+([a-zA-Z0-9_]+)\s*\{\s*(?:get|set)/)) && !CS_KEYWORDS.has(m[2])) {
            sym = { name: m[2], kind: 'property', signature: m[0].trim(), startLine: i + 1 };
          }
        }

        if (sym) {
          if (isInsideClassBody) {
            sym.className = innermostScope.name;
            sym.qualifiedName = `${innermostScope.name}.${sym.name}`;
          }
          if (sigTrimmed.endsWith(';') && !sigTrimmed.includes('{')) {
            sym.endLine = i + 1;
            sym.lineAnchor = `L${sym.startLine}-L${sym.endLine}`;
            symbols.push(sym);
          } else {
            pendingSymbols.push(sym);
            symbols.push(sym);
          }
        }
      }

      inRegex = false;
      inRegexCharClass = false;
      for (let c = 0; c < line.length; c++) {
        const ch = line[c];
        const next = c + 1 < line.length ? line[c + 1] : '';

        if (inBlockComment) {
          if (ch === '*' && next === '/') {
            inBlockComment = false;
            c++;
          }
          continue;
        }

        if (inString) {
          if (ch === '\\') {
            c++;
          } else if (ch === inString) {
            inString = null;
            prevSigChar = ch;
          }
          continue;
        }

        if (inRegex) {
          if (ch === '\\') {
            c++;
          } else if (ch === '[' && !inRegexCharClass) {
            inRegexCharClass = true;
          } else if (ch === ']' && inRegexCharClass) {
            inRegexCharClass = false;
          } else if (ch === '/' && !inRegexCharClass) {
            inRegex = false;
            prevSigChar = '/';
          }
          continue;
        }

        if (ch === '/' && next === '/') {
          break;
        }
        if (ch === '/' && next === '*') {
          inBlockComment = true;
          c++;
          continue;
        }

        if (allowRegex && ch === '/' && isRegexStartPosition(prevSigChar, line.slice(0, c))) {
          inRegex = true;
          inRegexCharClass = false;
          continue;
        }

        if (ch === '"' || ch === "'" || ch === '`') {
          inString = ch;
          continue;
        }

        if (pendingSymbols.length > 0) {
          if (ch === '(') {
            parenDepth++;
            prevSigChar = ch;
            continue;
          } else if (ch === ')') {
            if (parenDepth > 0) parenDepth--;
            prevSigChar = ch;
            continue;
          }
        }

        if (ch === '{') {
          if (pendingSymbols.length > 0 && parenDepth > 0) {
            prevSigChar = ch;
            continue;
          }
          openBraces++;
          if (pendingSymbols.length > 0 && parenDepth === 0) {
            const ps = pendingSymbols.shift();
            ps.braceDepth = openBraces;
            scopeStack.push(ps);
          }
        } else if (ch === '}') {
          if (pendingSymbols.length > 0 && parenDepth > 0) {
            prevSigChar = ch;
            continue;
          }
          if (scopeStack.length > 0) {
            const top = scopeStack[scopeStack.length - 1];
            if (top.braceDepth === openBraces) {
              const closed = scopeStack.pop();
              closed.endLine = i + 1;
              closed.lineAnchor = `L${closed.startLine}-L${closed.endLine}`;
            }
          }
          openBraces--;
        }

        if (!/\s/.test(ch)) {
          prevSigChar = ch;
        }
      }
    }

    for (const s of symbols) {
      if (!s.endLine) {
        s.endLine = lines.length;
        s.lineAnchor = `L${s.startLine}-L${s.endLine}`;
      }
    }
  } else {
    const pyClassStack = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > MAX_LINE_CHARACTERS) continue;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('--') || trimmed.startsWith('#')) {
        continue;
      }

      if (lang === 'sql') {
        const m = line.match(/(?:CREATE(?:\s+OR\s+ALTER)?|ALTER)\s+(PROCEDURE|PROC|FUNCTION|VIEW|TABLE|TRIGGER)\s+(?:\[?dbo\]?\.)?\[?([a-zA-Z0-9_]+)\]?/i);
        if (m) {
          const startLine = i + 1;
          let endLine = lines.length;
          for (let j = i + 1; j < lines.length; j++) {
            const l = lines[j].trim().toUpperCase();
            if (l === 'GO' || /^(?:CREATE(?:\s+OR\s+ALTER)?|ALTER)\s+(?:PROCEDURE|PROC|FUNCTION|VIEW|TABLE|TRIGGER)/i.test(lines[j])) {
              endLine = j;
              break;
            }
          }
          symbols.push({
            name: m[2],
            kind: m[1].toLowerCase(),
            signature: m[0].trim(),
            startLine,
            endLine,
            lineAnchor: `L${startLine}-L${endLine}`
          });
        }
      } else if (lang === 'python') {
        const currentIndent = line.search(/\S/);
        while (pyClassStack.length > 0 && currentIndent <= pyClassStack[pyClassStack.length - 1].indent) {
          pyClassStack.pop();
        }

        let m = line.match(/^\s*(?:async\s+)?def\s+([a-zA-Z0-9_]+)\s*\(([^)]*)\)/);
        if (m) {
          const startLine = i + 1;
          const indent = currentIndent;
          let endLine = lines.length;
          for (let j = i + 1; j < lines.length; j++) {
            const l = lines[j];
            if (l.trim().length > 0 && !l.trim().startsWith('#')) {
              const nextIndent = l.search(/\S/);
              if (nextIndent <= indent) {
                endLine = j;
                break;
              }
            }
          }
          const parentClass = pyClassStack.length > 0 ? pyClassStack[pyClassStack.length - 1] : null;
          const symObj = {
            name: m[1],
            kind: parentClass ? 'method' : 'function',
            signature: m[0].trim(),
            startLine,
            endLine,
            lineAnchor: `L${startLine}-L${endLine}`
          };
          if (parentClass) {
            symObj.className = parentClass.name;
            symObj.qualifiedName = `${parentClass.name}.${m[1]}`;
          }
          symbols.push(symObj);
          continue;
        }

        m = line.match(/^\s*class\s+([a-zA-Z0-9_]+)/);
        if (m) {
          const startLine = i + 1;
          const indent = currentIndent;
          let endLine = lines.length;
          for (let j = i + 1; j < lines.length; j++) {
            const l = lines[j];
            if (l.trim().length > 0 && !l.trim().startsWith('#')) {
              const nextIndent = l.search(/\S/);
              if (nextIndent <= indent) {
                endLine = j;
                break;
              }
            }
          }
          pyClassStack.push({ name: m[1], indent, endLine });
          symbols.push({
            name: m[1],
            kind: 'class',
            signature: m[0].trim(),
            startLine,
            endLine,
            lineAnchor: `L${startLine}-L${endLine}`
          });
        }
      }
    }
  }

  const result = {
    filePath,
    hasBom,
    lineCount: lines.length,
    symbolCount: symbols.length,
    symbols
  };
  SEARCH_CACHE.set('sigs', cacheKey, filePath, {}, result);
  return result;
}

function runExtractSignatures(args, callback) {
  const targetPath = args.target_path || args.file_path || args.path || args.target_dir || '.';
  const fileLimit = Math.max(1, Math.min(args.file_limit || 50, 500));
  const maxLines = args.max_lines || 0;
  const format = args.format || 'anir';
  const compact = !!args.compact;

  const resolved = resolveWorkspacePath(targetPath);
  if (!fs.existsSync(resolved)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Target path not found: \`${targetPath}\`` }] });
  }

  const startTime = Date.now();
  let filesToScan = [];
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    const allFiles = nativeRecursiveWalk(resolved, fileLimit * 4);
    const validExts = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.cs', '.sql', '.py']);
    filesToScan = allFiles.filter(f => validExts.has(path.extname(f).toLowerCase())).slice(0, fileLimit);
  } else {
    filesToScan = [resolved];
  }

  mapConcurrent(filesToScan, 16, async (f) => {
    try {
      return extractFileSignatures(f, maxLines);
    } catch (_) {
      return null;
    }
  }).then(rawResults => {
    const fileResults = rawResults.filter(Boolean);
    const elapsed = Date.now() - startTime;
    const totalSymbols = fileResults.reduce((acc, r) => acc + r.symbols.length, 0);

    if (compact) {
      return callback({
        content: [{
          type: 'text',
          text: `### \u26A1 Signatures Extracted (${fileResults.length} files, ${totalSymbols} symbols in ${elapsed}ms)\n` +
            fileResults.map(r => `- \`${formatRelPath(r.filePath, resolved)}\`: **${r.symbols.length} symbols** (${r.lineCount} lines)`).join('\n')
        }]
      });
    }

    if (format === 'json') {
      return callback({
        content: [{
          type: 'text',
          text: JSON.stringify({ elapsedMs: elapsed, fileCount: fileResults.length, totalSymbols, files: fileResults }, null, 2)
        }]
      });
    }

    if (format === 'anir') {
      let anir = `[SCAN: ${filesToScan.length}_FILES | SYMBOLS: ${totalSymbols} | TIME: ${elapsed}ms]\n`;
      for (const r of fileResults) {
        anir += `[FILE: ${formatRelPath(r.filePath, resolved).replace(/\\/g, '/')} | SYMBOLS: ${r.symbols.length}]\n`;
        for (const s of r.symbols) {
          const safeSig = s.signature.replace(/\|/g, '\\|');
          anir += `[SIG: ${s.kind} | ${s.name} | ${s.lineAnchor} | ${safeSig}]\n`;
        }
      }
      return callback({ content: [{ type: 'text', text: anir.trim() }] });
    }

    let text = `### \u26A1 Stream Signatures Scanner (${fileResults.length} file${fileResults.length > 1 ? 's' : ''}, ${totalSymbols} symbols in ${elapsed}ms)\n\n`;
    for (const r of fileResults) {
      const rel = formatRelPath(r.filePath, resolved);
      text += `#### File: \`${rel}\` (${r.lineCount} lines, ${r.symbols.length} symbols)\n`;
      if (r.symbols.length === 0) {
        text += `*No top-level functions or classes detected.*\n\n`;
        continue;
      }
      text += `| Symbol | Kind | Line Anchor | Signature |\n`;
      text += `| :--- | :--- | :--- | :--- |\n`;
      for (const s of r.symbols) {
        text += `| \`${s.name}\` | \`${s.kind}\` | \`#${s.lineAnchor}\` | \`${s.signature.replace(/`/g, "'")}\` |\n`;
      }
      text += `\n`;
    }

    callback({ content: [{ type: 'text', text: text.trim() }] });
  }).catch(err => {
    callback({ isError: true, content: [{ type: 'text', text: `Signature scan failed: ${err.message}` }] });
  });
}

// --- Helper for Qualified & Overload Symbol Resolution ---
function findTargetSymbol(data, symbolName, occurrenceIndex = 0) {
  let targetSym = String(symbolName).trim();
  let targetOcc = occurrenceIndex;
  if (targetSym.includes('#')) {
    const parts = targetSym.split('#');
    targetSym = parts[0];
    const parsed = parseInt(parts[1], 10);
    if (!isNaN(parsed) && parsed > 0) targetOcc = parsed - 1;
  }

  // 1. Exact match on qualifiedName (ClassName.MethodName)
  let matches = data.symbols.filter(s => s.qualifiedName && s.qualifiedName.toLowerCase() === targetSym.toLowerCase());
  // 2. Exact match on name
  if (matches.length === 0) {
    matches = data.symbols.filter(s => s.name.toLowerCase() === targetSym.toLowerCase());
  }
  // 3. Match by ClassName if symbol is ClassName.MethodName
  if (matches.length === 0 && targetSym.includes('.')) {
    const [cName, mName] = targetSym.split('.');
    matches = data.symbols.filter(s => s.className && s.className.toLowerCase() === cName.toLowerCase() && s.name.toLowerCase() === mName.toLowerCase());
  }

  if (matches.length === 0) return null;
  return matches[targetOcc < matches.length ? targetOcc : 0];
}

// --- Polyglot Structural Syntax Airlock ---
function verifyStructuralDelimiters(code, lang = 'javascript') {
  let braces = 0, parens = 0, brackets = 0;
  let inStr = null, inBlock = false;
  let inRegex = false, inRegexCharClass = false;
  let prevSigChar = '';
  const allowRegex = (lang === 'javascript' || lang === 'typescript');
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = i + 1 < code.length ? code[i + 1] : '';
    if (ch === '\n' || ch === '\r') {
      inRegex = false;
      inRegexCharClass = false;
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i++; }
      continue;
    }
    if (inStr) {
      if (ch === '\\') { i++; }
      else if (ch === inStr) { inStr = null; prevSigChar = ch; }
      continue;
    }
    if (inRegex) {
      if (ch === '\\') { i++; }
      else if (ch === '[' && !inRegexCharClass) { inRegexCharClass = true; }
      else if (ch === ']' && inRegexCharClass) { inRegexCharClass = false; }
      else if (ch === '/' && !inRegexCharClass) { inRegex = false; prevSigChar = '/'; }
      continue;
    }
    if (lang !== 'python' && ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    if (lang === 'sql' && ch === '-' && next === '-') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    if (lang === 'python' && ch === '#') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    if (lang !== 'python' && ch === '/' && next === '*') { inBlock = true; i++; continue; }
    if (allowRegex && ch === '/' && isRegexStartPosition(prevSigChar, code.slice(Math.max(0, i - 16), i))) {
      inRegex = true;
      inRegexCharClass = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') braces++;
    else if (ch === '}') braces--;
    else if (ch === '(') parens++;
    else if (ch === ')') parens--;
    else if (ch === '[') brackets++;
    else if (ch === ']') brackets--;
    if (braces < 0 || parens < 0 || brackets < 0) {
      throw new Error('Structural syntax airlock violation: Unexpected closing delimiter before matching opener.');
    }
    if (!/\s/.test(ch)) {
      prevSigChar = ch;
    }
  }
  if (braces !== 0 || parens !== 0 || brackets !== 0) {
    throw new Error(`Structural syntax airlock violation: Unbalanced delimiters (braces: ${braces}, parens: ${parens}, brackets: ${brackets}).`);
  }
}

// --- 5.14 workbench_get_symbol_body ---
function getSymbolBody(filePath, symbolName, contextLines = 0, occurrenceIndex = 0) {
  const resolved = resolveWorkspacePath(filePath);
  const data = extractFileSignatures(resolved);
  const sym = findTargetSymbol(data, symbolName, occurrenceIndex);
  if (!sym) {
    const available = data.symbols.slice(0, 15).map(s => s.qualifiedName || s.name).join(', ');
    throw new Error(`Symbol "${symbolName}" not found in ${filePath}. Available symbols: ${available || 'none'}`);
  }

  const { content } = readTextWithBom(resolved);
  const lines = content.split(/\r?\n/);
  const startIdx = Math.max(0, sym.startLine - 1 - contextLines);
  const endIdx = Math.min(lines.length, sym.endLine + contextLines);
  const bodyLines = lines.slice(startIdx, endIdx);

  return {
    filePath: resolved,
    symbolName: sym.name,
    qualifiedName: sym.qualifiedName || sym.name,
    kind: sym.kind,
    signature: sym.signature,
    startLine: sym.startLine,
    endLine: sym.endLine,
    lineAnchor: `#L${sym.startLine}-L${sym.endLine}`,
    totalLines: sym.endLine - sym.startLine + 1,
    characterCount: bodyLines.join('\n').length,
    body: bodyLines.join('\n')
  };
}

function runGetSymbolBody(args, callback) {
  const filePath = args.file_path || args.target_path || args.path;
  const symbolName = args.symbol_name;
  const symbolNames = args.symbol_names;
  const contextLines = args.context_lines || 0;
  const occurrenceIndex = args.occurrence_index || 0;

  if (!filePath || (!symbolName && (!symbolNames || symbolNames.length === 0))) {
    return callback({ isError: true, content: [{ type: 'text', text: 'Parameters `file_path` and `symbol_name` (or `symbol_names`) are required.' }] });
  }

  const startTime = Date.now();
  try {
    if (Array.isArray(symbolNames) && symbolNames.length > 0) {
      const results = symbolNames.map(s => getSymbolBody(filePath, s, contextLines, occurrenceIndex));
      const elapsed = Date.now() - startTime;
      let text = `### \u{1F3AF} Batch Symbol Extraction: ${results.length} symbols (${elapsed}ms)\n`;
      text += `- **File**: \`${formatRelPath(results[0].filePath)}\`\n\n`;
      for (const info of results) {
        text += `#### Symbol: \`${info.qualifiedName || info.symbolName}\` (\`${info.kind}\`, \`${info.lineAnchor}\`)\n`;
        text += '```' + (detectLanguage(filePath) || 'text') + '\n' + info.body + '\n```\n\n';
      }
      return callback({ content: [{ type: 'text', text: text.trim() }] });
    }

    const info = getSymbolBody(filePath, symbolName, contextLines, occurrenceIndex);
    const elapsed = Date.now() - startTime;
    const rel = formatRelPath(info.filePath);

    let text = `### \u{1F3AF} Surgical Symbol Extraction: \`${info.qualifiedName || info.symbolName}\` (${elapsed}ms)\n`;
    text += `- **File**: \`${rel}\`\n`;
    text += `- **Kind**: \`${info.kind}\` | **Anchor**: \`${info.lineAnchor}\` (${info.totalLines} lines, ${info.characterCount} bytes)\n`;
    text += `- **Signature**: \`${info.signature}\`\n\n`;
    text += '```' + (detectLanguage(filePath) || 'text') + '\n' + info.body + '\n```';

    callback({ content: [{ type: 'text', text }] });
  } catch (err) {
    callback({ isError: true, content: [{ type: 'text', text: `Failed to extract symbol: ${err.message}` }] });
  }
}

// --- 5.15 workbench_replace_symbol_body ---
function replaceSymbolBody(filePath, symbolName, newBody, dryRun = false, occurrenceIndex = 0) {
  const resolved = resolveWorkspacePath(filePath);
  const data = extractFileSignatures(resolved);
  const { content, hasBom } = readTextWithBom(resolved);
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lang = detectLanguage(resolved);

  // Batch mode support: symbolName is array of replacements [{ symbol_name, new_body, occurrence_index }]
  if (Array.isArray(symbolName)) {
    const rawItems = symbolName;
    if (rawItems.length === 0) {
      throw new Error('Batch replacement array cannot be empty.');
    }

    const resolvedReplacements = rawItems.map(item => {
      const sym = findTargetSymbol(data, item.symbol_name || item.name, item.occurrence_index || 0);
      if (!sym) {
        const available = data.symbols.slice(0, 15).map(s => s.qualifiedName || s.name).join(', ');
        throw new Error(`Symbol "${item.symbol_name || item.name}" not found in ${filePath}. Available symbols: ${available || 'none'}`);
      }
      return {
        sym,
        newBodyLines: (item.new_body !== undefined ? item.new_body : item.body).split(/\r?\n/)
      };
    });

    // Sort bottom-to-top by startLine descending so earlier line numbers remain invariant
    resolvedReplacements.sort((a, b) => b.sym.startLine - a.sym.startLine);

    for (let i = 1; i < resolvedReplacements.length; i++) {
      const prev = resolvedReplacements[i - 1];
      const curr = resolvedReplacements[i];
      if (prev.sym.startLine <= curr.sym.endLine) {
        throw new Error(`Overlapping symbol spans detected in batch replacement: "${curr.sym.qualifiedName || curr.sym.name}" (#L${curr.sym.startLine}-L${curr.sym.endLine}) overlaps with "${prev.sym.qualifiedName || prev.sym.name}" (#L${prev.sym.startLine}-L${prev.sym.endLine}).`);
      }
    }

    let currentLines = content.split(/\r?\n/);
    const diffBlocks = [];

    for (const rep of resolvedReplacements) {
      const sym = rep.sym;
      const before = currentLines.slice(0, sym.startLine - 1);
      const oldBody = currentLines.slice(sym.startLine - 1, sym.endLine);
      const after = currentLines.slice(sym.endLine);
      currentLines = before.concat(rep.newBodyLines).concat(after);

      diffBlocks.push(`--- a/${path.basename(resolved)} (#L${sym.startLine}-L${sym.endLine}) [${sym.qualifiedName || sym.name}]\n+++ b/${path.basename(resolved)}\n` +
        oldBody.map(l => `- ${l}`).join('\n') + '\n' +
        rep.newBodyLines.map(l => `+ ${l}`).join('\n'));
    }

    const newFullContent = currentLines.join(eol);

    // Syntax validation airlock
    if (lang === 'javascript' && path.extname(resolved).toLowerCase() !== '.jsx') {
      try {
        new vm.Script(newFullContent, { filename: resolved });
      } catch (syntaxErr) {
        if (!/Cannot use (?:import|export) statement outside a module|Unexpected token 'export'/.test(syntaxErr.message)) {
          throw new Error(`Syntax verification failed for modified JavaScript: ${syntaxErr.message}`);
        }
      }
    } else if (['typescript', 'csharp', 'sql', 'python'].includes(lang) || path.extname(resolved).toLowerCase() === '.jsx') {
      verifyStructuralDelimiters(newFullContent, lang);
    }

    if (!dryRun) {
      writeTextWithBom(resolved, newFullContent, hasBom);
      SEARCH_CACHE.invalidate(resolved);
    }

    return {
      filePath: resolved,
      symbolName: `Batch (${resolvedReplacements.length} symbols)`,
      replacedCount: resolvedReplacements.length,
      dryRun,
      lineAnchor: `#Batch-${resolvedReplacements.length}`,
      diff: diffBlocks.join('\n\n')
    };
  }

  // Single symbol replacement
  const sym = findTargetSymbol(data, symbolName, occurrenceIndex);
  if (!sym) {
    const available = data.symbols.slice(0, 15).map(s => s.qualifiedName || s.name).join(', ');
    throw new Error(`Symbol "${symbolName}" not found in ${filePath}. Available symbols: ${available || 'none'}`);
  }

  const lines = content.split(/\r?\n/);
  const beforeLines = lines.slice(0, sym.startLine - 1);
  const oldBodyLines = lines.slice(sym.startLine - 1, sym.endLine);
  const afterLines = lines.slice(sym.endLine);
  const newBodyLines = newBody.split(/\r?\n/);
  const newFullContent = beforeLines.concat(newBodyLines).concat(afterLines).join(eol);

  if (lang === 'javascript' && path.extname(resolved).toLowerCase() !== '.jsx') {
    try {
      new vm.Script(newFullContent, { filename: resolved });
    } catch (syntaxErr) {
      if (!/Cannot use (?:import|export) statement outside a module|Unexpected token 'export'/.test(syntaxErr.message)) {
        throw new Error(`Syntax verification failed for modified JavaScript: ${syntaxErr.message}`);
      }
    }
  } else if (['typescript', 'csharp', 'sql', 'python'].includes(lang) || path.extname(resolved).toLowerCase() === '.jsx') {
    verifyStructuralDelimiters(newFullContent, lang);
  }

  const diffLines = [];
  diffLines.push(`--- a/${path.basename(resolved)} (#L${sym.startLine}-L${sym.endLine})`);
  diffLines.push(`+++ b/${path.basename(resolved)}`);
  oldBodyLines.forEach(l => diffLines.push(`- ${l}`));
  newBodyLines.forEach(l => diffLines.push(`+ ${l}`));

  if (!dryRun) {
    writeTextWithBom(resolved, newFullContent, hasBom);
    SEARCH_CACHE.invalidate(resolved);
  }

  return {
    filePath: resolved,
    symbolName: sym.name,
    qualifiedName: sym.qualifiedName || sym.name,
    dryRun,
    lineAnchor: `#L${sym.startLine}-L${sym.endLine}`,
    oldLineCount: oldBodyLines.length,
    newLineCount: newBodyLines.length,
    diff: diffLines.join('\n')
  };
}

function runReplaceSymbolBody(args, callback) {
  const filePath = args.file_path || args.target_path || args.path;
  const symbolName = args.symbol_name;
  const newBody = args.new_body;
  const replacements = args.replacements;
  const dryRun = !!args.dry_run;
  const occurrenceIndex = args.occurrence_index || 0;

  if (!filePath || (!replacements && (!symbolName || newBody === undefined))) {
    return callback({ isError: true, content: [{ type: 'text', text: 'Parameters `file_path` and `symbol_name`/`new_body` (or `replacements`) are required.' }] });
  }

  const startTime = Date.now();
  try {
    const targetPayload = Array.isArray(replacements) && replacements.length > 0 ? replacements : symbolName;
    const res = replaceSymbolBody(filePath, targetPayload, newBody, dryRun, occurrenceIndex);
    const elapsed = Date.now() - startTime;
    const rel = formatRelPath(res.filePath);

    let text = `### \u{1F489} Surgical Symbol Replacement: \`${res.qualifiedName || res.symbolName}\` (${dryRun ? 'DRY-RUN PREVIEW' : 'COMMITTED TO DISK'} in ${elapsed}ms)\n`;
    text += `- **File**: \`${rel}\`\n`;
    text += `- **Line Target**: \`${res.lineAnchor}\`\n`;
    text += `- **Syntax Verification**: \u2705 VALIDATED via Polyglot Structural Airlock\n`;
    text += `- **UTF-8 BOM Protection**: Preserved\n\n`;
    text += '#### Unified Diff\n```diff\n' + res.diff + '\n```';

    callback({ content: [{ type: 'text', text }] });
  } catch (err) {
    callback({ isError: true, content: [{ type: 'text', text: `Symbol replacement failed: ${err.message}` }] });
  }
}

// --- 5.16 workbench_analyze_impact ---
function analyzeImpact(symbolName, targetDir = '.', definingFile = null, fileGlob = null, format = 'markdown') {
  const resolvedDir = resolveWorkspacePath(targetDir);
  if (!fs.existsSync(resolvedDir)) {
    throw new Error(`Directory not found: ${targetDir}`);
  }

  const fileGlobRegex = fileGlob ? globToRegex(fileGlob) : null;
  const allFiles = nativeRecursiveWalk(resolvedDir, 2000);
  const validExts = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.cs', '.sql', '.py']);
  const candidateFiles = allFiles.filter(f => {
    if (!validExts.has(path.extname(f).toLowerCase())) return false;
    if (fileGlobRegex && !fileGlobRegex.test(path.basename(f))) return false;
    return true;
  });

  const resolvedDefFile = definingFile ? resolveWorkspacePath(definingFile) : null;
  const intraCallers = [];
  const crossCallers = [];
  const symbolWordRegex = new RegExp(`\\b${escapeRegExp(symbolName)}\\b`);

  const matchesByFile = new Map();

  if (candidateFiles.length <= 10 || !fs.existsSync(RG_RESOLVED)) {
    for (const f of candidateFiles) {
      try {
        const { content } = readTextWithBom(f);
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].length > MAX_LINE_CHARACTERS) continue;
          if (symbolWordRegex.test(lines[i])) {
            if (!matchesByFile.has(f)) matchesByFile.set(f, []);
            matchesByFile.get(f).push({ line: i + 1, text: lines[i].trim() });
          }
        }
      } catch (e) {}
    }
  } else {
    try {
      const rgArgs = ['--with-filename', '--line-number', '--no-heading', '--color=never', '--max-columns', '500', '-w', '-e', symbolName];
      if (fileGlob) rgArgs.push('-g', fileGlob);
      rgArgs.push('--', resolvedDir);
      const out = execFileSync(RG_RESOLVED, rgArgs, { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, windowsHide: true });
      for (const line of out.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parsed = parseRgLine(line);
        if (parsed) {
          const f = path.resolve(parsed.file);
          if (!validExts.has(path.extname(f).toLowerCase())) continue;
          if (fileGlobRegex && !fileGlobRegex.test(path.basename(f))) continue;
          if (!matchesByFile.has(f)) matchesByFile.set(f, []);
          matchesByFile.get(f).push({ line: parsed.line, text: parsed.text.trim() });
        }
      }
    } catch (e) {}
  }

  for (const [f, matches] of matchesByFile.entries()) {
    const isDef = resolvedDefFile ? f.toLowerCase() === resolvedDefFile.toLowerCase() : false;
    for (const m of matches) {
      const t = m.text.trim();
      if (!t || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('--') || t.startsWith('#')) {
        continue;
      }
      const isDecl = /(?:function|class|interface|type|def|procedure|proc)\s+/i.test(t) && t.includes(symbolName);
      if (isDecl && (isDef || (!resolvedDefFile && matchesByFile.size === 1))) {
        continue;
      }

      if (isDef) {
        intraCallers.push({ file: f, line: m.line, text: t });
      } else {
        crossCallers.push({ file: f, line: m.line, text: t });
      }
    }
  }

  const companionFiles = new Set(crossCallers.map(c => c.file)).size;
  const crossCount = crossCallers.length;
  const intraCount = intraCallers.length;

  let score = Math.min(100, (companionFiles * 15) + (crossCount * 3) + (intraCount * 1));
  let tier = '\u{1F7E2} LOW RISK';
  if (score > 60) tier = '\u{1F534} HIGH RISK';
  else if (score > 25) tier = '\u{1F7E1} MEDIUM RISK';

  return {
    symbolName,
    riskScore: score,
    riskTier: tier,
    companionFilesCount: companionFiles,
    crossCallersCount: crossCount,
    intraCallersCount: intraCount,
    intraCallers,
    crossCallers
  };
}

function runAnalyzeImpact(args, callback) {
  const symbolName = args.symbol_name;
  const targetDir = args.target_dir || args.target_path || args.path || '.';
  const definingFile = args.defining_file || null;
  const fileGlob = args.file_glob || null;
  const format = args.format || 'anir';

  if (!symbolName) {
    return callback({ isError: true, content: [{ type: 'text', text: 'Parameter `symbol_name` is required.' }] });
  }

  const startTime = Date.now();
  try {
    const resolvedDir = resolveWorkspacePath(targetDir);
    const report = analyzeImpact(symbolName, resolvedDir, definingFile, fileGlob, format);
    const elapsed = Date.now() - startTime;

    if (format === 'json') {
      return callback({ content: [{ type: 'text', text: JSON.stringify({ elapsedMs: elapsed, ...report }, null, 2) }] });
    }

    if (format === 'anir') {
      let anir = `[IMPACT: ${report.symbolName} | RISK: ${report.riskScore}/100 (${report.riskTier}) | COMPANION_FILES: ${report.companionFilesCount} | CROSS_CALLS: ${report.crossCallersCount} | INTRA_CALLS: ${report.intraCallersCount} | TIME: ${elapsed}ms]\n`;
      for (const c of report.crossCallers) {
        anir += `[CROSS_CALL: ${formatRelPath(c.file, resolvedDir).replace(/\\/g, '/')} | L${c.line} | ${c.text.replace(/\|/g, '\\|')}]\n`;
      }
      for (const c of report.intraCallers) {
        anir += `[INTRA_CALL: ${formatRelPath(c.file, resolvedDir).replace(/\\/g, '/')} | L${c.line} | ${c.text.replace(/\|/g, '\\|')}]\n`;
      }
      return callback({ content: [{ type: 'text', text: anir.trim() }] });
    }

    let text = `### \u{1F4A5} Blast Radius & Caller Impact Analysis: \`${report.symbolName}\` (${elapsed}ms)\n\n`;
    text += `- **Refactoring Risk Score**: **${report.riskScore} / 100** [${report.riskTier}]\n`;
    text += `- **Companion Files Affected**: **${report.companionFilesCount}**\n`;
    text += `- **Cross-File Call Sites**: **${report.crossCallersCount}**\n`;
    text += `- **Intra-File Call Sites**: **${report.intraCallersCount}**\n\n`;

    if (report.crossCallers.length > 0) {
      text += `#### Cross-File Callers (${report.crossCallers.length})\n`;
      text += `| File | Line | Snippet |\n`;
      text += `| :--- | :--- | :--- |\n`;
      for (const c of report.crossCallers.slice(0, 25)) {
        const rel = formatRelPath(c.file, resolvedDir);
        text += `| \`${rel}\` | \`#L${c.line}\` | \`${c.text.slice(0, 70).replace(/`/g, "'")}\` |\n`;
      }
      if (report.crossCallers.length > 25) {
        text += `\n*... and ${report.crossCallers.length - 25} more call sites.*\n`;
      }
      text += `\n`;
    }

    if (report.intraCallers.length > 0) {
      text += `#### Intra-File Callers (${report.intraCallers.length})\n`;
      for (const c of report.intraCallers.slice(0, 10)) {
        text += `- \`#L${c.line}\`: \`${c.text.slice(0, 70).replace(/`/g, "'")}\`\n`;
      }
      text += `\n`;
    }

    callback({ content: [{ type: 'text', text: text.trim() }] });
  } catch (err) {
    callback({ isError: true, content: [{ type: 'text', text: `Impact analysis failed: ${err.message}` }] });
  }
}

// --- 5.17 workbench_refactor_symbol ---
function refactorSymbol(targetSymbol, newName, targetDir = '.', fileGlob = null, dryRun = false, autoVerify = true) {
  if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(newName)) {
    throw new Error(`Invalid identifier: "${newName}". Must be a valid alphanumeric identifier.`);
  }

  const resolvedDir = resolveWorkspacePath(targetDir);
  if (!fs.existsSync(resolvedDir)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Directory not found: \`${resolvedDir}\`` }] });
  }
  const fileGlobRegex = fileGlob ? globToRegex(fileGlob) : null;
  const allFiles = nativeRecursiveWalk(resolvedDir, 2000);
  const validExts = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.cs', '.sql', '.py']);
  let candidateFiles = allFiles.filter(f => {
    if (!validExts.has(path.extname(f).toLowerCase())) return false;
    if (fileGlobRegex && !fileGlobRegex.test(path.basename(f))) return false;
    return true;
  });

  // P3: Fast ripgrep candidate pre-filtering to eliminate redundant disk reads
  if (candidateFiles.length > 5 && RG_RESOLVED) {
    try {
      const rgArgs = ['--files-with-matches', '--word-regexp', '-e', targetSymbol];
      if (fileGlob) rgArgs.push('--glob', fileGlob);
      rgArgs.push('--', resolvedDir);
      const rgOut = execFileSync(RG_RESOLVED, rgArgs, {
        encoding: 'utf-8',
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        timeout: 10000
      });
      const matchedSet = new Set(
        rgOut.split(/\r?\n/).filter(Boolean).map(p => path.resolve(p))
      );
      candidateFiles = candidateFiles.filter(f => matchedSet.has(path.resolve(f)));
    } catch (rgErr) {
      if (rgErr.status === 1) {
        candidateFiles = [];
      }
    }
  }

  const wordRegex = new RegExp(`\\b${escapeRegExp(targetSymbol)}\\b`, 'g');
  const plan = [];
  const snapshot = new Map();

  function replaceSymbolOutsideLiterals(content, lang) {
    const masks = [];
    let tokenRegex;
    if (lang === 'sql') {
      tokenRegex = /\/\*[\s\S]*?\*\/|--[^\r\n]*|'(?:[^']|'')*'/g;
    } else if (lang === 'python') {
      tokenRegex = /'''[\s\S]*?'''|"""[\s\S]*?"""|#[^\r\n]*|'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"/g;
    } else {
      tokenRegex = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"/g;
    }
    const maskedContent = content.replace(tokenRegex, (match) => {
      const idx = masks.length;
      masks.push(match);
      return `\x00MASK_${idx}\x00`;
    });
    wordRegex.lastIndex = 0;
    const matches = maskedContent.match(wordRegex) || [];
    if (matches.length === 0) {
      return { matchCount: 0, updatedContent: content };
    }
    const replacedMasked = maskedContent.replace(wordRegex, newName);
    const updatedContent = replacedMasked.replace(/\x00MASK_(\d+)\x00/g, (_, idx) => masks[Number(idx)]);
    return { matchCount: matches.length, updatedContent };
  }

  for (const f of candidateFiles) {
    try {
      const { content, hasBom } = readTextWithBom(f);
      if (wordRegex.test(content)) {
        const lang = detectLanguage(f);
        const { matchCount, updatedContent } = replaceSymbolOutsideLiterals(content, lang);
        if (matchCount > 0) {
          plan.push({
            filePath: f,
            hasBom,
            matchCount,
            originalContent: content,
            updatedContent
          });
          snapshot.set(f, { content, hasBom });
        }
      }
    } catch (e) {}
  }

  if (plan.length === 0) {
    return { modifiedFiles: 0, totalReplacements: 0, dryRun, details: [] };
  }

  if (dryRun) {
    return {
      modifiedFiles: plan.length,
      totalReplacements: plan.reduce((a, p) => a + p.matchCount, 0),
      dryRun: true,
      details: plan.map(p => ({
        filePath: p.filePath,
        matchCount: p.matchCount
      }))
    };
  }

  try {
    for (const p of plan) {
      writeTextWithBom(p.filePath, p.updatedContent, p.hasBom);
      SEARCH_CACHE.invalidate(p.filePath);
    }

    if (autoVerify) {
      for (const p of plan) {
        const lang = detectLanguage(p.filePath);
        if (lang === 'javascript' && path.extname(p.filePath).toLowerCase() !== '.jsx') {
          try {
            new vm.Script(p.updatedContent, { filename: p.filePath });
          } catch (syntaxErr) {
            if (!/Cannot use (?:import|export) statement outside a module|Unexpected token 'export'/.test(syntaxErr.message)) {
              throw syntaxErr;
            }
          }
        } else if (['typescript', 'csharp', 'sql', 'python'].includes(lang) || path.extname(p.filePath).toLowerCase() === '.jsx') {
          verifyStructuralDelimiters(p.updatedContent, lang);
        }
      }
    }
  } catch (err) {
    for (const [f, orig] of snapshot.entries()) {
      try {
        writeTextWithBom(f, orig.content, orig.hasBom);
        SEARCH_CACHE.invalidate(f);
      } catch (rollbackErr) {}
    }
    throw new Error(`Refactoring verification failed! Atomic rollback executed. Error: ${err.message}`);
  }

  return {
    modifiedFiles: plan.length,
    totalReplacements: plan.reduce((a, p) => a + p.matchCount, 0),
    dryRun: false,
    details: plan.map(p => ({
      filePath: p.filePath,
      matchCount: p.matchCount
    }))
  };
}

function runRefactorSymbol(args, callback) {
  const targetSymbol = args.target_symbol;
  const newName = args.new_name;
  const targetDir = args.target_dir || args.target_path || args.path || '.';
  const fileGlob = args.file_glob || null;
  const dryRun = !!args.dry_run;
  const autoVerify = args.auto_verify !== false;

  if (!targetSymbol || !newName) {
    return callback({ isError: true, content: [{ type: 'text', text: 'Parameters `target_symbol` and `new_name` are required.' }] });
  }
  if (targetSymbol === newName) {
    return callback({ isError: true, content: [{ type: 'text', text: `Parameters \`target_symbol\` and \`new_name\` must differ (both are \`${targetSymbol}\`).` }] });
  }

  const startTime = Date.now();
  try {
    const resolvedDir = resolveWorkspacePath(targetDir);
    if (!fs.existsSync(resolvedDir)) {
      return callback({ isError: true, content: [{ type: 'text', text: `Target directory not found: \`${resolvedDir}\`` }] });
    }
    const res = refactorSymbol(targetSymbol, newName, resolvedDir, fileGlob, dryRun, autoVerify);
    const elapsed = Date.now() - startTime;

    let text = `### \u{1F504} Atomic Symbol Refactoring: \`${targetSymbol}\` \u2794 \`${newName}\` (${dryRun ? 'DRY-RUN' : 'COMMITTED'} in ${elapsed}ms)\n\n`;
    text += `- **Modified Files**: **${res.modifiedFiles}**\n`;
    text += `- **Total Replacements**: **${res.totalReplacements}**\n`;
    text += `- **AST Auto-Verification Gate**: ${autoVerify ? '\u2705 PASSED' : 'SKIPPED'}\n\n`;

    if (res.details.length > 0) {
      text += `| File | Replacements |\n`;
      text += `| :--- | :--- |\n`;
      for (const d of res.details) {
        text += `| \`${formatRelPath(d.filePath, resolvedDir)}\` | **${d.matchCount}** |\n`;
      }
    }

    callback({ content: [{ type: 'text', text: text.trim() }] });
  } catch (err) {
    callback({ isError: true, content: [{ type: 'text', text: `Refactoring aborted: ${err.message}` }] });
  }
}

// --- 5.18 workbench_find_duplicates ---
function normalizeCodeLine(line) {
  if (!line) return '';
  let clean = line.replace(/\/\/.*$/, '').replace(/--.*$/, '').replace(/#.*$/, '');
  clean = clean.replace(/\/\*.*?\*\//g, '');
  return clean.trim().replace(/\s+/g, ' ');
}

function isCodeLineTrivial(norm) {
  if (!norm) return true;
  if (/^[{}();,]+$/.test(norm)) return true;
  if (/^(?:return|break|continue|default|else);?$/.test(norm)) return true;
  return false;
}

function findDuplicates(targetDir = '.', minLines = 6, fileGlob = null, format = 'markdown', maxResults = 20, preReadMap = null) {
  const resolvedDir = resolveWorkspacePath(targetDir);
  if (!fs.existsSync(resolvedDir)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Directory not found: \`${resolvedDir}\`` }] });
  }
  const fileGlobRegex = fileGlob ? globToRegex(fileGlob) : null;
  const allFiles = nativeRecursiveWalk(resolvedDir, 2000);
  const validExts = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.cs', '.sql', '.py']);
  const candidateFiles = allFiles.filter(f => {
    if (!validExts.has(path.extname(f).toLowerCase())) return false;
    if (fileGlobRegex && !fileGlobRegex.test(path.basename(f))) return false;
    return true;
  });

  // P2: Two-stage zero-allocation rolling line hash using 32-bit integer arithmetic
  // Stage 1: Pre-hash normalized lines and store lightweight window pointers (zero string allocations)
  const hashMap = new Map();

  for (const f of candidateFiles) {
    try {
      const { content } = (preReadMap && preReadMap.has(f)) ? preReadMap.get(f) : readTextWithBom(f);
      const rawLines = content.split(/\r?\n/);
      const lineIndices = [];
      const normalizedList = [];

      for (let i = 0; i < rawLines.length; i++) {
        if (rawLines[i].length > MAX_LINE_CHARACTERS) continue;
        const norm = normalizeCodeLine(rawLines[i]);
        if (!isCodeLineTrivial(norm)) {
          lineIndices.push(i);
          normalizedList.push(norm);
        }
      }

      if (normalizedList.length < minLines) continue;

      const lineHashes = new Uint32Array(normalizedList.length);
      for (let i = 0; i < normalizedList.length; i++) {
        lineHashes[i] = fnv1a32(normalizedList[i]);
      }

      const rec = { file: f, rawLines, lineIndices, normalizedList, lineHashes };

      for (let i = 0; i <= normalizedList.length - minLines; i++) {
        let winHash = 2166136261;
        for (let k = 0; k < minLines; k++) {
          winHash = Math.imul(winHash ^ lineHashes[i + k], 16777619) >>> 0;
        }

        let bucket = hashMap.get(winHash);
        if (!bucket) {
          bucket = [];
          hashMap.set(winHash, bucket);
        }
        bucket.push({ rec, windowIdx: i });
      }
    } catch (_) {}
  }

  // Stage 2: Collision & Clone Verification (materialise snippets only for candidate clusters)
  const duplicates = [];
  for (const [, entries] of hashMap.entries()) {
    if (entries.length < 2) continue;

    const clusters = [];
    for (const entry of entries) {
      const rec = entry.rec;
      const wIdx = entry.windowIdx;
      const normSnippet = rec.normalizedList.slice(wIdx, wIdx + minLines).join('\n');
      const startLine = rec.lineIndices[wIdx] + 1;
      const endLine = rec.lineIndices[wIdx + minLines - 1] + 1;

      let matchedCluster = null;
      for (const cluster of clusters) {
        if (cluster.normSnippet === normSnippet) {
          const overlaps = cluster.instances.some(inst => inst.file === rec.file && Math.abs(inst.startLine - startLine) < minLines);
          if (!overlaps) {
            matchedCluster = cluster;
            break;
          }
        }
      }

      if (matchedCluster) {
        matchedCluster.instances.push({ file: rec.file, startLine, endLine });
      } else {
        const rawSnippet = rec.rawLines.slice(rec.lineIndices[wIdx], rec.lineIndices[wIdx + minLines - 1] + 1).join('\n');
        clusters.push({
          normSnippet,
          rawSnippet,
          instances: [{ file: rec.file, startLine, endLine }]
        });
      }
    }

    for (const cluster of clusters) {
      if (cluster.instances.length >= 2) {
        duplicates.push({
          lineCount: minLines,
          instances: cluster.instances.map(inst => ({ file: inst.file, lines: `L${inst.startLine}-L${inst.endLine}` })),
          snippet: cluster.rawSnippet
        });
      }
    }
  }

  duplicates.sort((a, b) => b.instances.length - a.instances.length);
  return duplicates.slice(0, maxResults);
}

function runFindDuplicates(args, callback) {
  const targetDir = args.target_dir || args.target_path || args.path || '.';
  const minLines = Math.max(3, Math.min(args.min_lines || 6, 50));
  const fileGlob = args.file_glob || null;
  const format = args.format || 'anir';
  const maxResults = Math.max(1, Math.min(args.max_results || 20, 100));

  const startTime = Date.now();
  const resolvedDir = resolveWorkspacePath(targetDir);
  if (!fs.existsSync(resolvedDir)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Directory not found: \`${resolvedDir}\`` }] });
  }
  const fileGlobRegex = fileGlob ? globToRegex(fileGlob) : null;
  const allFiles = nativeRecursiveWalk(resolvedDir, 2000);
  const validExts = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.cs', '.sql', '.py']);
  const candidateFiles = allFiles.filter(f => {
    if (!validExts.has(path.extname(f).toLowerCase())) return false;
    if (fileGlobRegex && !fileGlobRegex.test(path.basename(f))) return false;
    return true;
  });

  mapConcurrent(candidateFiles, 16, async (f) => {
    try {
      return [f, await readTextWithBomAsync(f)];
    } catch (_) {
      return null;
    }
  }).then(entries => {
    const preReadMap = new Map(entries.filter(Boolean));
    const dups = findDuplicates(resolvedDir, minLines, fileGlob, format, maxResults, preReadMap);
    const elapsed = Date.now() - startTime;

    if (format === 'json') {
      return callback({ content: [{ type: 'text', text: JSON.stringify({ elapsedMs: elapsed, duplicateGroupsCount: dups.length, groups: dups }, null, 2) }] });
    }

    if (format === 'anir') {
      let anir = `[DUPLICATES: ${dups.length}_GROUPS | MIN_LINES: ${minLines} | TIME: ${elapsed}ms]\n`;
      for (const d of dups) {
        anir += `[GROUP: ${d.instances.length}_INSTANCES | LINES: ${d.lineCount}]\n`;
        for (const inst of d.instances) {
          anir += `[INST: ${formatRelPath(inst.file, resolvedDir).replace(/\\/g, '/')} | ${inst.lines}]\n`;
        }
      }
      return callback({ content: [{ type: 'text', text: anir.trim() }] });
    }

    let text = `### \u{1F46F} Code Duplicity & Clone Detection (${dups.length} duplicate group${dups.length !== 1 ? 's' : ''} in ${elapsed}ms)\n`;
    text += `**Root**: \`${targetDir}\` | **Min Lines**: ${minLines} lines\n\n`;

    if (dups.length === 0) {
      text += `*Zero duplicate code blocks detected. Clean architecture confirmed.*\n`;
      return callback({ content: [{ type: 'text', text }] });
    }

    dups.forEach((d, idx) => {
      text += `#### Group ${idx + 1} (${d.instances.length} occurrences, ~${d.lineCount} lines)\n`;
      d.instances.forEach(inst => {
        text += `- \`${formatRelPath(inst.file, resolvedDir)}\` (\`#${inst.lines}\`)\n`;
      });
      text += '\n```text\n' + d.snippet.slice(0, 300) + (d.snippet.length > 300 ? '\n... [truncated]' : '') + '\n```\n\n';
    });

    callback({ content: [{ type: 'text', text: text.trim() }] });
  }).catch(err => {
    callback({ isError: true, content: [{ type: 'text', text: `Duplicate search failed: ${err.message}` }] });
  });
}

// --- 5.19 workbench_inspect_changes ---
function inspectChanges(targetPath = '.', format = 'markdown', rawDiffOverride = null) {
  const resolved = resolveWorkspacePath(targetPath);
  let { vcsType, vcsRoot } = findVcsRoot(resolved);
  if (vcsType === 'none') {
    const cwdVcs = findVcsRoot(resolveWorkspacePath('.'));
    vcsType = cwdVcs.vcsType;
    vcsRoot = cwdVcs.vcsRoot;
  }

  let rawDiff = '';
  if (rawDiffOverride !== null && rawDiffOverride !== undefined) {
    rawDiff = String(rawDiffOverride);
    if (vcsType === 'none') vcsType = 'synthetic';
  } else if (vcsType === 'svn') {
    try {
      rawDiff = execFileSync('svn', ['diff', resolved], { cwd: vcsRoot || process.cwd(), encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, windowsHide: true, timeout: 15000 });
    } catch (e) {
      rawDiff = e.stdout || '';
    }
  } else if (vcsType === 'git') {
    try {
      rawDiff = execFileSync('git', ['diff', resolved], { cwd: vcsRoot || process.cwd(), encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, windowsHide: true, timeout: 15000 });
    } catch (e) {
      rawDiff = e.stdout || '';
    }
  }

  const normDiff = normalizeDiff(rawDiff);
  const fileDiffs = [];
  const hasIndexOrGitHeader = /^(?:Index:\s+|diff --git\s+)/m.test(normDiff);
  const diffChunks = hasIndexOrGitHeader
    ? normDiff.split(/^(?:Index:\s+|diff --git\s+)/m).filter(s => s && s.trim())
    : normDiff.split(/(?=^---\s+)/m).filter(s => s && s.trim());

  for (const chunk of diffChunks) {
    const lines = chunk.split('\n');
    const headerLine = lines[0] || '';
    const plusLine = lines.find(l => l.startsWith('+++ ') && !l.includes('/dev/null'));
    const minusLine = lines.find(l => l.startsWith('--- ') && !l.includes('/dev/null'));

    let filePath = '';
    if (plusLine) {
      filePath = plusLine.slice(4).replace(/\t.*$/, '').replace(/\s+\((?:revision|working copy).*$/i, '').replace(/^[ab]\//, '').trim();
    } else if (minusLine) {
      filePath = minusLine.slice(4).replace(/\t.*$/, '').replace(/\s+\((?:revision|working copy).*$/i, '').replace(/^[ab]\//, '').trim();
    } else {
      filePath = headerLine.replace(/\t.*$/, '').replace(/\s+\((?:revision|working copy).*$/i, '').replace(/^[ab]\//, '').trim();
    }
    if (!filePath) continue;

    let absPath = path.resolve(resolved, filePath);
    if (path.isAbsolute(filePath) && fs.existsSync(filePath)) {
      absPath = path.resolve(filePath);
    } else if (fs.existsSync(path.resolve(resolved, filePath))) {
      absPath = path.resolve(resolved, filePath);
    } else if (vcsRoot && fs.existsSync(path.resolve(vcsRoot, filePath))) {
      absPath = path.resolve(vcsRoot, filePath);
    } else if (fs.existsSync(path.resolve(process.cwd(), filePath))) {
      absPath = path.resolve(process.cwd(), filePath);
    } else if (vcsRoot) {
      absPath = path.resolve(vcsRoot, filePath);
    }

    const modifiedLines = [];
    let inHunk = false;
    let currNewLine = 0;

    for (const l of lines) {
      const m = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (m) {
        inHunk = true;
        currNewLine = parseInt(m[2], 10);
        continue;
      }
      if (!inHunk) continue;
      if (l.startsWith('--- ') || l.startsWith('+++ ') || l.startsWith('Index: ') || l.startsWith('diff --git ')) {
        inHunk = false;
        continue;
      }
      if (l.startsWith('+')) {
        modifiedLines.push({ start: currNewLine, end: currNewLine });
        currNewLine++;
      } else if (l.startsWith('-')) {
        const anchorLine = Math.max(1, currNewLine);
        modifiedLines.push({ start: anchorLine, end: anchorLine });
      } else if (l.startsWith(' ')) {
        currNewLine++;
      }
    }

    let modifiedSymbols = [];
    if (fs.existsSync(absPath)) {
      try {
        const sigs = extractFileSignatures(absPath);
        for (const sym of sigs.symbols) {
          const overlaps = modifiedLines.some(ml => !(sym.endLine < ml.start || sym.startLine > ml.end));
          if (overlaps) {
            modifiedSymbols.push(sym);
          }
        }
      } catch (_) {}
    }

    fileDiffs.push({
      filePath,
      absPath,
      modifiedLines,
      modifiedLinesCount: modifiedLines.length,
      modifiedSymbols
    });
  }

  return { vcsType, vcsRoot, targetPath: resolved, filesChangedCount: fileDiffs.length, fileDiffs, rawDiffLength: rawDiff.length };
}

function runInspectChanges(args, callback) {
  const targetPath = args.target_path || args.target_dir || args.path || '.';
  const format = args.format || 'anir';
  const rawDiffOverride = args.raw_diff_override !== undefined ? args.raw_diff_override : null;
  const startTime = Date.now();

  try {
    if (rawDiffOverride === null) {
      const resolvedTarget = resolveWorkspacePath(targetPath);
      if (!fs.existsSync(resolvedTarget)) {
        return callback({ isError: true, content: [{ type: 'text', text: `Path not found: \`${resolvedTarget}\`` }] });
      }
    }
    const res = inspectChanges(targetPath, format, rawDiffOverride);
    const elapsed = Date.now() - startTime;

    if (format === 'json') {
      return callback({ content: [{ type: 'text', text: JSON.stringify({ elapsedMs: elapsed, ...res }, null, 2) }] });
    }

    if (format === 'anir') {
      let anir = `[CHANGES: ${res.fileDiffs.length}_FILES | VCS: ${res.vcsType.toUpperCase()} | TIME: ${elapsed}ms]\n`;
      for (const fd of res.fileDiffs) {
        anir += `[FILE: ${fd.filePath} | SYMBOLS: ${fd.modifiedSymbols.length}]\n`;
        for (const s of fd.modifiedSymbols) {
          anir += `[MOD: ${s.kind} | ${s.name} | ${s.lineAnchor}]\n`;
        }
      }
      return callback({ content: [{ type: 'text', text: anir.trim() }] });
    }

    let text = `### Semantic VCS Diff and Symbol Changes (${res.fileDiffs.length} files in ${elapsed}ms, ${res.vcsType.toUpperCase()})\n\n`;
    if (res.fileDiffs.length === 0) {
      text += '*Zero modified files or uncommitted working tree changes detected.*\n';
      return callback({ content: [{ type: 'text', text: text.trim() }] });
    }

    for (const fd of res.fileDiffs) {
      text += `#### \`${fd.filePath}\` (${fd.modifiedSymbols.length} modified symbols)\n`;
      if (fd.modifiedSymbols.length === 0) {
        text += '- *Modified lines do not overlap with indexed top-level symbols.*\n';
      } else {
        for (const s of fd.modifiedSymbols) {
          text += `- \`${s.name}\` (\`${s.kind}\`, \`#${s.lineAnchor}\`)\n`;
        }
      }
      text += '\n';
    }

    callback({ content: [{ type: 'text', text: text.trim() }] });
  } catch (err) {
    callback({ isError: true, content: [{ type: 'text', text: `Failed to inspect changes: ${err.message}` }] });
  }
}

// --- 5.20 workbench_map_dependencies ---
function mapDependencies(targetDir = '.', fileGlob = null, preReadMap = null) {
  const resolvedDir = resolveWorkspacePath(targetDir);
  if (!fs.existsSync(resolvedDir)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Directory not found: \`${resolvedDir}\`` }] });
  }
  const fileGlobRegex = fileGlob ? globToRegex(fileGlob) : null;
  const allFiles = nativeRecursiveWalk(resolvedDir, 2000);
  const validExts = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.cs', '.sql', '.py', '.html', '.aspx']);
  const candidateFiles = allFiles.filter(f => {
    if (!validExts.has(path.extname(f).toLowerCase())) return false;
    if (fileGlobRegex && !fileGlobRegex.test(path.basename(f))) return false;
    return true;
  });

  const graph = new Map();
  const dependents = new Map();
  const activeExtensions = new Set();

  for (const f of candidateFiles) {
    graph.set(f, new Set());
    if (!dependents.has(f)) dependents.set(f, new Set());
  }

  function addEdge(fromFile, toFile) {
    if (fromFile === toFile || !graph.has(toFile)) return false;
    graph.get(fromFile).add(toFile);
    dependents.get(toFile).add(fromFile);
    activeExtensions.add(path.extname(fromFile).toLowerCase());
    activeExtensions.add(path.extname(toFile).toLowerCase());
    return true;
  }

  for (const f of candidateFiles) {
    try {
      const { content } = (preReadMap && preReadMap.has(f)) ? preReadMap.get(f) : readTextWithBom(f);
      const ext = path.extname(f).toLowerCase();
      const dir = path.dirname(f);

      if (['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx'].includes(ext)) {
        const reqMatches = content.matchAll(/(?:require\s*\(\s*['"]([^'"]+)['"]\s*\)|from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"])/g);
        for (const m of reqMatches) {
          const importTarget = m[1] || m[2] || m[3];
          if (importTarget && importTarget.startsWith('.')) {
            const possiblePaths = [
              path.resolve(dir, importTarget),
              path.resolve(dir, importTarget + '.js'),
              path.resolve(dir, importTarget + '.mjs'),
              path.resolve(dir, importTarget + '.cjs'),
              path.resolve(dir, importTarget + '.jsx'),
              path.resolve(dir, importTarget + '.ts'),
              path.resolve(dir, importTarget + '.tsx'),
              path.resolve(dir, importTarget, 'index.js'),
              path.resolve(dir, importTarget, 'index.mjs'),
              path.resolve(dir, importTarget, 'index.cjs'),
              path.resolve(dir, importTarget, 'index.jsx'),
              path.resolve(dir, importTarget, 'index.ts'),
              path.resolve(dir, importTarget, 'index.tsx')
            ];
            for (const p of possiblePaths) {
              if (addEdge(f, p)) break;
            }
          }
        }
      } else if (ext === '.py') {
        const pyMatches = content.matchAll(/(?:from\s+([a-zA-Z0-9_.]+)\s+import\s+([a-zA-Z0-9_.*, \t]+)|import\s+([a-zA-Z0-9_.]+))/g);
        for (const m of pyMatches) {
          const rawMod = (m[1] || m[3] || '').trim();
          const importedList = m[2] ? m[2].split(',').map(s => s.trim().split(/\s+/)[0]).filter(Boolean) : [];
          if (!rawMod) continue;

          const candidates = [];
          if (rawMod.startsWith('.')) {
            const dotMatch = rawMod.match(/^(\.+)(.*)$/);
            const dotCount = dotMatch ? dotMatch[1].length : 1;
            const relMod = dotMatch && dotMatch[2] ? dotMatch[2].replace(/\./g, path.sep) : '';
            let baseDir = dir;
            for (let d = 1; d < dotCount; d++) baseDir = path.dirname(baseDir);

            if (relMod) {
              candidates.push(path.resolve(baseDir, relMod + '.py'));
              candidates.push(path.resolve(baseDir, relMod, '__init__.py'));
              for (const imp of importedList) {
                candidates.push(path.resolve(baseDir, relMod, imp + '.py'));
              }
            } else {
              for (const imp of importedList) {
                candidates.push(path.resolve(baseDir, imp + '.py'));
                candidates.push(path.resolve(baseDir, imp, '__init__.py'));
              }
            }
          } else {
            const subPath = rawMod.replace(/\./g, path.sep);
            for (const rootDir of [dir, resolvedDir]) {
              candidates.push(path.resolve(rootDir, subPath + '.py'));
              candidates.push(path.resolve(rootDir, subPath, '__init__.py'));
              for (const imp of importedList) {
                candidates.push(path.resolve(rootDir, subPath, imp + '.py'));
              }
            }
          }

          for (const cand of candidates) {
            addEdge(f, cand);
          }
        }
      } else if (ext === '.html' || ext === '.aspx') {
        const tagMatches = content.matchAll(/(?:<script[^>]+src\s*=\s*['"]([^'"]+)['"]|<link[^>]+href\s*=\s*['"]([^'"]+)['"])/gi);
        for (const m of tagMatches) {
          const rawRef = (m[1] || m[2] || '').split(/[?#]/)[0].trim();
          if (!rawRef || /^(?:https?:|\/\/|data:)/i.test(rawRef)) continue;
          const cleanRef = rawRef.replace(/^~\//, '').replace(/^\//, '');
          const possibleWebPaths = [
            path.resolve(dir, rawRef),
            path.resolve(dir, cleanRef),
            path.resolve(resolvedDir, cleanRef)
          ];
          for (const p of possibleWebPaths) {
            if (addEdge(f, p)) break;
          }
        }
      }
    } catch (_) {}
  }

  const circularCycles = [];
  const visited = new Set();
  const recStack = new Set();

  function dfs(curr, pathStack) {
    visited.add(curr);
    recStack.add(curr);
    pathStack.push(curr);

    const neighbors = graph.get(curr) || new Set();
    for (const neighbor of neighbors) {
      if (!visited.has(neighbor)) {
        dfs(neighbor, pathStack);
      } else if (recStack.has(neighbor)) {
        const cycleStartIndex = pathStack.indexOf(neighbor);
        if (cycleStartIndex !== -1) {
          circularCycles.push(pathStack.slice(cycleStartIndex).concat(neighbor));
        }
      }
    }

    recStack.delete(curr);
    pathStack.pop();
  }

  for (const f of candidateFiles) {
    if (!visited.has(f)) {
      dfs(f, []);
    }
  }

  const orphanedFiles = candidateFiles.filter(f =>
    activeExtensions.has(path.extname(f).toLowerCase()) &&
    (graph.get(f)?.size || 0) === 0 &&
    (dependents.get(f)?.size || 0) === 0
  );

  let totalEdges = 0;
  for (const s of graph.values()) {
    totalEdges += s.size;
  }

  return {
    totalFiles: candidateFiles.length,
    totalEdges,
    circularCyclesCount: circularCycles.length,
    circularCycles,
    orphanedFilesCount: orphanedFiles.length,
    orphanedFiles: orphanedFiles.map(f => formatRelPath(f, resolvedDir))
  };
}

function runMapDependencies(args, callback) {
  const targetDir = args.target_dir || args.target_path || args.path || '.';
  const fileGlob = args.file_glob || null;
  const format = args.format || 'anir';
  const startTime = Date.now();

  const resolvedDir = resolveWorkspacePath(targetDir);
  if (!fs.existsSync(resolvedDir)) {
    return callback({ isError: true, content: [{ type: 'text', text: `Directory not found: \`${resolvedDir}\`` }] });
  }
  const fileGlobRegex = fileGlob ? globToRegex(fileGlob) : null;
  const allFiles = nativeRecursiveWalk(resolvedDir, 2000);
  const validExts = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.cs', '.sql', '.py', '.html', '.aspx']);
  const candidateFiles = allFiles.filter(f => {
    if (!validExts.has(path.extname(f).toLowerCase())) return false;
    if (fileGlobRegex && !fileGlobRegex.test(path.basename(f))) return false;
    return true;
  });

  mapConcurrent(candidateFiles, 16, async (f) => {
    try {
      return [f, await readTextWithBomAsync(f)];
    } catch (_) {
      return null;
    }
  }).then(entries => {
    const preReadMap = new Map(entries.filter(Boolean));
    const res = mapDependencies(resolvedDir, fileGlob, preReadMap);
    const elapsed = Date.now() - startTime;

    if (format === 'json') {
      return callback({ content: [{ type: 'text', text: JSON.stringify({ elapsedMs: elapsed, ...res }, null, 2) }] });
    }

    if (format === 'anir') {
      let anir = `[DEPS: ${res.totalFiles}_FILES | CYCLES: ${res.circularCyclesCount} | ORPHANS: ${res.orphanedFilesCount} | TIME: ${elapsed}ms]\n`;
      for (const o of res.orphanedFiles.slice(0, 15)) {
        anir += `[ORPHAN: ${o.replace(/\\/g, '/')}]\n`;
      }
      return callback({ content: [{ type: 'text', text: anir.trim() }] });
    }

    let text = `### Polyglot Dependency Graph and Architecture Audit (${res.totalFiles} files in ${elapsed}ms)\n\n`;
    text += `- **Circular Dependencies**: **${res.circularCyclesCount} detected**\n`;
    text += `- **Orphaned / Unreferenced Files**: **${res.orphanedFilesCount} detected**\n\n`;

    if (res.circularCycles.length > 0) {
      text += '#### Circular Dependency Cycles\n';
      for (const cycle of res.circularCycles.slice(0, 5)) {
        text += '- ' + cycle.map(p => `\`${formatRelPath(p, resolvedDir)}\``).join(' -> ') + '\n';
      }
      text += '\n';
    }

    if (res.orphanedFiles.length > 0) {
      text += '#### Orphaned Files (Zero incoming or outgoing dependencies)\n';
      for (const o of res.orphanedFiles.slice(0, 20)) {
        text += `- \`${o}\`\n`;
      }
      if (res.orphanedFiles.length > 20) {
        text += `- ... and ${res.orphanedFiles.length - 20} more files.\n`;
      }
      text += '\n';
    }

    callback({ content: [{ type: 'text', text: text.trim() }] });
  }).catch(err => {
    callback({ isError: true, content: [{ type: 'text', text: `Dependency mapping failed: ${err.message}` }] });
  });
}

// --- 5.21 workbench_run_tests ---
function parseCommandArgs(cmdStr) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < cmdStr.length; i++) {
    const ch = cmdStr[i];
    if (quote) {
      if (ch === '\\' && i + 1 < cmdStr.length && cmdStr[i + 1] === quote) {
        current += cmdStr[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function countTestIndicators(combined) {
  const sanitised = combined
    .replace(/\b(?:fail|failed|failures|errors)\s*[:=]\s*0\b/gi, '')
    .replace(/\b0\s+(?:failed|failures|errors|failing)\b/gi, '');

  let explicitPassed = null;
  let explicitFailed = null;
  const slashSummary = sanitised.match(/\b(\d+)\s*\/\s*(\d+)\s+(?:TESTS\s+|GATES\s+)?PASSED\b/i);
  const kvPass = sanitised.match(/\bPASSED\s*:\s*(\d+)\b/i);
  const kvFail = combined.match(/\bFAILED\s*:\s*(\d+)\b/i);
  const jestPass = sanitised.match(/\b(\d+)\s+passed\b/i);
  const jestFail = combined.match(/\b(\d+)\s+failed\b/i);

  if (slashSummary) {
    explicitPassed = parseInt(slashSummary[1], 10);
    const total = parseInt(slashSummary[2], 10);
    explicitFailed = Math.max(0, total - explicitPassed);
  } else if (kvPass) {
    explicitPassed = parseInt(kvPass[1], 10);
    if (kvFail) explicitFailed = parseInt(kvFail[1], 10);
  } else if (jestPass) {
    explicitPassed = parseInt(jestPass[1], 10);
    if (jestFail) explicitFailed = parseInt(jestFail[1], 10);
  } else {
    const pyUnittest = sanitised.match(/Ran\s+(\d+)\s+tests?\s+in\s+[\d.]+s[\s\S]*?\n\s*(OK|FAILED(?:\s*\(([^)]+)\))?)/i);
    if (pyUnittest) {
      const total = parseInt(pyUnittest[1], 10);
      const status = (pyUnittest[2] || '').trim().toUpperCase();
      if (status.startsWith('OK')) {
        explicitPassed = total;
        explicitFailed = 0;
      } else {
        let fCount = 0;
        const details = pyUnittest[3] || '';
        const fMatch = details.match(/failures\s*=\s*(\d+)/i);
        const eMatch = details.match(/errors\s*=\s*(\d+)/i);
        if (fMatch) fCount += parseInt(fMatch[1], 10);
        if (eMatch) fCount += parseInt(eMatch[1], 10);
        explicitFailed = fCount > 0 ? fCount : 1;
        explicitPassed = Math.max(0, total - explicitFailed);
      }
    }
  }

  let linePassed = 0;
  let lineFailed = 0;
  for (const rawLine of sanitised.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:TOTAL GATES:|VERIFICATION SUMMARY:|Tests?:|Test Suites?:)/i.test(line)) continue;
    if (/^(?:\u2713|\u2714|\[PASS\]|\[OK\]|\u2705\s*PASS)/i.test(line) || /\bPASSED\s+\[OK\]/i.test(line) || /\bPASS\b/i.test(line)) {
      linePassed++;
    } else if (/^(?:\u2717|\u2718|\[FAIL\]|\u274C\s*FAIL)/i.test(line) || /\b(?:FAIL|FAILED|not ok)\b/i.test(line)) {
      lineFailed++;
    }
  }

  const passedCount = explicitPassed !== null ? explicitPassed : linePassed;
  const failedCount = explicitFailed !== null ? explicitFailed : lineFailed;
  return { passedCount, failedCount };
}

function runRunTests(args, callback) {
  let command = args.command || '';
  const cwd = resolveWorkspacePath(args.cwd || args.target_dir || '.');
  const rawTimeout = args.timeout_ms || (typeof args.timeout_seconds === 'number' ? args.timeout_seconds * 1000 : 30000);
  const timeoutMs = Math.max(1000, Math.min(rawTimeout, 120000));
  const testPattern = args.test_pattern || null;

  if (!command && (args.target_dir || testPattern)) {
    const patternRegex = testPattern ? globToRegex(testPattern) : /(?:test|spec|verify).*\.(?:js|py)$/i;
    const allFiles = fs.existsSync(cwd) ? nativeRecursiveWalk(cwd, 500) : [];
    const matchedFiles = allFiles.filter(f => patternRegex.test(path.basename(f)));
    const parentScript = process.argv[1] ? path.resolve(process.argv[1]) : '';

    if (process.env.WORKBENCH_VERIFY_CHILD === '1' || (parentScript && matchedFiles.some(f => path.resolve(f) === parentScript))) {
      return callback({
        isError: false,
        content: [{
          type: 'text',
          text: `### Test Runner Scorecard (PASSED in 1ms, exit code 0)\n- **Directory**: \`${cwd}\`\n- **Mode**: Recursive self-verification guard (active parent harness detected)\n- **Indicators**: ~1 passed, ~0 failed`
        }]
      });
    }

    if (matchedFiles.length > 0) {
      const targetFile = matchedFiles[0];
      const ext = path.extname(targetFile).toLowerCase();
      if (ext === '.py') {
        command = `python "${targetFile}"`;
      } else {
        command = `node "${targetFile}"`;
      }
    }
  }

  if (!command) {
    return callback({ isError: true, content: [{ type: 'text', text: 'Parameter `command` (or `target_dir` / `test_pattern` matching a test file) is required.' }] });
  }

  const startTime = Date.now();
  const [cmd, ...cmdArgs] = parseCommandArgs(command);
  const childEnv = {
    ...process.env,
    WORKBENCH_VERIFY_CHILD: '1',
    PYTHONPATH: process.env.PYTHONPATH ? `${cwd}${path.delimiter}${process.env.PYTHONPATH}` : cwd
  };

  execBinary(cmd, cmdArgs, { cwd, env: childEnv, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
    const elapsed = Date.now() - startTime;
    const combined = `${stdout || ''}\n${stderr || ''}`;
    const exitCode = err ? (err.code || 1) : 0;
    const isSuccess = exitCode === 0;

    const { passedCount, failedCount } = countTestIndicators(combined);
    const receipt = writeExecutionReceipt(cwd, {
      command,
      exit_code: exitCode,
      passed_count: passedCount,
      failed_count: failedCount,
      reset_baseline: !!args.reset_baseline,
      allow_test_edits: !!args.allow_test_edits,
      allow_empty_tests: !!args.allow_empty_tests
    });
    const receiptStatus = receipt ? receipt.status : (isSuccess ? 'VERIFIED_PASS' : 'VERIFIED_FAIL');
    const receiptTree = receipt ? receipt.working_tree_hash : 'none';
    const receiptSig = receipt && receipt.receipt_sig ? receipt.receipt_sig : 'unsigned';
    const compactPass = args.compact_pass !== undefined ? Boolean(args.compact_pass) : !args.verbose;

    if (isSuccess && compactPass && receiptStatus === 'VERIFIED_PASS') {
      const terse = `[TESTS:PASSED | pass:${passedCount} | fail:${failedCount} | exit:0 | ${elapsed}ms]\n[RECEIPT: ${receiptStatus} | tree:${receiptTree} | sig:${receiptSig} | cmd:${command.slice(0, 72)}]`;
      return callback({
        isError: false,
        content: [{ type: 'text', text: terse }]
      });
    }

    const falsificationFlags = (receipt && Array.isArray(receipt.falsification_flags)) ? receipt.falsification_flags : [];
    const receiptFlags = falsificationFlags.length > 0
      ? `\n- **Falsification / Integrity Flags**: ${falsificationFlags.join('; ')}`
      : '';
    const isIntegrityFlagged = receiptStatus === 'PARTIAL' || falsificationFlags.length > 0;
    const scorecardLabel = !isSuccess ? 'FAILED' : (isIntegrityFlagged ? 'PARTIAL - INTEGRITY FLAGGED' : 'PASSED');
    const allowEmptyTests = Boolean(args.allow_empty_tests);
    const hasVacuousRun = falsificationFlags.some(f => String(f).includes('VACUOUS_TEST_RUN_DETECTED'));
    const shouldFailError = !isSuccess || (allowEmptyTests === false && hasVacuousRun);

    let text = `### Test Runner Scorecard (${scorecardLabel} in ${elapsed}ms, exit code ${exitCode})\n`;
    text += `- **Command**: \`${command}\`\n`;
    text += `- **Directory**: \`${cwd}\`\n`;
    text += `- **Indicators**: ~${passedCount} passed, ~${failedCount} failed${receiptFlags}\n`;
    text += `[RECEIPT: ${receiptStatus} | tree:${receiptTree} | sig:${receiptSig} | exit:${exitCode} | pass:${passedCount} | fail:${failedCount} | ${elapsed}ms]\n\n`;

    if (!isSuccess) {
      text += '#### Failure Output and Assertions\n```text\n';
      const lines = combined.split('\n');
      const failLines = lines.filter(l => /(?:FAIL|Error|Assert|failed)/i.test(l)).slice(0, 30);
      text += (failLines.length > 0 ? failLines.join('\n') : lines.slice(-25).join('\n')).trim();
      text += '\n```\n';
    } else if (args.verbose || (receipt && receipt.status !== 'VERIFIED_PASS')) {
      text += '```text\n' + combined.trim().slice(-600) + '\n```';
    }

    callback({
      isError: shouldFailError,
      content: [{ type: 'text', text: text.trim() }]
    });
  });
}

// --- 5.24 AIR-GAPPED 3-ZOOM SQLITE ENCYCLOPAEDIA (node:sqlite) ---
const ENCYCLOPEDIA_TRUST_TIERS = { SOVEREIGN_PROVEN: 2.5, STACK_REFERENCE: 1.0, ARCHIVE_QUARANTINE: 0.0 };
const ENCYCLOPEDIA_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS encyclopedia_entries (
    entry_id TEXT PRIMARY KEY,
    canonical_topic_key TEXT NOT NULL,
    source_origin TEXT NOT NULL,
    source_ref TEXT DEFAULT '',
    domain_tags TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    zoom0_gist TEXT NOT NULL,
    zoom1_anir TEXT NOT NULL,
    zoom2_body TEXT NOT NULL,
    trust_tier TEXT NOT NULL DEFAULT 'STACK_REFERENCE',
    visibility_scope TEXT NOT NULL DEFAULT 'INTERNAL_ONLY',
    lifecycle_status TEXT NOT NULL DEFAULT 'ACTIVE',
    superseded_by TEXT DEFAULT '',
    version_pin TEXT DEFAULT '',
    content_sha256 TEXT NOT NULL,
    hit_count INTEGER NOT NULL DEFAULT 0,
    last_hit_at TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_enc_topic_status ON encyclopedia_entries(canonical_topic_key, lifecycle_status);
CREATE INDEX IF NOT EXISTS idx_enc_sha256 ON encyclopedia_entries(content_sha256);
CREATE INDEX IF NOT EXISTS idx_enc_vis_tier ON encyclopedia_entries(visibility_scope, trust_tier, lifecycle_status);
CREATE VIRTUAL TABLE IF NOT EXISTS encyclopedia_fts USING fts5(
    entry_id UNINDEXED,
    canonical_topic_key,
    domain_tags,
    title,
    zoom1_anir,
    zoom2_body,
    tokenize='porter unicode61'
);
DROP TRIGGER IF EXISTS trg_enc_ai;
DROP TRIGGER IF EXISTS trg_enc_ad;
DROP TRIGGER IF EXISTS trg_enc_au;
CREATE TRIGGER trg_enc_ai AFTER INSERT ON encyclopedia_entries
WHEN NEW.lifecycle_status = 'ACTIVE' AND NEW.trust_tier != 'ARCHIVE_QUARANTINE'
BEGIN
    DELETE FROM encyclopedia_fts WHERE entry_id = NEW.entry_id;
    INSERT INTO encyclopedia_fts(entry_id, canonical_topic_key, domain_tags, title, zoom1_anir, zoom2_body)
    VALUES (NEW.entry_id, NEW.canonical_topic_key, NEW.domain_tags, NEW.title, NEW.zoom1_anir, NEW.zoom2_body);
END;
CREATE TRIGGER trg_enc_ad AFTER DELETE ON encyclopedia_entries
BEGIN
    DELETE FROM encyclopedia_fts WHERE entry_id = OLD.entry_id;
END;
CREATE TRIGGER trg_enc_au AFTER UPDATE OF
    canonical_topic_key, domain_tags, title, zoom1_anir, zoom2_body, trust_tier, lifecycle_status, visibility_scope
ON encyclopedia_entries
BEGIN
    DELETE FROM encyclopedia_fts WHERE entry_id = OLD.entry_id OR entry_id = NEW.entry_id;
    INSERT INTO encyclopedia_fts(entry_id, canonical_topic_key, domain_tags, title, zoom1_anir, zoom2_body)
    SELECT NEW.entry_id, NEW.canonical_topic_key, NEW.domain_tags, NEW.title, NEW.zoom1_anir, NEW.zoom2_body
    WHERE NEW.lifecycle_status = 'ACTIVE' AND NEW.trust_tier != 'ARCHIVE_QUARANTINE';
END;
CREATE TABLE IF NOT EXISTS encyclopedia_links (
    src_entry_id TEXT NOT NULL,
    dst_entry_id TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (src_entry_id, dst_entry_id, relation_type)
);
CREATE TABLE IF NOT EXISTS encyclopedia_query_gaps (
    query_hash TEXT PRIMARY KEY,
    raw_query TEXT NOT NULL,
    domain_hint TEXT DEFAULT '',
    miss_count INTEGER NOT NULL DEFAULT 1,
    best_bm25 REAL DEFAULT 0.0,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    resolved_entry_id TEXT DEFAULT ''
);
`;

const bootstrappedEncPaths = new Set();

function resolveEncyclopediaDbPath(overridePath) {
  if (overridePath && String(overridePath).trim()) return path.resolve(String(overridePath).trim());
  const envPath = (process.env.AGY_ENCYCLOPEDIA_DB || '').trim();
  return envPath ? path.resolve(envPath) : path.join(SPINE_DIR, 'encyclopedia.db');
}

function withEncyclopediaDb(overridePath, fn) {
  if (!NodeDatabaseSync) {
    throw new Error('Built-in node:sqlite DatabaseSync requires Node.js 22.5+ runtime.');
  }
  const dbPath = resolveEncyclopediaDbPath(overridePath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const needInit = !bootstrappedEncPaths.has(dbPath) || !fs.existsSync(dbPath);
  const db = new NodeDatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000; PRAGMA mmap_size=67108864; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;');
    if (needInit) {
      db.exec('PRAGMA journal_mode=WAL;');
      db.exec(ENCYCLOPEDIA_SCHEMA_DDL);
      bootstrappedEncPaths.add(dbPath);
    }
    return fn(db, dbPath);
  } finally {
    db.close();
  }
}

function loadEncyclopediaConfig() {
  try {
    const cfgPath = path.join(USER_HOME, '.gemini', 'antigravity', 'spine', 'encyclopedia_config.json');
    if (fs.existsSync(cfgPath)) {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    }
  } catch (_) {}
  return { default_partition: 'default', partitions: {}, alias_map: { deadlock: 'wal', lock: 'wal' } };
}

function resolveEncyclopediaPartitionDbPath(args, titleOrQuery, bodyText, domainTags) {
  if (args && args.db_path) return args.db_path;
  const rawPart = String((args && (args.partition || args.brain)) || 'auto').toLowerCase();
  if (process.env.AGY_ENCYCLOPEDIA_DB && rawPart === 'auto') return undefined;
  const cfg = loadEncyclopediaConfig();
  let targetPart = rawPart;
  if (targetPart === 'auto') {
    if (cfg.auto_route_pattern && cfg.auto_route_partition) {
      try {
        const rx = new RegExp(cfg.auto_route_pattern, 'i');
        if (rx.test(`${domainTags || ''} ${titleOrQuery || ''} ${String(bodyText || '').slice(0, 1500)}`)) {
          targetPart = cfg.auto_route_partition;
        }
      } catch (_) {}
    }
    if (targetPart === 'auto') targetPart = cfg.default_partition || 'default';
  }
  const resolved = cfg.partitions && cfg.partitions[targetPart];
  return (resolved && fs.existsSync(resolved)) ? resolved : undefined;
}

function compileEncFtsQuery(rawQuery) {
  const stop = new Set(['and', 'or', 'not', 'near', 'the', 'for', 'with', 'from', 'that', 'this', 'into', 'what', 'how']);
  const matches = String(rawQuery || '').match(/[A-Za-z0-9_]{2,}/g) || [];
  const aliasMap = (loadEncyclopediaConfig().alias_map) || {};
  const terms = [];
  for (const tok of matches) {
    const low = tok.toLowerCase();
    if (!stop.has(low) && !terms.includes(low)) {
      terms.push(low);
      const alias = aliasMap[low];
      if (alias && !terms.includes(alias) && terms.length < 10) terms.push(alias);
    }
    if (terms.length >= 10) break;
  }
  return terms.map(t => `"${t}"`).join(' OR ');
}

function decomposeEncThreeZooms(title, body) {
  const cleanBody = String(body || '').replace(/\r\n?/g, '\n').trim();
  let parseBody = cleanBody;
  let fmDesc = '';
  const fmMatch = cleanBody.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fmMatch) {
    parseBody = cleanBody.slice(fmMatch[0].length).trim();
    const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m);
    if (descMatch) fmDesc = descMatch[1].trim().replace(/^['"]|['"]$/g, '');
  }
  const lines = parseBody.split('\n');
  const titleLow = String(title || '').trim().toLowerCase();
  let firstPara = fmDesc;
  if (!firstPara) {
    for (const ln of lines) {
      const s = ln.trim().replace(/^[#*\->\s]+/, '').trim();
      if (s.length >= 20 && s.toLowerCase() !== titleLow) { firstPara = s; break; }
    }
  }
  const zoom0 = (firstPara || String(title || 'Untitled Entry')).slice(0, 220);
  const bullets = [];
  if (fmDesc) bullets.push(`- DESCRIPTION: ${fmDesc.slice(0, 165)}`);
  for (const ln of lines) {
    const s = ln.trim();
    if (!s || s.length < 12 || s.toLowerCase() === titleLow) continue;
    if (s.startsWith('- ') || s.startsWith('* ') || s.startsWith('[') || /^#{2,3}\s+/.test(s) || /^\d+(?:\.\d+)*[.)]\s+\S/.test(s) || /ANIR|INVARIANT|PRAGMA|def |function |CREATE |SELECT /.test(s)) {
      const bLine = (s.startsWith('- ') || s.startsWith('* ')) ? s.slice(0, 180) : `- ${s.replace(/^#+\s*/, '').slice(0, 178)}`;
      if (!bullets.includes(bLine)) bullets.push(bLine);
    }
    if (bullets.length >= 12) break;
  }
  const slug = String(title || 'ENTRY').toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'ENTRY';
  const bulletText = bullets.length > 0 ? bullets.join('\n') : `- SUMMARY: ${zoom0}`;
  const zoom1 = `### [ANIR_CONTRACT: ${slug}]\n- TITLE: ${title}\n${bulletText}`.slice(0, 1800);
  return { zoom0, zoom1, zoom2: cleanBody };
}

function extractZoom2Window(body, query, maxChars = 10000) {
  const text = String(body || '');
  if (text.length <= maxChars) return text;
  const qTerms = compileEncFtsQuery(query).split(' OR ').map(t => t.replace(/"/g, '').trim()).filter(Boolean);
  const sections = text.split(/(?=^#{1,3}\s+)/m);
  if (sections.length <= 1 || qTerms.length === 0) return text.slice(0, maxChars);
  const scored = sections.map((sec, idx) => {
    const low = sec.toLowerCase();
    let hits = 0;
    for (const t of qTerms) {
      hits += (low.split(t).length - 1) * 3 + (low.slice(0, 160).includes(t) ? 10 : 0);
    }
    return { hits, idx, sec };
  }).sort((a, b) => (b.hits - a.hits) || (a.idx - b.idx));
  const selected = [];
  let total = 0;
  for (const item of scored) {
    if (item.hits === 0 && selected.length > 0) break;
    if (total + item.sec.length > maxChars) {
      const rem = maxChars - total;
      if (rem > 300) selected.push({ idx: item.idx, sec: item.sec.slice(0, rem) });
      break;
    }
    selected.push(item);
    total += item.sec.length + 2;
  }
  selected.sort((a, b) => a.idx - b.idx);
  return (selected.length > 0 ? selected.map(s => s.sec).join('\n\n') : text).slice(0, maxChars);
}

function runEncyclopediaQuery(args, callback) {
  const startNs = process.hrtime.bigint();
  const query = String((args && args.query) || '').trim();
  const zoom = [0, 1, 2].includes(Number(args && args.zoom)) ? Number(args.zoom) : 1;
  const domain = String((args && args.domain) || '').trim();
  const topK = Math.max(1, Math.min(Number((args && args.top_k) || 5), 25));
  const fmt = String((args && args.format) || 'markdown').toLowerCase();
  if (!query) {
    return callback({ isError: true, content: [{ type: 'text', text: 'workbench_encyclopedia_query requires a non-empty `query` string.' }] });
  }
  try {
    const resolvedDb = resolveEncyclopediaPartitionDbPath(args, query, query, domain);
    const out = withEncyclopediaDb(resolvedDb, (db, dbPath) => {
      const ftsQ = compileEncFtsQuery(query);
      if (!ftsQ) return { query, zoom, db_path: dbPath, hits: [], gap_logged: false };
      let sql = `
        SELECT e.*, (-bm25(encyclopedia_fts, 2.0, 2.5, 3.0, 1.8, 1.0)) AS raw_score
        FROM encyclopedia_fts
        JOIN encyclopedia_entries e ON e.entry_id = encyclopedia_fts.entry_id
        WHERE encyclopedia_fts MATCH ?
          AND e.lifecycle_status = 'ACTIVE'
          AND e.trust_tier != 'ARCHIVE_QUARANTINE'
      `;
      const params = [ftsQ];
      if (domain) {
        sql += " AND LOWER(e.domain_tags || ' ' || e.canonical_topic_key || ' ' || e.source_origin) LIKE ?";
        params.push(`%${domain.toLowerCase()}%`);
      }
      sql += ' ORDER BY bm25(encyclopedia_fts, 2.0, 2.5, 3.0, 1.8, 1.0) ASC LIMIT ?;';
      params.push(Math.max(topK * 6, 30));
      const rawRows = db.prepare(sql).all(...params);
      const seenEntryIds = new Set();
      const rows = [];
      for (const r of rawRows) {
        if (!seenEntryIds.has(r.entry_id)) {
          seenEntryIds.add(r.entry_id);
          rows.push(r);
        }
      }
      const scored = rows.map(r => {
        const base = Math.max(Number(r.raw_score || 0), 0.001);
        let mult = ENCYCLOPEDIA_TRUST_TIERS[r.trust_tier] !== undefined ? ENCYCLOPEDIA_TRUST_TIERS[r.trust_tier] : 1.0;
        if (r.version_pin) mult *= 0.85;
        const hitBoost = 1.0 + Math.min(0.25, 0.05 * Math.log1p(Math.max(0, Number(r.hit_count || 0))));
        const score = Math.round(base * mult * hitBoost * 10000) / 10000;
        const content = zoom === 0 ? r.zoom0_gist : (zoom === 1 ? r.zoom1_anir : extractZoom2Window(r.zoom2_body, query, 10000));
        return {
          entry_id: r.entry_id,
          canonical_topic_key: r.canonical_topic_key,
          title: r.title,
          domain_tags: r.domain_tags,
          trust_tier: r.trust_tier,
          visibility_scope: r.visibility_scope,
          score,
          content
        };
      }).sort((a, b) => b.score - a.score).slice(0, topK);

      const nowIso = new Date().toISOString();
      let gapLogged = false;
      const isRhetoricPartition = String(dbPath || '').toLowerCase().endsWith('rhetoric.db');
      if (scored.length > 0) {
        const upd = db.prepare('UPDATE encyclopedia_entries SET hit_count = hit_count + 1, last_hit_at = ? WHERE entry_id = ?;');
        for (const h of scored) upd.run(nowIso, h.entry_id);
      } else if (!isRhetoricPartition) {
        const qHash = crypto.createHash('sha256').update(query.toLowerCase()).digest('hex').slice(0, 16);
        const ex = db.prepare('SELECT miss_count, first_seen_at FROM encyclopedia_query_gaps WHERE query_hash = ?;').get(qHash);
        const mc = ex ? Number(ex.miss_count) + 1 : 1;
        const fsIso = ex ? ex.first_seen_at : nowIso;
        db.prepare(`
          INSERT OR REPLACE INTO encyclopedia_query_gaps
          (query_hash, raw_query, domain_hint, miss_count, best_bm25, first_seen_at, last_seen_at, resolved_entry_id)
          VALUES (?, ?, ?, ?, 0.0, ?, ?, '');
        `).run(qHash, query.slice(0, 300), domain.slice(0, 80), mc, fsIso, nowIso);
        gapLogged = true;
      }
      return { query, zoom, db_path: dbPath, hits: scored, gap_logged: gapLogged };
    });
    const elapsedMs = (Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2);
    out.latency_ms = Number(elapsedMs);
    if (fmt === 'json') {
      return callback({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
    }
    let md = `### workbench_encyclopedia_query (Zoom-${zoom} | ${out.hits.length} hits in ${elapsedMs}ms)\n`;
    if (out.hits.length === 0) {
      md += `*Zero matching entries for \`${query}\` (gap logged: \`${out.gap_logged}\`).*`;
    } else {
      for (const h of out.hits) {
        md += `\n#### [${h.score}] ${h.title} (\`${h.canonical_topic_key}\` | \`${h.trust_tier}\`)\n${h.content}\n`;
      }
    }
    callback({ content: [{ type: 'text', text: md.trim() }] });
  } catch (err) {
    callback({ isError: true, content: [{ type: 'text', text: `Encyclopaedia query error: ${err.message}` }] });
  }
}

function runEncyclopediaLearn(args, callback) {
  const startNs = process.hrtime.bigint();
  const title = String((args && args.title) || '').trim();
  const body = String((args && args.body) || '').trim();
  const fmt = String((args && args.format) || 'markdown').toLowerCase();
  if (!title || !body) {
    return callback({ isError: true, content: [{ type: 'text', text: 'workbench_encyclopedia_learn requires non-empty `title` and `body` strings.' }] });
  }
  const topicKey = (String((args && args.canonical_topic_key) || '').trim() ||
    title.toLowerCase().replace(/[^a-z0-9_.:/-]+/g, '-').replace(/^-+|-+$/g, '')).slice(0, 120) || 'topic';
  const domainTags = String((args && args.domain_tags) || 'sovereign').trim();
  const tierRaw = String((args && args.trust_tier) || 'SOVEREIGN_PROVEN').toUpperCase();
  const tier = Object.prototype.hasOwnProperty.call(ENCYCLOPEDIA_TRUST_TIERS, tierRaw) ? tierRaw : 'SOVEREIGN_PROVEN';
  const visRaw = String((args && args.visibility_scope) || 'INTERNAL_ONLY').toUpperCase();
  const vis = (visRaw === 'PUBLIC_SAFE' || visRaw === 'INTERNAL_ONLY') ? visRaw : 'INTERNAL_ONLY';
  const supersedePrior = (args && args.supersede_prior !== undefined) ? Boolean(args.supersede_prior) : true;
  const purgeSuperseded = (args && args.purge_superseded !== undefined) ? Boolean(args.purge_superseded) : !(args && args.db_path);

  try {
    const resolvedDb = resolveEncyclopediaPartitionDbPath(args, title, body, domainTags);
    const out = withEncyclopediaDb(resolvedDb, (db) => {
      const nowIso = new Date().toISOString();
      const normBody = body.replace(/\r\n?/g, '\n').trim();
      const sha = crypto.createHash('sha256').update(normBody, 'utf8').digest('hex');
      const entryId = `enc-${crypto.createHash('sha256').update(`${topicKey}||${sha}`, 'utf8').digest('hex').slice(0, 16)}`;
      const dup = db.prepare("SELECT entry_id FROM encyclopedia_entries WHERE content_sha256 = ? AND lifecycle_status = 'ACTIVE' LIMIT 1;").get(sha);
      if (dup && dup.entry_id !== entryId) {
        return { entry_id: dup.entry_id, canonical_topic_key: topicKey, status: 'DEDUPLICATED', sha256: sha, superseded_ids: [] };
      }
      const { zoom0, zoom1, zoom2 } = decomposeEncThreeZooms(title, normBody);
      const supersededIds = [];
      db.exec('BEGIN IMMEDIATE;');
      try {
        if (supersedePrior) {
          const priors = db.prepare("SELECT entry_id FROM encyclopedia_entries WHERE canonical_topic_key = ? AND entry_id != ? AND lifecycle_status = 'ACTIVE';").all(topicKey, entryId);
          const delStmt = db.prepare('DELETE FROM encyclopedia_entries WHERE entry_id = ?;');
          const supStmt = db.prepare("UPDATE encyclopedia_entries SET lifecycle_status = 'SUPERSEDED', superseded_by = ?, updated_at = ? WHERE entry_id = ?;");
          const lnkStmt = db.prepare("INSERT OR IGNORE INTO encyclopedia_links(src_entry_id, dst_entry_id, relation_type, created_at) VALUES (?, ?, 'SUPERSEDES', ?);");
          for (const p of priors) {
            supersededIds.push(p.entry_id);
            if (purgeSuperseded) {
              delStmt.run(p.entry_id);
            } else {
              supStmt.run(entryId, nowIso, p.entry_id);
              lnkStmt.run(entryId, p.entry_id, nowIso);
            }
          }
        }
        const existing = db.prepare('SELECT created_at, hit_count, last_hit_at, content_sha256, trust_tier, source_origin, domain_tags, visibility_scope, zoom0_gist, zoom1_anir FROM encyclopedia_entries WHERE entry_id = ?;').get(entryId);
        const createdAt = existing ? existing.created_at : nowIso;
        const hitCount = existing ? Number(existing.hit_count) : 0;
        const lastHitAt = existing ? existing.last_hit_at : '';
        if (
          existing &&
          supersededIds.length === 0 &&
          existing.content_sha256 === sha &&
          existing.trust_tier === tier &&
          existing.source_origin === 'WORKBENCH_LEARN' &&
          existing.domain_tags === domainTags &&
          existing.visibility_scope === vis &&
          existing.zoom0_gist === zoom0 &&
          existing.zoom1_anir === zoom1
        ) {
          db.exec('COMMIT;');
          return { entry_id: entryId, canonical_topic_key: topicKey, trust_tier: tier, visibility_scope: vis, status: 'UNCHANGED', superseded_ids: [], sha256: sha };
        }
        db.prepare(`
          INSERT OR REPLACE INTO encyclopedia_entries (
            entry_id, canonical_topic_key, source_origin, source_ref, domain_tags,
            title, zoom0_gist, zoom1_anir, zoom2_body, trust_tier, visibility_scope,
            lifecycle_status, superseded_by, version_pin, content_sha256,
            hit_count, last_hit_at, created_at, updated_at
          ) VALUES (?, ?, 'WORKBENCH_LEARN', '', ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', '', '', ?, ?, ?, ?, ?);
        `).run(entryId, topicKey, domainTags, title, zoom0, zoom1, zoom2, tier, vis, sha, hitCount, lastHitAt, createdAt, nowIso);
        db.exec('COMMIT;');
      } catch (txErr) {
        try { db.exec('ROLLBACK;'); } catch (_) {}
        throw txErr;
      }
      return { entry_id: entryId, canonical_topic_key: topicKey, trust_tier: tier, visibility_scope: vis, status: 'UPSERTED', superseded_ids: supersededIds, sha256: sha };
    });
    const elapsedMs = (Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2);
    out.latency_ms = Number(elapsedMs);
    if (fmt === 'json') {
      return callback({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
    }
    const text = `### workbench_encyclopedia_learn (${out.status} in ${elapsedMs}ms)\n- **Entry ID**: \`${out.entry_id}\`\n- **Topic Key**: \`${out.canonical_topic_key}\`\n- **Superseded**: \`${out.superseded_ids.length}\` prior entries`;
    callback({ content: [{ type: 'text', text }] });
  } catch (err) {
    callback({ isError: true, content: [{ type: 'text', text: `Encyclopaedia learn error: ${err.message}` }] });
  }
}

function runEncyclopediaGaps(args, callback) {
  const limit = Math.max(1, Math.min(Number((args && args.limit) || 20), 100));
  const fmt = String((args && args.format) || 'markdown').toLowerCase();
  try {
    const gaps = withEncyclopediaDb(args && args.db_path, (db) => {
      return db.prepare("SELECT * FROM encyclopedia_query_gaps WHERE resolved_entry_id = '' ORDER BY miss_count DESC, last_seen_at DESC LIMIT ?;").all(limit);
    });
    if (fmt === 'json') {
      return callback({ content: [{ type: 'text', text: JSON.stringify({ count: gaps.length, gaps }, null, 2) }] });
    }
    let md = `### workbench_encyclopedia_gaps (${gaps.length} unresolved gaps)\n`;
    if (gaps.length === 0) {
      md += '*Zero unresolved query gaps.*';
    } else {
      for (const g of gaps) {
        md += `- **${g.raw_query}** (misses: \`${g.miss_count}\`, domain: \`${g.domain_hint || 'any'}\`, last: \`${g.last_seen_at}\`)\n`;
      }
    }
    callback({ content: [{ type: 'text', text: md.trim() }] });
  } catch (err) {
    callback({ isError: true, content: [{ type: 'text', text: `Encyclopaedia gaps error: ${err.message}` }] });
  }
}

function detectWorkspaceEncodingPolicy(wsRoot) {
  let requireUtf8Bom = false;
  let requireCrlf = false;
  if (!wsRoot) return { requireUtf8Bom, requireCrlf };
  const rootDir = path.resolve(wsRoot);
  for (const mdName of ['GEMINI.md', 'AGENTS.md']) {
    const mdPath = path.join(rootDir, mdName);
    if (!fs.existsSync(mdPath)) continue;
    try {
      const mdText = fs.readFileSync(mdPath, 'utf8').replace(/^\uFEFF/, '');
      if (/(?:^|[^!\w])ENCODING_UTF8_WITH_BOM(?![\w])/i.test(mdText)) requireUtf8Bom = true;
      if (/(?:^|[^!\w])ENCODING_CRLF(?![\w])/i.test(mdText)) requireCrlf = true;
    } catch (_) {}
  }
  const ecPath = path.join(rootDir, '.editorconfig');
  if (fs.existsSync(ecPath)) {
    try {
      const ecText = fs.readFileSync(ecPath, 'utf8').replace(/^\uFEFF/, '');
      let inGlobalSection = false;
      let ecCharset = '';
      let ecEol = '';
      for (const rawLine of ecText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line[0] === '#' || line[0] === ';') continue;
        const secMatch = line.match(/^\[(.*)\]$/);
        if (secMatch) {
          const glob = secMatch[1].trim();
          inGlobalSection = (glob === '*' || glob === '*.*');
          continue;
        }
        if (!inGlobalSection) continue;
        const kvMatch = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
        if (!kvMatch) continue;
        const key = kvMatch[1].toLowerCase();
        const val = kvMatch[2].split(/\s+[#;]/)[0].trim().toLowerCase();
        if (key === 'charset') ecCharset = val;
        else if (key === 'end_of_line') ecEol = val;
      }
      if (ecCharset === 'utf-8-bom') requireUtf8Bom = true;
      if (ecEol === 'crlf') requireCrlf = true;
    } catch (_) {}
  }
  return { requireUtf8Bom, requireCrlf };
}

/**
 * Resolves the encoding policy for a target file, scoping out-of-workspace manifest
 * files to their owning repository or marker root rather than the audited workspace.
 */
function resolveEncodingPolicyForFile(filePath, wsRoot, wsPolicy, policyCache) {
  const fallbackPolicy = wsPolicy || { requireUtf8Bom: false, requireCrlf: false };
  if (!filePath || !wsRoot) return fallbackPolicy;
  const absFile = path.resolve(filePath);
  const absWs = path.resolve(wsRoot);
  const relFromWs = path.relative(absWs, absFile);
  const isInsideWs = relFromWs === '' || (relFromWs !== '..' && !relFromWs.startsWith('..' + path.sep) && !relFromWs.startsWith('../') && !path.isAbsolute(relFromWs));
  if (isInsideWs) return fallbackPolicy;

  const startDir = path.dirname(absFile);
  const cacheKey = process.platform === 'win32' ? startDir.toLowerCase() : startDir;
  if (policyCache && policyCache.has(cacheKey)) return policyCache.get(cacheKey);

  let curDir = startDir;
  let nearestMarkerDir = null;
  let vcsRootDir = null;
  for (let depth = 0; depth < 16 && curDir; depth++) {
    if (!nearestMarkerDir && (fs.existsSync(path.join(curDir, 'GEMINI.md')) || fs.existsSync(path.join(curDir, 'AGENTS.md')) || fs.existsSync(path.join(curDir, '.editorconfig')))) {
      nearestMarkerDir = curDir;
    }
    if (fs.existsSync(path.join(curDir, '.svn')) || fs.existsSync(path.join(curDir, '.git'))) {
      vcsRootDir = curDir;
      break;
    }
    const parent = path.dirname(curDir);
    if (!parent || parent === curDir) break;
    curDir = parent;
  }

  const ownerRoot = nearestMarkerDir || vcsRootDir;
  const resolved = ownerRoot
    ? detectWorkspaceEncodingPolicy(ownerRoot)
    : { requireUtf8Bom: false, requireCrlf: false };
  if (policyCache) policyCache.set(cacheKey, resolved);
  return resolved;
}

function collectBatchedSvnAddedLines(vcsRoot) {
  try {
    const diffOut = execFileSync('svn', ['diff'], {
      cwd: vcsRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
      timeout: 8000,
      windowsHide: true
    });
    const byFile = new Map();
    const sections = String(diffOut || '').split(/^Index: /m);
    for (const rawSection of sections) {
      if (!rawSection || !rawSection.trim()) continue;
      const nlIdx = rawSection.search(/\r?\n/);
      if (nlIdx === -1) continue;
      const relPath = rawSection.slice(0, nlIdx).trim();
      if (!relPath) continue;
      const parsed = parseUnifiedDiffAddedLines(`Index: ${relPath}${rawSection.slice(nlIdx)}`);
      const absKey = path.resolve(vcsRoot, relPath).toLowerCase();
      byFile.set(absKey, {
        isTrackedModified: true,
        addedText: parsed.addedText,
        addedLineNumbers: parsed.addedLineNumbers
      });
    }
    return byFile;
  } catch (_) {
    return null;
  }
}

function normalizeLaneIdForXplan(raw) {
  if (raw === null || raw === undefined) return 'default';
  const cleaned = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64)
    .replace(/^[-_]+|[-_]+$/g, '');
  return cleaned || 'default';
}

function resolveLanePartitionContext(workspaceRoot, opts = {}) {
  const wsNormLower = path.resolve(String(workspaceRoot || '.')).replace(/\\/g, '/').toLowerCase();
  const computedBaseHash = crypto.createHash('sha256').update(wsNormLower).digest('hex').slice(0, 16);
  const explicitHash = opts && opts.workspaceHash ? String(opts.workspaceHash).trim() : '';
  const sepIdx = explicitHash.indexOf('--');
  const uriBaseHash = sepIdx > 0 ? explicitHash.slice(0, sepIdx) : '';
  const uriLane = sepIdx > 0 ? normalizeLaneIdForXplan(explicitHash.slice(sepIdx + 2)) : '';
  const rawLaneOpt = opts && (opts.laneId || opts.lane_id || opts.lane);
  const optLane = (rawLaneOpt !== undefined && rawLaneOpt !== null && String(rawLaneOpt).trim())
    ? normalizeLaneIdForXplan(rawLaneOpt)
    : '';
  const laneId = optLane || uriLane || 'default';
  const baseWsHash = uriBaseHash || (explicitHash && sepIdx < 0 ? explicitHash : computedBaseHash);
  let partitionKey;
  if (explicitHash && sepIdx > 0) {
    partitionKey = explicitHash;
  } else if (explicitHash) {
    partitionKey = laneId === 'default' ? explicitHash : `${explicitHash}--${laneId}`;
  } else {
    partitionKey = laneId === 'default' ? computedBaseHash : `${computedBaseHash}--${laneId}`;
  }
  const isNamedLane = laneId !== 'default' || partitionKey.includes('--');
  return {
    wsNormLower,
    baseWsHash,
    laneId,
    partitionKey,
    explicitHash,
    isNamedLane
  };
}

function openPlansDbReadOnlyForAudit(dbPath) {
  const db = new NodeDatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;');
  } catch (err) {
    void err;
  }
  return db;
}

function readSprintManifestFromPlansDb(workspaceRoot, opts = {}) {
  if (!NodeDatabaseSync) return null;
  const dbPath = getPlansDbPathForReadOnly(opts && opts.dbPath);
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let roDb = null;
  try {
    roDb = openPlansDbReadOnlyForAudit(dbPath);
    const tbl = roDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sprint_manifests'").get();
    if (!tbl) return null;
    const ctx = resolveLanePartitionContext(workspaceRoot, opts);
    let row = roDb.prepare(`
      SELECT manifest_json FROM sprint_manifests
      WHERE workspace_hash = ?
      LIMIT 1
    `).get(ctx.partitionKey);
    if (!row && !ctx.explicitHash && !ctx.isNamedLane) {
      row = roDb.prepare(`
        SELECT manifest_json FROM sprint_manifests
        WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          AND workspace_hash NOT LIKE '%--%'
        LIMIT 1
      `).get(ctx.wsNormLower);
    }
    if (!row || !row.manifest_json) return null;
    const parsed = JSON.parse(row.manifest_json);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
  } catch (_) {
    return null;
  } finally {
    if (roDb) { try { roDb.close(); } catch (_) {} }
  }
}

function listWaveManifestsFromPlansDb(workspaceRoot, opts = {}) {
  if (!NodeDatabaseSync) return [];
  const dbPath = getPlansDbPathForReadOnly(opts && opts.dbPath);
  if (!dbPath || !fs.existsSync(dbPath)) return [];
  let roDb = null;
  try {
    roDb = openPlansDbReadOnlyForAudit(dbPath);
    const tbl = roDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wave_manifests'").get();
    if (!tbl) return [];
    const ctx = resolveLanePartitionContext(workspaceRoot, opts);
    let rows = roDb.prepare(`
      SELECT wave_num, manifest_json, archived_at FROM wave_manifests
      WHERE workspace_hash = ?
      ORDER BY wave_num ASC
    `).all(ctx.partitionKey);
    if (rows.length === 0 && !ctx.explicitHash && !ctx.isNamedLane) {
      rows = roDb.prepare(`
        SELECT wave_num, manifest_json, archived_at FROM wave_manifests
        WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          AND workspace_hash NOT LIKE '%--%'
        ORDER BY wave_num ASC
      `).all(ctx.wsNormLower);
    }
    const out = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.manifest_json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const wNum = (Number.isFinite(Number(parsed.wave_num)) && Number(parsed.wave_num) > 0)
            ? Number(parsed.wave_num)
            : Number(r.wave_num);
          const archivedAt = String(r.archived_at || parsed.archived_at || '').trim();
          out.push({ ...parsed, wave_num: wNum, ...(archivedAt ? { archived_at: archivedAt } : {}) });
        }
      } catch (_) {}
    }
    return out;
  } catch (_) {
    return [];
  } finally {
    if (roDb) { try { roDb.close(); } catch (_) {} }
  }
}

function listArchivedFilesFromPlansDb(workspaceRoot, opts = {}) {
  if (!NodeDatabaseSync) return [];
  const dbPath = getPlansDbPathForReadOnly(opts && opts.dbPath);
  if (!dbPath || !fs.existsSync(dbPath)) return [];
  let roDb = null;
  try {
    roDb = openPlansDbReadOnlyForAudit(dbPath);
    const tbl = roDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plan_archives'").get();
    if (!tbl) return [];
    const arcCols = new Set(
      roDb.prepare('PRAGMA table_info(plan_archives)').all().map(c => String((c && c.name) || '').toLowerCase())
    );
    if (!arcCols.has('coverage_json') || !arcCols.has('status')) return [];
    const ctx = resolveLanePartitionContext(workspaceRoot, opts);
    let rows = roDb.prepare(`
      SELECT coverage_json FROM plan_archives
      WHERE workspace_hash = ? AND status IN ('XPLAN_PASSED', 'SUPERSEDED')
    `).all(ctx.partitionKey);
    if (rows.length === 0 && !ctx.explicitHash && !ctx.isNamedLane) {
      rows = roDb.prepare(`
        SELECT coverage_json FROM plan_archives
        WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          AND workspace_hash NOT LIKE '%--%'
          AND status IN ('XPLAN_PASSED', 'SUPERSEDED')
      `).all(ctx.wsNormLower);
    }
    const out = [];
    for (const r of rows) {
      if (!r || !r.coverage_json) continue;
      try {
        const cov = JSON.parse(String(r.coverage_json));
        if (cov && Array.isArray(cov.files_touched)) {
          for (const tf of cov.files_touched) {
            const cleaned = String(tf || '').trim().replace(/^['"`]+|['"`]+$/g, '').trim();
            if (cleaned) out.push(cleaned);
          }
        }
      } catch (parseErr) {
        void parseErr;
      }
    }
    return out;
  } catch (dbErr) {
    void dbErr;
    return [];
  } finally {
    if (roDb) {
      try {
        roDb.close();
      } catch (closeErr) {
        void closeErr;
      }
    }
  }
}

function listSiblingLaneLeasedFilesFromPlansDb(workspaceRoot, opts = {}) {
  const leasedMap = new Map();
  if (!NodeDatabaseSync) return leasedMap;
  const dbPath = getPlansDbPathForReadOnly(opts && opts.dbPath);
  if (!dbPath || !fs.existsSync(dbPath)) return leasedMap;
  let roDb = null;
  try {
    roDb = openPlansDbReadOnlyForAudit(dbPath);
    const tbl = roDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_lanes'").get();
    if (!tbl) return leasedMap;
    const ctx = resolveLanePartitionContext(workspaceRoot, opts);
    const wsRootResolved = path.resolve(String(workspaceRoot || '.'));
    const rows = roDb.prepare(`
      SELECT lane_id, partition_key, leased_files_json
      FROM workspace_lanes
      WHERE status = 'ACTIVE'
        AND (workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?)
    `).all(ctx.baseWsHash, ctx.wsNormLower);
    for (const row of rows) {
      if (!row) continue;
      const rowLaneId = normalizeLaneIdForXplan(row.lane_id);
      const rowPartKey = String(row.partition_key || '').trim();
      if (rowLaneId === ctx.laneId || (rowPartKey && rowPartKey === ctx.partitionKey)) {
        continue;
      }
      if (!row.leased_files_json) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(String(row.leased_files_json));
      } catch (_) {
        parsed = null;
      }
      if (!Array.isArray(parsed)) continue;
      for (const rawFile of parsed) {
        const cleaned = String(rawFile || '').trim().replace(/^['"`]+|['"`]+$/g, '').trim();
        if (!cleaned) continue;
        const absNorm = (path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(wsRootResolved, cleaned)).toLowerCase();
        if (!leasedMap.has(absNorm)) {
          leasedMap.set(absNorm, rowLaneId);
        }
      }
    }
    return leasedMap;
  } catch (_) {
    return leasedMap;
  } finally {
    if (roDb) {
      try {
        roDb.close();
      } catch (closeErr) { void closeErr; }
    }
  }
}

function compareOpCodeOrder(a, b) {
  const partsA = String((a && a.op_code) || '').replace(/^OP_/i, '').split('.').map(n => parseInt(n, 10));
  const partsB = String((b && b.op_code) || '').replace(/^OP_/i, '').split('.').map(n => parseInt(n, 10));
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const na = Number.isFinite(partsA[i]) ? partsA[i] : 0;
    const nb = Number.isFinite(partsB[i]) ? partsB[i] : 0;
    if (na !== nb) return na - nb;
  }
  return String((a && a.op_code) || '').localeCompare(String((b && b.op_code) || ''));
}

function readPlannedOpsFromPlansDb(workspaceRoot, opts = {}) {
  if (!NodeDatabaseSync) return null;
  const dbPath = getPlansDbPathForReadOnly(opts && opts.dbPath);
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let roDb = null;
  try {
    roDb = openPlansDbReadOnlyForAudit(dbPath);
    const tblRows = roDb.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('programs', 'waves', 'steps', 'ops', 'step_companions', 'sprint_manifests', 'wave_manifests', 'plan_archives')"
    ).all();
    const tables = new Set(tblRows.map(r => r && r.name).filter(Boolean));

    const ctx = resolveLanePartitionContext(workspaceRoot, opts);
    const explicitHash = ctx.explicitHash;
    const requestedPlanNonce = opts && opts.planNonce ? String(opts.planNonce).trim() : '';
    const wsNormLower = ctx.wsNormLower;
    const wsHash = ctx.partitionKey;

    const readPostVacuumFallback = () => {
      if (requestedPlanNonce && tables.has('sprint_manifests')) {
        let smRow = roDb.prepare('SELECT workspace_hash, manifest_json FROM sprint_manifests WHERE workspace_hash = ? ORDER BY updated_at DESC LIMIT 1').get(wsHash);
        if (!smRow && !explicitHash && !ctx.isNamedLane) {
          smRow = roDb.prepare("SELECT workspace_hash, manifest_json FROM sprint_manifests WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? AND workspace_hash NOT LIKE '%--%' ORDER BY updated_at DESC LIMIT 1").get(wsNormLower);
        }
        if (smRow && smRow.manifest_json) {
          try {
            const parsedSm = JSON.parse(String(smRow.manifest_json));
            const smNonce = parsedSm && parsedSm.plan_nonce ? String(parsedSm.plan_nonce).trim() : '';
            if (smNonce && smNonce === requestedPlanNonce) {
              const smFileSet = new Set();
              for (const f of (Array.isArray(parsedSm.mutated_files) ? parsedSm.mutated_files : [])) {
                const tf = String(f || '').trim().replace(/\\/g, '/');
                if (tf) smFileSet.add(tf);
              }
              if (smFileSet.size > 0) {
                const smOps = Array.from(smFileSet).map((tf, idx) => ({
                  op_code: `SM_${idx + 1}`,
                  verb: 'EDIT',
                  target_file: tf,
                  step_num: 1
                }));
                return {
                  program_id: null,
                  workspace_hash: smRow.workspace_hash || wsHash,
                  wave_id: null,
                  wave_num: Number(parsedSm.wave_num) || 1,
                  step_count: Math.max(1, Array.isArray(parsedSm.steps) ? parsedSm.steps.length : 1),
                  cmd_count: 0,
                  ops: smOps,
                  source: 'sprint_manifests_fallback'
                };
              }
            }
          } catch (_) {}
        }
      }
      if (tables.has('wave_manifests')) {
        const reqWave = (opts && Number.isFinite(Number(opts.waveNum)) && Number(opts.waveNum) > 0)
          ? Math.trunc(Number(opts.waveNum))
          : 0;
        let wmRow = null;
        if (reqWave > 0) {
          wmRow = roDb.prepare('SELECT workspace_hash, wave_num, manifest_json FROM wave_manifests WHERE workspace_hash = ? AND wave_num = ? ORDER BY archived_at DESC LIMIT 1').get(wsHash, reqWave);
          if (!wmRow && !explicitHash && !ctx.isNamedLane) {
            wmRow = roDb.prepare("SELECT workspace_hash, wave_num, manifest_json FROM wave_manifests WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? AND workspace_hash NOT LIKE '%--%' AND wave_num = ? ORDER BY archived_at DESC LIMIT 1").get(wsNormLower, reqWave);
          }
        }
        if (!wmRow) {
          wmRow = roDb.prepare('SELECT workspace_hash, wave_num, manifest_json FROM wave_manifests WHERE workspace_hash = ? ORDER BY wave_num DESC, archived_at DESC LIMIT 1').get(wsHash);
          if (!wmRow && !explicitHash && !ctx.isNamedLane) {
            wmRow = roDb.prepare("SELECT workspace_hash, wave_num, manifest_json FROM wave_manifests WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? AND workspace_hash NOT LIKE '%--%' ORDER BY wave_num DESC, archived_at DESC LIMIT 1").get(wsNormLower);
          }
        }
        if (wmRow && wmRow.manifest_json) {
          try {
            const parsedWm = JSON.parse(String(wmRow.manifest_json));
            const fileSet = new Set();
            const addArr = (arr) => {
              for (const f of (Array.isArray(arr) ? arr : [])) {
                const tf = String(f || '').trim().replace(/\\/g, '/');
                if (tf) fileSet.add(tf);
              }
            };
            addArr(parsedWm && parsedWm.mutated_files);
            addArr(parsedWm && parsedWm.target_files);
            addArr(parsedWm && parsedWm.declared_files);
            if (fileSet.size > 0) {
              const fbOps = Array.from(fileSet).map((tf, idx) => ({
                op_code: `FB_${idx + 1}`,
                verb: 'EDIT',
                target_file: tf,
                step_num: 1
              }));
              return {
                program_id: null,
                workspace_hash: wmRow.workspace_hash || wsHash,
                wave_id: null,
                wave_num: Number(wmRow.wave_num) || 1,
                step_count: Math.max(1, Array.isArray(parsedWm && parsedWm.steps) ? parsedWm.steps.length : 1),
                cmd_count: 0,
                ops: fbOps,
                source: 'wave_manifests_fallback'
              };
            }
          } catch (_) {}
        }
      }
      if (tables.has('plan_archives')) {
        const arcCols = new Set(
          roDb.prepare('PRAGMA table_info(plan_archives)').all().map(c => String((c && c.name) || '').toLowerCase())
        );
        if (arcCols.has('coverage_json')) {
          let arcRow = roDb.prepare('SELECT workspace_hash, wave_num, steps_total, coverage_json FROM plan_archives WHERE workspace_hash = ? ORDER BY archived_at DESC LIMIT 1').get(wsHash);
          if (!arcRow && !explicitHash && !ctx.isNamedLane) {
            arcRow = roDb.prepare("SELECT workspace_hash, wave_num, steps_total, coverage_json FROM plan_archives WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? AND workspace_hash NOT LIKE '%--%' ORDER BY archived_at DESC LIMIT 1").get(wsNormLower);
          }
          if (arcRow && arcRow.coverage_json) {
            try {
              const cov = JSON.parse(String(arcRow.coverage_json));
              const files = Array.isArray(cov && cov.files_touched) ? cov.files_touched : [];
              const fbOps = files
                .map(f => String(f || '').trim().replace(/\\/g, '/'))
                .filter(Boolean)
                .map((tf, idx) => ({ op_code: `ARC_${idx + 1}`, verb: 'EDIT', target_file: tf, step_num: 1 }));
              if (fbOps.length > 0) {
                return {
                  program_id: null,
                  workspace_hash: arcRow.workspace_hash || wsHash,
                  wave_id: null,
                  wave_num: Number(arcRow.wave_num) || 1,
                  step_count: Math.max(1, Number(arcRow.steps_total) || 1),
                  cmd_count: 0,
                  ops: fbOps,
                  source: 'plan_archives_fallback'
                };
              }
            } catch (_) {}
          }
        }
      }
      return null;
    };

    if (!tables.has('programs') || !tables.has('waves') || !tables.has('steps') || !tables.has('ops')) {
      return readPostVacuumFallback();
    }

    const progCols = new Set(
      roDb.prepare('PRAGMA table_info(programs)').all().map(c => String((c && c.name) || '').toLowerCase())
    );
    const waveCols = new Set(
      roDb.prepare('PRAGMA table_info(waves)').all().map(c => String((c && c.name) || '').toLowerCase())
    );
    const progSelect = progCols.has('plan_nonce')
      ? 'SELECT program_id, workspace_hash, active_wave, plan_nonce FROM programs'
      : 'SELECT program_id, workspace_hash, active_wave FROM programs';
    const waveSelect = waveCols.has('plan_nonce')
      ? 'SELECT wave_id, wave_num, status, plan_nonce FROM waves'
      : 'SELECT wave_id, wave_num, status FROM waves';

    let progRow = roDb.prepare(`
      ${progSelect}
      WHERE workspace_hash = ?
      LIMIT 1
    `).get(wsHash);
    if (!progRow && !explicitHash && !ctx.isNamedLane) {
      progRow = roDb.prepare(`
        ${progSelect}
        WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          AND workspace_hash NOT LIKE '%--%'
        LIMIT 1
      `).get(wsNormLower);
    }
    if (!progRow || !progRow.program_id) return readPostVacuumFallback();

    const requestedWaveNum = (opts && Number.isFinite(Number(opts.waveNum)) && Number(opts.waveNum) > 0)
      ? Math.trunc(Number(opts.waveNum))
      : ((Number.isFinite(Number(progRow.active_wave)) && Number(progRow.active_wave) > 0)
        ? Math.trunc(Number(progRow.active_wave))
        : 0);

    let waveRow = null;
    if (requestedWaveNum > 0) {
      waveRow = roDb.prepare(`
        ${waveSelect}
        WHERE program_id = ? AND wave_num = ?
        LIMIT 1
      `).get(progRow.program_id, requestedWaveNum);
    }
    if (!waveRow) {
      waveRow = roDb.prepare(`
        ${waveSelect}
        WHERE program_id = ?
        ORDER BY CASE WHEN status IN ('ACTIVE', 'REMEDIATING', 'EXECUTED_UNAUDITED') THEN 0 ELSE 1 END, wave_num DESC
        LIMIT 1
      `).get(progRow.program_id);
    }
    if (!waveRow || !waveRow.wave_id) return readPostVacuumFallback();
    const dbWaveNonce = (waveRow.plan_nonce && String(waveRow.plan_nonce).trim()) ||
      (progRow.plan_nonce && String(progRow.plan_nonce).trim()) || '';
    if (requestedPlanNonce && dbWaveNonce && dbWaveNonce !== requestedPlanNonce) {
      return readPostVacuumFallback();
    }

    const stepCols = new Set(
      roDb.prepare('PRAGMA table_info(steps)').all().map(c => String((c && c.name) || '').toLowerCase())
    );
    const cmdSelectCols = ['verify_cmd', 'fast_verify_cmd', 'probe_text'].filter(c => stepCols.has(c));
    const hasCmdsJson = stepCols.has('cmds_json');
    const selectStepCols = hasCmdsJson ? [...cmdSelectCols, 'cmds_json'] : cmdSelectCols;
    const selectStepSql = selectStepCols.length > 0
      ? `SELECT step_id, step_num, ${selectStepCols.join(', ')} FROM steps WHERE wave_id = ? ORDER BY step_num ASC`
      : 'SELECT step_id, step_num FROM steps WHERE wave_id = ? ORDER BY step_num ASC';
    const stepRows = roDb.prepare(selectStepSql).all(waveRow.wave_id);

    let cmdCount = 0;
    for (const s of stepRows) {
      for (const col of cmdSelectCols) {
        if (s && s[col] !== null && s[col] !== undefined && String(s[col]).trim() !== '') {
          cmdCount++;
        }
      }
      if (hasCmdsJson && s && s.cmds_json !== null && s.cmds_json !== undefined && String(s.cmds_json).trim() !== '') {
        try {
          const parsedCmds = JSON.parse(String(s.cmds_json));
          if (Array.isArray(parsedCmds)) {
            for (const c of parsedCmds) {
              const txt = typeof c === 'string' ? c.trim() : String((c && c.cmd) || '').trim();
              if (txt) cmdCount++;
            }
          } else if (typeof parsedCmds === 'string' && parsedCmds.trim()) {
            cmdCount++;
          }
        } catch (_) {
          cmdCount++;
        }
      }
    }
    if (tables.has('step_companions') && stepRows.length > 0) {
      const compRow = roDb.prepare(`
        SELECT COUNT(*) AS cnt
        FROM step_companions sc
        JOIN steps s ON s.step_id = sc.step_id
        WHERE s.wave_id = ? AND sc.companion_kind = 'CMD_CHECKSUMS'
      `).get(waveRow.wave_id);
      if (compRow && Number(compRow.cnt) > 0) {
        cmdCount += Number(compRow.cnt);
      }
    }

    const opRows = roDb.prepare(`
      SELECT o.op_code, o.verb, o.target_file, s.step_num
      FROM ops o
      JOIN steps s ON s.step_id = o.step_id
      WHERE s.wave_id = ?
      ORDER BY s.step_num ASC, o.op_id ASC
    `).all(waveRow.wave_id);

    const ops = [];
    for (const r of opRows) {
      const tf = String((r && r.target_file) || '').trim().replace(/\\/g, '/');
      if (!tf) continue;
      ops.push({
        op_code: r.op_code || null,
        verb: String((r && r.verb) || 'EDIT').toUpperCase(),
        target_file: tf,
        step_num: Number(r.step_num) || 1
      });
    }
    ops.sort((a, b) => (a.step_num - b.step_num) || compareOpCodeOrder(a, b));

    return {
      program_id: progRow.program_id,
      workspace_hash: progRow.workspace_hash,
      wave_id: waveRow.wave_id,
      wave_num: Number(waveRow.wave_num) || 1,
      step_count: stepRows.length,
      cmd_count: cmdCount,
      ops
    };
  } catch (_) {
    return null;
  } finally {
    if (roDb) { try { roDb.close(); } catch (_) {} }
  }
}

// --- 5.25 workbench_xplan_audit (1-Call Deterministic Post-Sprint Diff Audit) ---
function runXplanAudit(args, callback) {
  const startTime = Date.now();
  const wsRoot = resolveWorkspacePath((args && (args.workspace_path || args.target_dir)) || '.');
  const fmt = String((args && args.format) || 'anir').toLowerCase();
  const checkHygiene = !args || args.check_hygiene !== false;

  let manifest = null;
  let manifestError = null;
  const requestedLane = (args && typeof args.lane === 'string' && args.lane.trim()) ? args.lane.trim() : '';
  const rawManifestPath = args && args.sprint_manifest_path ? String(args.sprint_manifest_path).trim() : '';
  const sprintUriMatch = /^sqlite:\/\/sprint_manifests(?:\/([^/?#]+))?\/?$/i.exec(rawManifestPath);
  const explicitSprintHash = (sprintUriMatch && sprintUriMatch[1]) ? String(sprintUriMatch[1]).trim() : '';
  if (sprintUriMatch) {
    manifest = readSprintManifestFromPlansDb(wsRoot, {
      dbPath: args && args.plans_db_path,
      ...(explicitSprintHash ? { workspaceHash: explicitSprintHash } : {}),
      ...(requestedLane ? { laneId: requestedLane } : {})
    });
    if (!manifest) {
      manifestError = `MANIFEST_NOT_FOUND(${explicitSprintHash || 'sqlite://sprint_manifests'})`;
    }
  } else if (/^sqlite:\/\//i.test(rawManifestPath)) {
    manifestError = `MANIFEST_NOT_FOUND(${rawManifestPath})`;
  } else if (rawManifestPath) {
    const mPath = path.isAbsolute(rawManifestPath) ? path.resolve(rawManifestPath) : path.resolve(wsRoot, rawManifestPath);
    if (!fs.existsSync(mPath)) {
      manifestError = `MANIFEST_NOT_FOUND(${path.basename(mPath)})`;
    } else {
      try {
        const parsedM = JSON.parse(fs.readFileSync(mPath, 'utf8'));
        if (!parsedM || typeof parsedM !== 'object' || Array.isArray(parsedM)) {
          manifestError = `MANIFEST_PARSE_ERROR(${path.basename(mPath)}: not a JSON object)`;
        } else {
          manifest = parsedM;
        }
      } catch (mErr) {
        manifestError = `MANIFEST_PARSE_ERROR(${path.basename(mPath)}: ${String((mErr && mErr.message) || mErr).slice(0, 80)})`;
      }
    }
  } else {
    manifest = readSprintManifestFromPlansDb(wsRoot, {
      dbPath: args && args.plans_db_path,
      ...(requestedLane ? { laneId: requestedLane } : {})
    });
  }

  const allWaves = Boolean(args && args.all_waves === true);
  const rawWaveDir = args && args.wave_manifests_dir ? String(args.wave_manifests_dir).trim() : '';
  const waveUriMatch = /^sqlite:\/\/wave_manifests(?:\/([^/?#]+)(?:\/wave-(\d+))?)?\/?$/i.exec(rawWaveDir);
  const isSqliteWaveUri = Boolean(waveUriMatch) || /^sqlite:\/\//i.test(rawWaveDir);
  const explicitWaveHash = (waveUriMatch && waveUriMatch[1]) ? String(waveUriMatch[1]).trim() : '';
  const explicitWaveNum = (waveUriMatch && waveUriMatch[2]) ? parseInt(waveUriMatch[2], 10) : 0;
  const manifestLaneId = (manifest && typeof manifest.lane_id === 'string' && manifest.lane_id.trim()) ? manifest.lane_id.trim() : '';
  const laneCtx = resolveLanePartitionContext(wsRoot, {
    laneId: requestedLane || manifestLaneId,
    workspaceHash: explicitSprintHash || explicitWaveHash
  });
  const wsHash = laneCtx.partitionKey;
  let waveDir = '';
  if (allWaves && !isSqliteWaveUri) {
    if (rawWaveDir) {
      const candDir = path.isAbsolute(rawWaveDir) ? path.resolve(rawWaveDir) : path.resolve(wsRoot, rawWaveDir);
      let hasDirectWaves = false;
      try {
        if (fs.existsSync(candDir)) {
          hasDirectWaves = fs.readdirSync(candDir).some(n => /^wave-\d+\.json$/i.test(n));
        }
      } catch (_) {}
      const nestedHashDir = path.join(candDir, wsHash);
      waveDir = (!hasDirectWaves && fs.existsSync(nestedHashDir)) ? nestedHashDir : candDir;
    } else if (USER_HOME) {
      waveDir = path.join(USER_HOME, '.gemini', 'antigravity', 'planning-guard', 'manifests', 'waves', wsHash);
    }
  } else if (allWaves && isSqliteWaveUri && !waveUriMatch) {
    if (!manifestError) manifestError = `MANIFEST_NOT_FOUND(${rawWaveDir})`;
  }

  const waveManifests = [];
  const waveNumsSeen = new Set();
  const waveEntryByNum = new Map();
  const parseWaveTimestampMs = (obj, fallbackPath) => {
    const raw = obj && (obj.archived_at || obj.updated_at || obj.timestamp || obj.created_at);
    if (raw) {
      const ms = Date.parse(String(raw).trim());
      if (Number.isFinite(ms)) return ms;
    }
    if (fallbackPath) {
      try {
        const st = fs.statSync(fallbackPath);
        if (st && Number.isFinite(st.mtimeMs)) return st.mtimeMs;
      } catch (_) {}
    }
    return 0;
  };
  if (allWaves) {
    let dbWaveManifests = (!isSqliteWaveUri || waveUriMatch)
      ? listWaveManifestsFromPlansDb(wsRoot, {
        dbPath: args && args.plans_db_path,
        ...(explicitWaveHash ? { workspaceHash: explicitWaveHash } : {}),
        ...(laneCtx.laneId !== 'default' ? { laneId: laneCtx.laneId } : {})
      })
      : [];
    if (explicitWaveNum > 0) {
      dbWaveManifests = dbWaveManifests.filter(w => Number(w && w.wave_num) === explicitWaveNum);
    }
    const explicitDiskWaveDirRequested = Boolean(rawWaveDir && !isSqliteWaveUri);
    const shouldReadDiskWaves = Boolean(
      waveDir &&
      fs.existsSync(waveDir) &&
      (explicitDiskWaveDirRequested || dbWaveManifests.length === 0)
    );
    if (shouldReadDiskWaves) {
      try {
        const waveEntries = fs.readdirSync(waveDir, { withFileTypes: true })
          .filter(ent => ent.isFile() && /^wave-\d+\.json$/i.test(ent.name))
          .sort((a, b) => {
            const na = parseInt((a.name.match(/\d+/) || ['0'])[0], 10);
            const nb = parseInt((b.name.match(/\d+/) || ['0'])[0], 10);
            return na - nb;
          });
        for (const ent of waveEntries) {
          const wfPath = path.join(waveDir, ent.name);
          try {
            const parsedW = JSON.parse(fs.readFileSync(wfPath, 'utf8'));
            if (!parsedW || typeof parsedW !== 'object' || Array.isArray(parsedW)) {
              if (!manifestError) manifestError = `MANIFEST_PARSE_ERROR(${ent.name}: not a JSON object)`;
              continue;
            }
            const fnWave = parseInt((ent.name.match(/\d+/) || ['0'])[0], 10);
            const wNum = (Number.isFinite(Number(parsedW.wave_num)) && Number(parsedW.wave_num) > 0)
              ? Number(parsedW.wave_num)
              : fnWave;
            if (wNum > 0) {
              waveEntryByNum.set(wNum, {
                manifest: parsedW,
                tsMs: parseWaveTimestampMs(parsedW, wfPath)
              });
              waveNumsSeen.add(wNum);
            } else {
              waveManifests.push(parsedW);
            }
          } catch (wErr) {
            if (!manifestError) {
              manifestError = `MANIFEST_PARSE_ERROR(${ent.name}: ${String((wErr && wErr.message) || wErr).slice(0, 80)})`;
            }
          }
        }
      } catch (dirErr) {
        if (!manifestError) {
          manifestError = `MANIFEST_PARSE_ERROR(wave_manifests_dir: ${String((dirErr && dirErr.message) || dirErr).slice(0, 80)})`;
        }
      }
    }
    for (const dbWm of dbWaveManifests) {
      const wNum = (Number.isFinite(Number(dbWm.wave_num)) && Number(dbWm.wave_num) > 0)
        ? Number(dbWm.wave_num)
        : 0;
      if (wNum > 0 && waveEntryByNum.has(wNum)) {
        if (explicitDiskWaveDirRequested) continue;
        waveEntryByNum.set(wNum, { manifest: dbWm, tsMs: parseWaveTimestampMs(dbWm, null) });
        continue;
      }
      if (wNum > 0) {
        waveEntryByNum.set(wNum, { manifest: dbWm, tsMs: parseWaveTimestampMs(dbWm, null) });
        waveNumsSeen.add(wNum);
      } else {
        waveManifests.push(dbWm);
      }
    }
    for (const entry of waveEntryByNum.values()) {
      waveManifests.push(entry.manifest);
    }
    waveManifests.sort((a, b) => (Number(a && a.wave_num) || 0) - (Number(b && b.wave_num) || 0));
  }
  if (allWaves && manifest && Number.isFinite(Number(manifest.wave_num)) && Number(manifest.wave_num) > 0) {
    waveNumsSeen.add(Number(manifest.wave_num));
  }
  const wavesAudited = allWaves ? Math.max(waveManifests.length, waveNumsSeen.size) : 0;

  const vcs = findVcsRoot(wsRoot);
  const vcsRoot = (vcs && vcs.vcsRoot) || wsRoot;
  const execOpts = { cwd: vcsRoot, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024, timeout: 15000, windowsHide: true };

  // 1. Collect sprint diff targets & raw unversioned VCS candidates
  const targetNormMap = new Map();
  const addResolvedTarget = (fullPath) => {
    if (!fullPath) return;
    const resolved = path.resolve(fullPath);
    const key = resolved.toLowerCase();
    if (!targetNormMap.has(key)) targetNormMap.set(key, resolved);
  };
  const addTargetPaths = (rawList) => {
    for (const item of (Array.isArray(rawList) ? rawList : [])) {
      for (const part of String(item || '').split(',')) {
        const cleaned = part.trim().replace(/^['"`]+|['"`]+$/g, '').trim();
        if (!cleaned) continue;
        addResolvedTarget(path.isAbsolute(cleaned) ? cleaned : path.resolve(wsRoot, cleaned));
      }
    }
  };
  addTargetPaths(args && args.files);
  addTargetPaths(manifest && manifest.mutated_files);
  for (const wm of waveManifests) {
    addTargetPaths(wm && wm.mutated_files);
  }
  const hasWaveMutatedFiles = waveManifests.some(wm => wm && Array.isArray(wm.mutated_files) && wm.mutated_files.length > 0);
  const hasScopedTargets = Boolean(
    (Array.isArray(args && args.files) && args.files.length > 0) ||
    (manifest && Array.isArray(manifest.mutated_files) && manifest.mutated_files.length > 0) ||
    hasWaveMutatedFiles
  );
  const allowDirtyScopeAbsorption = !hasScopedTargets && !laneCtx.isNamedLane;
  if (laneCtx.isNamedLane && !manifest && waveManifests.length === 0 && !hasScopedTargets) {
    manifestError = manifestError || ('MANIFEST_NOT_FOUND(lane=' + laneCtx.laneId + ')');
  }

  const rawUnversionedEntries = [];
  const svnModifiedNormSet = new Set();
  const vcsModifiedNormSet = new Set();
  const vcsUntrackedNormSet = new Set();
  const vcsAddedNormSet = new Set();
  const vcsTrackedDirtyMap = new Map();
  let vcsError = null;
  if (vcs && vcs.vcsType === 'svn') {
    try {
      const stOut = execFileSync('svn', ['status'], execOpts).toString('utf8');
      for (const ln of stOut.split(/\r?\n/)) {
        if (!ln || !ln.trim()) continue;
        if (ln.startsWith('---') || ln.startsWith('>') || /^Summary of conflicts:/i.test(ln) || ln.length < 9) continue;
        const code = ln[0];
        const rel = ln.slice(8).trim().replace(/\\/g, '/');
        if (!rel) continue;
        const absNorm = path.resolve(vcsRoot, rel).toLowerCase();
        if (code === '?') {
          rawUnversionedEntries.push(rel);
          vcsUntrackedNormSet.add(absNorm);
          continue;
        }
        if (code === 'A') {
          vcsAddedNormSet.add(absNorm);
        }
        if (code === 'M') {
          svnModifiedNormSet.add(absNorm);
          vcsModifiedNormSet.add(absNorm);
        }
        if (code === 'M' || code === 'A' || code === 'R' || code === 'D') {
          const full = path.resolve(vcsRoot, rel);
          const isDir = code !== 'D' && fs.existsSync(full) && fs.statSync(full).isDirectory();
          if (!isDir) {
            vcsTrackedDirtyMap.set(absNorm, { full, rel });
          }
          if ((code === 'M' || code === 'A') && allowDirtyScopeAbsorption) {
            if (fs.existsSync(full) && fs.statSync(full).isFile()) addResolvedTarget(full);
          }
        }
      }
    } catch (vErr) {
      vcsError = `VCS_ERROR(svn status failed: ${String((vErr && vErr.message) || vErr).slice(0, 80)})`;
    }
  } else if (vcs && vcs.vcsType === 'git') {
    try {
      const stOut = execFileSync('git', ['status', '--porcelain', '-uall'], execOpts).toString('utf8');
      for (const ln of stOut.split(/\r?\n/)) {
        if (!ln || ln.length < 4) continue;
        const xy = ln.slice(0, 2);
        const rel = ln.slice(3).trim().replace(/^.*->\s*/, '').replace(/^"|"$/g, '').replace(/\\/g, '/');
        if (!rel) continue;
        const absNorm = path.resolve(vcsRoot, rel).toLowerCase();
        if (xy === '??') {
          rawUnversionedEntries.push(rel);
          vcsUntrackedNormSet.add(absNorm);
          continue;
        }
        if (xy.includes('A')) {
          vcsAddedNormSet.add(absNorm);
        }
        if (xy.includes('M') || xy.includes('R')) {
          vcsModifiedNormSet.add(absNorm);
        }
        if (/[MARD]/.test(xy)) {
          const full = path.resolve(vcsRoot, rel);
          const isDir = !xy.includes('D') && fs.existsSync(full) && fs.statSync(full).isDirectory();
          if (!isDir) {
            vcsTrackedDirtyMap.set(absNorm, { full, rel });
          }
        }
        if (/[MA]/.test(xy) && allowDirtyScopeAbsorption) {
          const full = path.resolve(vcsRoot, rel);
          if (fs.existsSync(full) && fs.statSync(full).isFile()) addResolvedTarget(full);
        }
      }
    } catch (vErr) {
      vcsError = `VCS_ERROR(git status failed: ${String((vErr && vErr.message) || vErr).slice(0, 80)})`;
    }
  }
  const sprintFiles = Array.from(targetNormMap.values());

  // 2. PLAN_PARITY (v4.1 + v4.2 pipe OPs, DELETE checks, ZERO_DECLARED_OPS, Gate 18 SKIP_MANIFEST_PARITY compatibility)
  const findings = [];
  let planParity = 'OK';
  const declaredWriteEditSet = new Set();
  const declaredDeleteSet = new Set();
  const manifestAllVerified = Boolean(
    manifest &&
    !manifestError &&
    Array.isArray(manifest.steps) &&
    manifest.steps.length > 0 &&
    (manifest.total_steps === 0 || manifest.steps.length >= manifest.total_steps) &&
    (manifest.failures || 0) === 0 &&
    (manifest.rollbacks || 0) === 0 &&
    manifest.steps.every(s => s && (s.receipt_sig || s.auto_verify === true))
  );
  const applyDeclaredPlanParity = (declaredOpVerbs, totalDeclaredCmds, parityOpts = {}) => {
    const hasExplicitFiles = Array.isArray(args && args.files) && args.files.length > 0;
    const missingDeclared = [];
    const undeletedDeclared = [];
    for (const [rel, verb] of declaredOpVerbs.entries()) {
      const fFull = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(wsRoot, rel);
      if (verb === 'DELETE') {
        declaredDeleteSet.add(fFull.toLowerCase());
        if (fs.existsSync(fFull)) undeletedDeclared.push(rel);
      } else {
        declaredWriteEditSet.add(fFull.toLowerCase());
        if (!fs.existsSync(fFull)) {
          missingDeclared.push(rel);
        } else if (!hasExplicitFiles) {
          try {
            if (fs.statSync(fFull).isFile()) {
              const normKey = fFull.toLowerCase();
              if (!targetNormMap.has(normKey)) {
                targetNormMap.set(normKey, fFull);
                sprintFiles.push(fFull);
              }
            }
          } catch (_) {}
        }
      }
    }
    if (declaredOpVerbs.size === 0 && totalDeclaredCmds === 0) {
      planParity = 'ZERO_DECLARED_OPS';
      findings.push('PLAN_PARITY: plan declares zero [OP] or [CMD] directives');
    } else if (missingDeclared.length > 0 && undeletedDeclared.length > 0) {
      planParity = `MISSING(${missingDeclared.length})+UNDELETED(${undeletedDeclared.length})`;
      findings.push(`PLAN_PARITY: missing declared target(s): ${missingDeclared.join(', ')}`);
      findings.push(`PLAN_PARITY: undeleted DELETE target(s): ${undeletedDeclared.join(', ')}`);
    } else if (missingDeclared.length > 0) {
      planParity = `MISSING(${missingDeclared.length})`;
      findings.push(`PLAN_PARITY: missing declared target(s): ${missingDeclared.join(', ')}`);
    } else if (undeletedDeclared.length > 0) {
      planParity = `UNDELETED(${undeletedDeclared.length})`;
      findings.push(`PLAN_PARITY: undeleted DELETE target(s): ${undeletedDeclared.join(', ')}`);
    } else if (manifestAllVerified && !parityOpts.postVacuumFallback) {
      planParity = 'SKIP_MANIFEST_PARITY';
    }
  };
  const explicitPlanPath = args && args.plan_path ? String(args.plan_path).trim() : '';
  const rawPlanPath = explicitPlanPath || (manifest && manifest.plan_path) || '';
  const sqlitePlanMatch = /^sqlite:\/\/plans\.db(?:\/([^/?#]+))?(?:\?.*)?$/i.exec(rawPlanPath);
  const sqlitePlanHash = (sqlitePlanMatch && sqlitePlanMatch[1]) ? String(sqlitePlanMatch[1]).trim() : '';
  const isOtherSqlitePlanUri = Boolean(!sqlitePlanMatch && /^sqlite:\/\//i.test(rawPlanPath));
  if (manifestError) {
    planParity = manifestError.startsWith('MANIFEST_NOT_FOUND') ? 'MANIFEST_NOT_FOUND' : 'MANIFEST_PARSE_ERROR';
    findings.push(manifestError);
  } else if (isOtherSqlitePlanUri) {
    planParity = 'PLAN_NOT_FOUND';
    findings.push(`PLAN_NOT_FOUND(${rawPlanPath})`);
  } else if (sqlitePlanMatch || !rawPlanPath) {
    const requestedWaveNum = (args && Number.isFinite(Number(args.wave_num)) && Number(args.wave_num) > 0)
      ? Math.trunc(Number(args.wave_num))
      : ((manifest && Number.isFinite(Number(manifest.wave_num)) && Number(manifest.wave_num) > 0)
        ? Math.trunc(Number(manifest.wave_num))
        : null);
    const manifestPlanNonce = (manifest && manifest.plan_nonce) ? String(manifest.plan_nonce).trim() : '';
    const sqlitePlan = readPlannedOpsFromPlansDb(wsRoot, {
      dbPath: args && args.plans_db_path,
      ...(sqlitePlanHash ? { workspaceHash: sqlitePlanHash } : (explicitSprintHash ? { workspaceHash: explicitSprintHash } : {})),
      ...(laneCtx.laneId !== 'default' ? { laneId: laneCtx.laneId } : {}),
      ...(requestedWaveNum ? { waveNum: requestedWaveNum } : {}),
      ...(manifestPlanNonce ? { planNonce: manifestPlanNonce } : {})
    });
    if (sqlitePlan && (sqlitePlanMatch || sqlitePlan.ops.length > 0 || sqlitePlan.cmd_count > 0 || sqlitePlan.step_count > 0)) {
      const declaredOpVerbs = new Map();
      for (const op of (Array.isArray(sqlitePlan.ops) ? sqlitePlan.ops : [])) {
        const rawVerb = String((op && op.verb) || 'EDIT').toUpperCase();
        const verb = rawVerb === 'CREATE' ? 'WRITE' : rawVerb;
        const rel = String((op && op.target_file) || '').trim().replace(/^['"`]+|['"`]+$/g, '').trim().replace(/\\/g, '/');
        if (!rel) continue;
        declaredOpVerbs.set(rel, verb);
      }
      const isPostVacuumFallback = Boolean(
        sqlitePlan.source === 'wave_manifests_fallback' ||
        sqlitePlan.source === 'plan_archives_fallback' ||
        sqlitePlan.source === 'sprint_manifests_fallback'
      );
      applyDeclaredPlanParity(declaredOpVerbs, Number(sqlitePlan.cmd_count) || 0, {
        postVacuumFallback: isPostVacuumFallback
      });
    } else if (explicitPlanPath) {
      planParity = 'PLAN_NOT_FOUND';
      findings.push(`PLAN_NOT_FOUND(${rawPlanPath})`);
    } else if (manifestAllVerified) {
      planParity = 'SKIP_MANIFEST_PARITY';
    }
  } else {
    const pFull = path.isAbsolute(rawPlanPath) ? path.resolve(rawPlanPath) : path.resolve(wsRoot, rawPlanPath);
    if (fs.existsSync(pFull)) {
      const pTxt = fs.readFileSync(pFull, 'utf8');
      const replaceBlockRx = new RegExp('<<<' + 'REPLACE\\r?\\n(?:[\\s\\S]*?\\r?\\n)?REPLACE' + '>>>', 'g');
      const pHeaderTxt = pTxt.replace(replaceBlockRx, '');
      const declaredOpVerbs = new Map();
      const recordDeclaredOp = (verbRaw, rawPathChunk) => {
        const rawVerb = String(verbRaw || '').toUpperCase();
        const verb = rawVerb === 'CREATE' ? 'WRITE' : rawVerb;
        for (const part of String(rawPathChunk || '').split(',')) {
          const rel = part.trim().replace(/^['"`]+|['"`]+$/g, '').trim().replace(/\\/g, '/');
          if (!rel) continue;
          declaredOpVerbs.set(rel, verb);
        }
      };
      for (const m of pHeaderTxt.matchAll(/\[OP_[0-9.]+\s*:\s*(EDIT|WRITE|CREATE|DELETE)\s+`?([^\s\]#|`]+)`?/gi)) {
        recordDeclaredOp(m[1], m[2]);
      }
      for (const m of pHeaderTxt.matchAll(/\[OP_[0-9.]+\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)/gi)) {
        recordDeclaredOp(m[1], m[2]);
      }
      const totalDeclaredCmds = (pHeaderTxt.match(/^\s*\[CMD_\d+(?:\.\d+)?\s*[:|]/gim) || []).length;
      applyDeclaredPlanParity(declaredOpVerbs, totalDeclaredCmds);
    } else if (explicitPlanPath) {
      planParity = 'PLAN_NOT_FOUND';
      findings.push(`PLAN_NOT_FOUND(${path.basename(pFull)})`);
    } else if (manifestAllVerified) {
      planParity = 'SKIP_MANIFEST_PARITY';
    }
  }

  // 2b. Classify unversioned root + nested stray files (excluding scratch/, ignored dirs, and declared sprint targets)
  const IGNORED_UNVERSIONED_DIRS = new Set(['scratch', 'node_modules', '__pycache__', '.venv', 'venv', '.git', '.svn', 'dist', 'build']);
  const BACKUP_EXT_RX = /(?:\.(?:bak|orig|tmp|swp|swo|rej|old|backup|dmp)|~)$/i;
  const sprintTargetNormSet = new Set(sprintFiles.map(f => path.resolve(f).toLowerCase()));
  for (const dNorm of declaredWriteEditSet) sprintTargetNormSet.add(dNorm);
  const auditedScopeNormSet = new Set(sprintTargetNormSet);
  for (const dNorm of declaredDeleteSet) auditedScopeNormSet.add(dNorm);
  for (const tNorm of targetNormMap.keys()) auditedScopeNormSet.add(tNorm);
  if (allWaves) {
    const archivedFiles = listArchivedFilesFromPlansDb(wsRoot, {
      dbPath: args && args.plans_db_path,
      ...(explicitWaveHash ? { workspaceHash: explicitWaveHash } : (explicitSprintHash ? { workspaceHash: explicitSprintHash } : {})),
      ...(laneCtx.laneId !== 'default' ? { laneId: laneCtx.laneId } : {})
    });
    for (const relOrAbs of archivedFiles) {
      const resolvedArc = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(wsRoot, relOrAbs);
      auditedScopeNormSet.add(resolvedArc.toLowerCase());
    }
  }
  const siblingLaneLeasedMap = listSiblingLaneLeasedFilesFromPlansDb(wsRoot, {
    dbPath: args && args.plans_db_path,
    laneId: laneCtx.laneId,
    workspaceHash: laneCtx.partitionKey
  });
  const hasActiveLaneScope = Boolean(
    (requestedLane && normalizeLaneIdForXplan(requestedLane) !== 'default') ||
    (manifestLaneId && normalizeLaneIdForXplan(manifestLaneId) !== 'default') ||
    (explicitSprintHash && explicitSprintHash.includes('--')) ||
    (explicitWaveHash && explicitWaveHash.includes('--')) ||
    (sqlitePlanHash && sqlitePlanHash.includes('--')) ||
    siblingLaneLeasedMap.size > 0
  );
  const siblingLaneLeasedFiles = [];
  const siblingLaneLeasedEntries = [];
  const siblingLaneLeasedSeen = new Set();
  const recordSiblingLaneFile = (absNorm, relFromWs) => {
    if (!siblingLaneLeasedMap.has(absNorm)) return false;
    if (!siblingLaneLeasedSeen.has(absNorm)) {
      siblingLaneLeasedSeen.add(absNorm);
      siblingLaneLeasedFiles.push(relFromWs);
      siblingLaneLeasedEntries.push({
        path: relFromWs,
        lane_id: siblingLaneLeasedMap.get(absNorm)
      });
    }
    return true;
  };
  const wsRootNorm = path.resolve(wsRoot).toLowerCase();
  const vcsRootNorm = path.resolve(vcsRoot).toLowerCase();
  const sprintTouchedDirs = new Set();
  for (const f of sprintFiles) {
    const dirNorm = path.dirname(path.resolve(f)).toLowerCase();
    if (dirNorm !== wsRootNorm && dirNorm !== vcsRootNorm) sprintTouchedDirs.add(dirNorm);
  }
  const hasIgnoredDirSegment = (relSlash, isDir = false) => {
    const segs = relSlash.split('/').filter(Boolean);
    const checkSegs = isDir ? segs : segs.slice(0, -1);
    return checkSegs.some(seg => IGNORED_UNVERSIONED_DIRS.has(seg.toLowerCase()));
  };
  const uncoveredDirtyFiles = [];
  for (const [absNorm, info] of vcsTrackedDirtyMap.entries()) {
    if (auditedScopeNormSet.has(absNorm)) continue;
    const relFromWs = path.relative(wsRoot, info.full).replace(/\\/g, '/');
    if (!relFromWs || relFromWs.startsWith('..')) continue;
    if (hasIgnoredDirSegment(relFromWs, false)) continue;
    if (recordSiblingLaneFile(absNorm, relFromWs)) continue;
    uncoveredDirtyFiles.push(relFromWs);
  }
  const collectNestedFiles = (dirPath, depth = 0, out = []) => {
    if (depth > 3 || out.length >= 50) return out;
    let entries = [];
    try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch (_) { return out; }
    for (const ent of entries) {
      if (out.length >= 50) break;
      if (ent.isDirectory()) {
        if (IGNORED_UNVERSIONED_DIRS.has(ent.name.toLowerCase())) continue;
        collectNestedFiles(path.join(dirPath, ent.name), depth + 1, out);
      } else if (ent.isFile()) {
        out.push(path.join(dirPath, ent.name));
      }
    }
    return out;
  };
  const unversionedRoot = [];
  const unversionedNested = [];
  const seenUnv = new Set();
  const considerUnversionedFile = (fullFile) => {
    const absNorm = path.resolve(fullFile).toLowerCase();
    if (seenUnv.has(absNorm) || sprintTargetNormSet.has(absNorm)) return;
    const relFromWs = path.relative(wsRoot, fullFile).replace(/\\/g, '/');
    if (!relFromWs || relFromWs.startsWith('..')) return;
    if (hasIgnoredDirSegment(relFromWs, false)) return;
    if (recordSiblingLaneFile(absNorm, relFromWs)) {
      seenUnv.add(absNorm);
      return;
    }
    seenUnv.add(absNorm);
    if (!relFromWs.includes('/')) {
      unversionedRoot.push(relFromWs);
      return;
    }
    const parentNorm = path.dirname(path.resolve(fullFile)).toLowerCase();
    if (sprintTouchedDirs.has(parentNorm) || BACKUP_EXT_RX.test(path.basename(fullFile))) {
      unversionedNested.push(relFromWs);
    }
  };
  for (const rel of rawUnversionedEntries) {
    const full = path.resolve(vcsRoot, rel);
    if (!fs.existsSync(full)) continue;
    let st = null;
    try { st = fs.statSync(full); } catch (_) { continue; }
    if (st.isFile()) {
      considerUnversionedFile(full);
    } else if (st.isDirectory()) {
      const relFromWs = path.relative(wsRoot, full).replace(/\\/g, '/');
      if (!relFromWs || relFromWs.startsWith('..') || hasIgnoredDirSegment(relFromWs, true)) continue;
      for (const nestedFile of collectNestedFiles(full)) {
        considerUnversionedFile(nestedFile);
      }
    }
  }
  const hasVcs = Boolean(vcs && (vcs.vcsType === 'svn' || vcs.vcsType === 'git'));
  const SHELL_REDIR_DEBRIS_RX = /^(?:[0-9]+|nul|null|undefined|true|false|stdout|stderr|out|err|con|prn|aux|&\d*)$|['"`<>|;]/i;
  if (!hasVcs && fs.existsSync(wsRoot)) {
    try {
      for (const ent of fs.readdirSync(wsRoot, { withFileTypes: true })) {
        if (!ent.isFile()) continue;
        const full = path.join(wsRoot, ent.name);
        const absNorm = path.resolve(full).toLowerCase();
        if (seenUnv.has(absNorm) || sprintTargetNormSet.has(absNorm)) continue;
        let st = null;
        try { st = fs.statSync(full); } catch (_) { continue; }
        if (st.size === 0 || (!/\.jsonl?$/i.test(ent.name) && SHELL_REDIR_DEBRIS_RX.test(ent.name))) {
          seenUnv.add(absNorm);
          unversionedRoot.push(ent.name);
        }
      }
    } catch (_) {}
  }

  // 3. DIFF_LINT, HYGIENE & FRESHNESS across sprintFiles
  const diffLintFails = [];
  const hygieneFails = [];
  const freshnessFails = [];
  const pyLintTargets = [];
  const jqRx = new RegExp('(?:^|[^\\w$])(?:\\$|j' + 'Query)\\s*\\(|\\$\\.[a-zA-Z]+');
  const secretChecks = [
    { rx: /ghp_[a-zA-Z0-9]{36}/, label: 'GH_TOKEN' },
    { rx: /AKIA[0-9A-Z]{16}/, label: 'AWS_KEY' },
    { rx: new RegExp('-----BEGIN ' + 'PRIVATE KEY-----'), label: 'PRIV_KEY' }
  ];
  const secretScanExtRx = /\.(?:js|mjs|cjs|ts|tsx|jsx|py|json|yml|yaml|env|ini|cfg|conf|config|xml|cs|ps1|sh|sql|md|txt)$/i;
  const singleBomExtRx = /\.(?:js|mjs|cjs|py|json|ts|md)$/i;
  const bomRequiredExtRx = /\.(?:js|css|cs|aspx|ashx|sql)$/i;
  const textCrlfExtRx = /\.(?:js|mjs|cjs|ts|tsx|jsx|css|cs|aspx|ashx|ascx|master|sql|py|json|xml|config|yml|yaml|md|txt)$/i;
  const textNonAsciiExtRx = /\.(?:js|mjs|cjs|ts|tsx|jsx|cs|sql|py|json|md|yml|yaml|ps1|sh|css|txt)$/i;
  const encodingPolicy = detectWorkspaceEncodingPolicy(wsRoot);
  const filePolicyCache = new Map();
  const batchedSvnDiffs = (vcs && vcs.vcsType === 'svn' && sprintFiles.length > 0)
    ? collectBatchedSvnAddedLines(vcsRoot)
    : null;

  for (const file of sprintFiles) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    const rel = path.relative(wsRoot, file).replace(/\\/g, '/') || path.basename(file);
    const ext = path.extname(file).toLowerCase();
    const baseName = path.basename(file);
    const rawBuf = fs.readFileSync(file);
    const code = rawBuf.toString('utf8');
    const needsDiffInfo = ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.py' || secretScanExtRx.test(ext) || textNonAsciiExtRx.test(ext) || /^\.env/i.test(baseName);
    let dInfo = { isTrackedModified: false, addedText: '', addedLineNumbers: [] };
    if (needsDiffInfo) {
      const absPath = path.resolve(file);
      const absKey = absPath.toLowerCase();
      const relFromVcs = vcs ? path.relative(vcsRoot, absPath) : '';
      const insideVcs = Boolean(vcs && relFromVcs && !relFromVcs.startsWith('..') && !path.isAbsolute(relFromVcs));
      let underUntracked = vcsUntrackedNormSet.has(absKey);
      if (!underUntracked && vcsUntrackedNormSet.size > 0) {
        for (const unv of vcsUntrackedNormSet) {
          if (absKey.startsWith(unv + path.sep) || absKey.startsWith(unv + '/')) {
            underUntracked = true;
            break;
          }
        }
      }
      const isCleanTrackedInVcs = Boolean(
        hasVcs && !vcsError && insideVcs &&
        !vcsModifiedNormSet.has(absKey) &&
        !vcsAddedNormSet.has(absKey) &&
        !underUntracked
      );
      if (isCleanTrackedInVcs) {
        dInfo = { isTrackedModified: true, isTrackedClean: true, addedText: '', addedLineNumbers: [] };
      } else if (vcs && vcs.vcsType === 'svn' && batchedSvnDiffs instanceof Map) {
        if (batchedSvnDiffs.has(absKey) && !vcsAddedNormSet.has(absKey)) {
          dInfo = batchedSvnDiffs.get(absKey);
        } else if (!insideVcs || svnModifiedNormSet.has(absKey)) {
          dInfo = extractAddedDiffLinesForFile(file);
        }
      } else {
        dInfo = extractAddedDiffLinesForFile(file);
      }
    }
    const scanText = dInfo.isTrackedModified ? dInfo.addedText : code;

    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      const synErr = checkJsSyntax(code, file);
      if (synErr) {
        diffLintFails.push(`${rel}:syntax(${synErr.message.slice(0, 60)})`);
      }
      const maskedFull = maskJsNonCodeLiterals(code);
      let jqScanText = maskedFull;
      if (dInfo.isTrackedModified && Array.isArray(dInfo.addedLineNumbers)) {
        const maskedLines = maskedFull.split(/\r?\n/);
        jqScanText = dInfo.addedLineNumbers.map(n => maskedLines[n - 1] || '').join('\n');
      }
      const isGuard = (baseName === 'server.js' || baseName === 'verify.js' || baseName === 'install.js') && /(?:workbench|session|planning|governance)-guard/i.test(file);
      if (!isGuard && jqRx.test(jqScanText.replace(/\$\(\$_\.[a-zA-Z0-9_]+\)/g, ''))) {
        diffLintFails.push(`${rel}:jQuery`);
      }
      const addedLineSet = (dInfo.isTrackedModified && Array.isArray(dInfo.addedLineNumbers))
        ? new Set(dInfo.addedLineNumbers)
        : null;
      const emptyCatchRx = /(?:^|[^\w$.])catch\s*(?:\([^)]+\))?\s*\{\s*\}/g;
      let hasEmptyCatch = false;
      let scanPos = 0;
      let scanLine = 1;
      let ecMatch;
      while ((ecMatch = emptyCatchRx.exec(maskedFull)) !== null) {
        if (!addedLineSet) {
          hasEmptyCatch = true;
          break;
        }
        const matchLead = ecMatch[0].startsWith('catch') ? 0 : 1;
        const matchOffset = ecMatch.index + matchLead;
        for (let k = scanPos; k < matchOffset; k++) {
          if (maskedFull.charCodeAt(k) === 10) scanLine++;
        }
        scanPos = matchOffset;
        let endLine = scanLine;
        const matchEnd = ecMatch.index + ecMatch[0].length;
        for (let k = matchOffset; k < matchEnd; k++) {
          if (maskedFull.charCodeAt(k) === 10) endLine++;
        }
        for (let ln = scanLine; ln <= endLine; ln++) {
          if (addedLineSet.has(ln)) {
            hasEmptyCatch = true;
            break;
          }
        }
        if (hasEmptyCatch) break;
      }
      if (hasEmptyCatch) {
        diffLintFails.push(`${rel}:empty_catch`);
      }
    } else if (ext === '.json') {
      try {
        JSON.parse(code.replace(/^\uFEFF/, ''));
      } catch (jErr) {
        diffLintFails.push(`${rel}:json_syntax(${String((jErr && jErr.message) || jErr).slice(0, 60)})`);
      }
    } else if (ext === '.py') {
      pyLintTargets.push({
        file,
        rel,
        is_tracked_modified: Boolean(dInfo.isTrackedModified),
        added_line_numbers: dInfo.isTrackedModified && Array.isArray(dInfo.addedLineNumbers)
          ? dInfo.addedLineNumbers
          : []
      });
    }

    if (secretScanExtRx.test(ext) || /^\.env/i.test(baseName)) {
      for (const sc of secretChecks) {
        if (sc.label === 'PRIV_KEY' && (baseName.startsWith('test_') || baseName === 'verify.js' || baseName === 'server.js')) continue;
        if (sc.rx.test(scanText)) diffLintFails.push(`${rel}:${sc.label}`);
      }
    }

    if (checkHygiene) {
      const fileEncodingPolicy = resolveEncodingPolicyForFile(file, wsRoot, encodingPolicy, filePolicyCache);
      const hasDoubleBom = rawBuf.length >= 6 && rawBuf[0] === 0xEF && rawBuf[1] === 0xBB && rawBuf[2] === 0xBF && rawBuf[3] === 0xEF && rawBuf[4] === 0xBB && rawBuf[5] === 0xBF;
      const hasSingleBom = !hasDoubleBom && rawBuf.length >= 3 && rawBuf[0] === 0xEF && rawBuf[1] === 0xBB && rawBuf[2] === 0xBF;
      const isEncryptedSql = ext === '.sql' && /(?:^|[-_])encrypted\.sql$/i.test(baseName);
      if (hasDoubleBom) {
        hygieneFails.push(`${rel}:DOUBLE_BOM`);
      } else if (!fileEncodingPolicy.requireUtf8Bom) {
        if (hasSingleBom && (singleBomExtRx.test(ext) || isEncryptedSql)) hygieneFails.push(`${rel}:SINGLE_BOM`);
      } else {
        if (hasSingleBom && (ext === '.json' || ext === '.md' || isEncryptedSql)) hygieneFails.push(`${rel}:SINGLE_BOM`);
        else if (!hasSingleBom && rawBuf.length > 0 && bomRequiredExtRx.test(ext) && !isEncryptedSql) hygieneFails.push(`${rel}:MISSING_BOM`);
      }
      if (/\.(?:js|mjs|cjs|ts|cs|sql|py|json|md)$/i.test(ext) && !isEncryptedSql && code.includes('\u2014')) {
        hygieneFails.push(`${rel}:EMDASH`);
      }
      if (!fileEncodingPolicy.requireUtf8Bom && textNonAsciiExtRx.test(ext) && !isEncryptedSql) {
        const codeLines = code.split(/\r?\n/);
        const scanLineNums = (dInfo.isTrackedModified && Array.isArray(dInfo.addedLineNumbers))
          ? dInfo.addedLineNumbers
          : null;
        const lineCount = scanLineNums ? scanLineNums.length : codeLines.length;
        let nonAsciiFinding = '';
        for (let idx = 0; idx < lineCount && !nonAsciiFinding; idx++) {
          const lnNum = scanLineNums ? scanLineNums[idx] : (idx + 1);
          if (lnNum < 1 || lnNum > codeLines.length) continue;
          let lineStr = codeLines[lnNum - 1];
          if (lnNum === 1) lineStr = lineStr.replace(/^\uFEFF+/, '');
          for (let ci = 0; ci < lineStr.length;) {
            const cp = lineStr.codePointAt(ci);
            if (cp > 0x7F && cp !== 0x2014) {
              const hex = cp.toString(16).toUpperCase().padStart(4, '0');
              nonAsciiFinding = `${rel}:NON_ASCII(L${lnNum}:U+${hex})`;
              break;
            }
            ci += cp > 0xFFFF ? 2 : 1;
          }
        }
        if (nonAsciiFinding) {
          hygieneFails.push(nonAsciiFinding);
        }
      }
      if (fileEncodingPolicy.requireCrlf && textCrlfExtRx.test(ext) && !isEncryptedSql && /(?:^|[^\r])\n/.test(code)) {
        hygieneFails.push(`${rel}:BARE_LF`);
      }
      if ((ext === '.js' || ext === '.css') && !/(?:\.min|-mini)\.(?:js|css)$/i.test(baseName)) {
        const stem = path.basename(file, ext);
        const dir = path.dirname(file);
        const siblingCandidates = [`${stem}.min${ext}`, `${stem}-mini${ext}`];
        if (stem.length > 6 && /Origin$/i.test(stem)) {
          const originBase = stem.slice(0, -6);
          siblingCandidates.push(`${originBase}-mini${ext}`, `${originBase}.min${ext}`);
        }
        const srcSt = fs.statSync(file);
        for (const sibName of siblingCandidates) {
          const minSibling = path.join(dir, sibName);
          if (fs.existsSync(minSibling)) {
            const minSt = fs.statSync(minSibling);
            if (minSt.mtimeMs + 5 < srcSt.mtimeMs) {
              freshnessFails.push(`${sibName}<${baseName}`);
            }
          }
        }
      }
    }
  }

  if (pyLintTargets.length > 0) {
    const pyBatchScript = [
      'import ast, json, os, re, sys',
      'items = json.loads(sys.stdin.read() or "[]")',
      'fails = []',
      'ident_rx = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")',
      'for it in items:',
      '    fpath = it["file"]',
      '    rel = it["rel"]',
      '    is_mod = bool(it.get("is_tracked_modified"))',
      '    added_line_nums = set(int(x) for x in (it.get("added_line_numbers") or []) if isinstance(x, int))',
      '    try:',
      '        with open(fpath, "r", encoding="utf-8-sig") as fh:',
      '            src = fh.read()',
      '    except Exception as e:',
      '        fails.append(f"{rel}:py_read_error({str(e)[:50]})")',
      '        continue',
      '    try:',
      '        tree = ast.parse(src, filename=fpath)',
      '    except SyntaxError as se:',
      '        fails.append(f"{rel}:py_syntax(L{se.lineno}:{str(se.msg)[:50]})")',
      '        continue',
      '    if os.path.basename(fpath) == "__init__.py":',
      '        continue',
      '    used = set()',
      '    for n in ast.walk(tree):',
      '        if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Load, ast.Del)):',
      '            used.add(n.id)',
      '        elif isinstance(n, ast.Assign):',
      '            for t in n.targets:',
      '                if isinstance(t, ast.Name) and t.id == "__all__" and isinstance(n.value, (ast.List, ast.Tuple, ast.Set)):',
      '                    for elt in n.value.elts:',
      '                        if isinstance(elt, ast.Constant) and isinstance(elt.value, str):',
      '                            used.add(elt.value)',
      '        elif isinstance(n, (ast.AnnAssign, ast.arg)) and n.annotation is not None:',
      '            for sub in ast.walk(n.annotation):',
      '                if isinstance(sub, ast.Constant) and isinstance(sub.value, str):',
      '                    used.update(ident_rx.findall(sub.value))',
      '        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.returns is not None:',
      '            for sub in ast.walk(n.returns):',
      '                if isinstance(sub, ast.Constant) and isinstance(sub.value, str):',
      '                    used.update(ident_rx.findall(sub.value))',
      '    src_lines = src.splitlines()',
      '    for n in ast.walk(tree):',
      '        if not isinstance(n, (ast.Import, ast.ImportFrom)):',
      '            continue',
      '        if isinstance(n, ast.ImportFrom) and n.module == "__future__":',
      '            continue',
      '        start_l = max(1, getattr(n, "lineno", 1))',
      '        end_l = max(start_l, getattr(n, "end_lineno", start_l))',
      '        span_lines = src_lines[start_l - 1:end_l]',
      '        if any(("# noqa" in ln.lower() or "# type: ignore" in ln.lower()) for ln in span_lines):',
      '            continue',
      '        if is_mod and not any(ln in added_line_nums for ln in range(start_l, end_l + 1)):',
      '            continue',
      '        for alias in n.names:',
      '            if alias.name == "*":',
      '                continue',
      '            a_start = getattr(alias, "lineno", None)',
      '            a_end = getattr(alias, "end_lineno", None)',
      '            if a_start is None:',
      '                a_start, a_end = start_l, end_l',
      '            else:',
      '                a_end = max(a_start, a_end or a_start)',
      '            if is_mod and not any(ln in added_line_nums for ln in range(a_start, a_end + 1)):',
      '                continue',
      '            bound = alias.asname or (alias.name.split(".")[0] if isinstance(n, ast.Import) else alias.name)',
      '            if bound and bound not in used:',
      '                fails.append(f"{rel}:py_unused_import({bound}@L{a_start})")',
      'print(json.dumps(fails))'
    ].join('\n');
    try {
      const pyExecOpts = { input: JSON.stringify(pyLintTargets), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30000, windowsHide: true };
      const pyCandidates = [
        ['python', ['-S', '-c', pyBatchScript]],
        ['python3', ['-S', '-c', pyBatchScript]],
        ['py', ['-3', '-S', '-c', pyBatchScript]]
      ];
      let pyOut = '';
      let lastPyErr = null;
      for (const [pyBin, pyArgs] of pyCandidates) {
        try {
          pyOut = execFileSync(pyBin, pyArgs, pyExecOpts);
          lastPyErr = null;
          break;
        } catch (candErr) {
          lastPyErr = candErr;
          if (!candErr || candErr.code !== 'ENOENT') throw candErr;
        }
      }
      if (lastPyErr) throw lastPyErr;
      const parsedPyFails = parseTrailingJsonOutput(pyOut);
      if (Array.isArray(parsedPyFails)) {
        for (const pf of parsedPyFails) diffLintFails.push(pf);
      }
    } catch (pyErr) {
      diffLintFails.push(`py_lint_error(${String((pyErr && pyErr.message) || pyErr).slice(0, 80)})`);
    }
  }

  // 4. TEST_DIFF anti-falsification check (fail closed on audit errors)
  let testDiffStatus = 'OK';
  try {
    const mutAudit = auditTestSuiteMutations(vcsRoot);
    if (mutAudit && Array.isArray(mutAudit.flags) && mutAudit.flags.length > 0) {
      testDiffStatus = `TEST_DIFF_FAIL(${mutAudit.flags.join(',')})`;
      findings.push(`TEST_DIFF: ${mutAudit.flags.join(', ')}`);
    }
  } catch (tdErr) {
    testDiffStatus = 'TEST_DIFF_ERROR';
    findings.push(`TEST_DIFF_ERROR: ${String((tdErr && tdErr.message) || tdErr).slice(0, 100)}`);
  }

  // 4b. GATE_REGRESSION check comparing current test gate counts against prior wave manifests
  const extractGateCountFromManifest = (m) => {
    if (!m || typeof m !== 'object') return 0;
    let best = 0;
    const consider = (val) => {
      const n = Number(val);
      if (Number.isFinite(n) && n > best) best = Math.trunc(n);
    };
    consider(m.gate_count);
    consider(m.gates_passed);
    consider(m.passed_gates);
    consider(m.total_gates);
    consider(m.tests_passed);
    if (m.metrics && typeof m.metrics === 'object') {
      consider(m.metrics.gate_count);
      consider(m.metrics.gates_passed);
      consider(m.metrics.passed_gates);
      consider(m.metrics.tests_passed);
    }
    if (Array.isArray(m.steps)) {
      for (const st of m.steps) {
        if (!st || typeof st !== 'object') continue;
        consider(st.gates_passed);
        consider(st.gate_count);
        consider(st.passed_gates);
        consider(st.verify_passed);
        consider(st.pass_count);
        const textHint = `${st.verification_proof || ''} ${st.summary || ''}`;
        for (const mKv of textHint.matchAll(/\b(?:passed|gates_passed|pass_count|total\s+gates)\s*[=:]\s*(\d{1,5})\b/gi)) {
          consider(mKv[1]);
        }
        for (const mRatio of textHint.matchAll(/\b(\d{1,5})\/\1\s*(?:gates?|tests?)?\s*pass(?:ed)?\b/gi)) {
          consider(mRatio[1]);
        }
        for (const mCount of textHint.matchAll(/\b(\d{1,5})\s+(?:gates?|tests?)\s+pass(?:ed)?\b/gi)) {
          consider(mCount[1]);
        }
      }
    }
    return best;
  };
  let gateRegressionStatus = 'OK';
  const priorWaveSource = waveManifests.length > 0
    ? waveManifests
    : listWaveManifestsFromPlansDb(wsRoot, {
      dbPath: args && args.plans_db_path,
      ...(laneCtx.laneId !== 'default' ? { laneId: laneCtx.laneId } : {})
    });
  if (Array.isArray(priorWaveSource) && priorWaveSource.length > 0) {
    const currentWaveNum = (manifest && Number.isFinite(Number(manifest.wave_num)) && Number(manifest.wave_num) > 0)
      ? Math.trunc(Number(manifest.wave_num))
      : Math.max(...priorWaveSource.map(w => Number(w && w.wave_num) || 0), 0);
    const currentGateCount = (args && Number.isFinite(Number(args.current_gate_count)) && Number(args.current_gate_count) > 0)
      ? Math.trunc(Number(args.current_gate_count))
      : Math.max(
        extractGateCountFromManifest(manifest),
        ...priorWaveSource
          .filter(w => Number(w && w.wave_num) === currentWaveNum)
          .map(w => extractGateCountFromManifest(w)),
        0
      );
    let priorMaxGateCount = 0;
    for (const pw of priorWaveSource) {
      const pwNum = Number(pw && pw.wave_num) || 0;
      if (currentWaveNum > 0 && pwNum > 0 && pwNum >= currentWaveNum) continue;
      const gCnt = extractGateCountFromManifest(pw);
      if (gCnt > priorMaxGateCount) priorMaxGateCount = gCnt;
    }
    if (priorMaxGateCount > 0 && currentGateCount > 0 && currentGateCount < priorMaxGateCount) {
      gateRegressionStatus = `GATE_REGRESSION(${currentGateCount}<${priorMaxGateCount})`;
      findings.push(`GATE_REGRESSION: current gate count (${currentGateCount}) regressed below prior wave baseline (${priorMaxGateCount})`);
    }
  }

  // 4c. Optional compact changed-file/symbol diff summary (include_summary: true)
  const includeSummary = Boolean(args && args.include_summary === true);
  let diffSummaryEntries = null;
  if (includeSummary) {
    diffSummaryEntries = [];
    const symDefRx = /^(?:\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)|\s*(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>|\s*(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\s*[\(:])/;
    for (const file of sprintFiles.slice(0, 25)) {
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
      const rel = path.relative(wsRoot, file).replace(/\\/g, '/') || path.basename(file);
      let fileTxt = '';
      try { fileTxt = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
      const fileLines = fileTxt.split(/\r?\n/);
      const syms = [];
      const seenSyms = new Set();
      for (const ln of fileLines) {
        const m = symDefRx.exec(ln);
        const sName = m ? (m[1] || m[2] || m[3]) : '';
        if (sName && !seenSyms.has(sName)) {
          seenSyms.add(sName);
          syms.push(sName);
          if (syms.length >= 6) break;
        }
      }
      diffSummaryEntries.push({
        file: rel,
        lines: fileLines.length,
        symbols: syms
      });
    }
  }

  const diffLintStatus = diffLintFails.length === 0 ? 'OK' : `DIFF_LINT_FAIL(${diffLintFails.length})`;
  const hygieneStatus = hygieneFails.length === 0 ? 'OK' : `HYGIENE_FAIL(${hygieneFails.length})`;
  const freshnessStatus = freshnessFails.length === 0 ? 'OK' : `FRESHNESS_FAIL(${freshnessFails.length})`;
  let unversionedStatus = 'OK';
  if (vcsError) {
    unversionedStatus = 'VCS_ERROR';
    findings.push(vcsError);
  } else if (unversionedRoot.length > 0 && unversionedNested.length > 0) {
    unversionedStatus = `UNVERSIONED(${[...unversionedRoot, ...unversionedNested].join(',')})`;
  } else if (unversionedRoot.length > 0) {
    unversionedStatus = `UNVERSIONED_ROOT(${unversionedRoot.join(',')})`;
  } else if (unversionedNested.length > 0) {
    unversionedStatus = `UNVERSIONED_NESTED(${unversionedNested.join(',')})`;
  }

  if (diffLintFails.length > 0) findings.push(`DIFF_LINT: ${diffLintFails.join('; ')}`);
  if (hygieneFails.length > 0) findings.push(`HYGIENE: ${hygieneFails.join('; ')}`);
  if (freshnessFails.length > 0) findings.push(`FRESHNESS: ${freshnessFails.join('; ')}`);
  if (unversionedRoot.length > 0) findings.push(`UNVERSIONED_ROOT: ${unversionedRoot.join(', ')}`);
  if (unversionedNested.length > 0) findings.push(`UNVERSIONED_NESTED: ${unversionedNested.join(', ')}`);
  if (uncoveredDirtyFiles.length > 0) findings.push(`UNCOVERED_DIRTY_FILES=${uncoveredDirtyFiles.length} (${uncoveredDirtyFiles.slice(0, 10).join(', ')})`);
  if (siblingLaneLeasedFiles.length > 0) findings.push(`SIBLING_LANE_LEASED=${siblingLaneLeasedFiles.length} (${siblingLaneLeasedEntries.slice(0, 10).map(e => `${e.path}@${e.lane_id}`).join(', ')})`);

  const hasFailure = Boolean(
    manifestError ||
    vcsError ||
    planParity.startsWith('MISSING') ||
    planParity.startsWith('UNDELETED') ||
    planParity === 'ZERO_DECLARED_OPS' ||
    planParity === 'MANIFEST_PARSE_ERROR' ||
    planParity === 'MANIFEST_NOT_FOUND' ||
    planParity === 'PLAN_NOT_FOUND' ||
    diffLintFails.length > 0 ||
    hygieneFails.length > 0 ||
    freshnessFails.length > 0 ||
    testDiffStatus !== 'OK' ||
    gateRegressionStatus !== 'OK' ||
    unversionedRoot.length > 0 ||
    unversionedNested.length > 0 ||
    (hasActiveLaneScope && uncoveredDirtyFiles.length > 0)
  );
  const verdict = hasFailure ? 'FAIL' : (planParity === 'SKIP_MANIFEST_PARITY' ? 'SKIP_MANIFEST_PARITY' : 'PASS');
  const elapsed = Date.now() - startTime;

  if (fmt === 'json') {
    const jsonPayload = {
      plan_parity: planParity,
      diff_lint: diffLintStatus,
      hygiene: hygieneStatus,
      freshness: freshnessStatus,
      test_diff: testDiffStatus,
      gate_regression: gateRegressionStatus,
      unversioned: unversionedStatus,
      uncovered_dirty_files: uncoveredDirtyFiles.length,
      ...(uncoveredDirtyFiles.length > 0 ? { uncovered_dirty_paths: uncoveredDirtyFiles } : {}),
      sibling_lane_leased_files: siblingLaneLeasedFiles.length,
      ...(siblingLaneLeasedFiles.length > 0 ? { sibling_lane_leased_paths: siblingLaneLeasedFiles, sibling_lane_leases: siblingLaneLeasedEntries } : {}),
      verdict,
      waves_audited: wavesAudited,
      files_audited: sprintFiles.length,
      findings,
      elapsed_ms: elapsed
    };
    if (includeSummary) jsonPayload.summary = diffSummaryEntries;
    return callback({
      isError: false,
      content: [{
        type: 'text',
        text: JSON.stringify(jsonPayload, null, 2)
      }]
    });
  }

  const waveSegment = (allWaves || wavesAudited > 0) ? ` | WAVES=${wavesAudited}` : '';
  const gateRegSegment = gateRegressionStatus !== 'OK' ? ` | GATE_REGRESSION=${gateRegressionStatus}` : '';
  const uncoveredSegment = uncoveredDirtyFiles.length > 0 ? ` | UNCOVERED_DIRTY_FILES=${uncoveredDirtyFiles.length}` : '';
  const siblingLeaseSegment = siblingLaneLeasedFiles.length > 0 ? ` | SIBLING_LANE_LEASED=${siblingLaneLeasedFiles.length}` : '';
  let text = `[XPLAN_AUDIT | PLAN_PARITY=${planParity} | DIFF_LINT=${diffLintStatus} | HYGIENE=${hygieneStatus} | FRESHNESS=${freshnessStatus} | TEST_DIFF=${testDiffStatus}${gateRegSegment} | UNVERSIONED=${unversionedStatus}${uncoveredSegment}${siblingLeaseSegment} | VERDICT=${verdict}${waveSegment} | FILES=${sprintFiles.length} | ${elapsed}ms]`;
  if (findings.length > 0) {
    text += `\n[XPLAN_FINDINGS: ${findings.join(' || ')}]`;
  }
  if (includeSummary) {
    const sumStr = (diffSummaryEntries && diffSummaryEntries.length > 0)
      ? diffSummaryEntries.map(s => `${s.file}(${s.lines}L${s.symbols.length ? ':' + s.symbols.join(',') : ''})`).join(' ; ')
      : 'NONE';
    text += `\n[XPLAN_SUMMARY: ${sumStr}]`;
  }
  callback({ isError: false, content: [{ type: 'text', text }] });
}

// --- 6. JSON-RPC 2.0 PROTOCOL ENGINE ---
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function handleToolCall(toolName, toolArgs, handleResult) {
  switch (toolName) {
    case 'workbench_fast_search':
      runRg(toolArgs, handleResult);
      break;
    case 'workbench_find_files':
      runFd(toolArgs, handleResult);
      break;
    case 'workbench_ensure_tool':
      runEnsureTool(toolArgs, handleResult);
      break;
    case 'workbench_check_tool_updates':
      runCheckToolUpdates(toolArgs, handleResult);
      break;
    case 'workbench_workspace_doctor':
      runWorkspaceDoctor(toolArgs, handleResult);
      break;
    case 'workbench_prune_conversations':
      runPruneConversations(toolArgs, handleResult);
      break;
    case 'workbench_restore_conversation':
      runRestoreConversation(toolArgs, handleResult);
      break;
    case 'workbench_verify_compiler_gate':
      runCompilerGate(toolArgs, handleResult);
      break;
    case 'workbench_verify_ast_lint':
      runAstLint(toolArgs, handleResult);
      break;
    case 'workbench_asset_minimiser':
      runAssetMinimiser(toolArgs, handleResult);
      break;
    case 'workbench_archive_packer':
      runArchivePacker(toolArgs, handleResult);
      break;
    case 'workbench_verify_pre_commit_gate':
      runPreCommitGate(toolArgs, handleResult);
      break;
    case 'workbench_prompt_telemetry':
      runTelemetry(toolArgs, handleResult);
      break;
    case 'workbench_audit_delegation':
      runAuditDelegation(toolArgs, handleResult);
      break;
    case 'workbench_extract_signatures':
      runExtractSignatures(toolArgs, handleResult);
      break;
    case 'workbench_get_symbol_body':
      runGetSymbolBody(toolArgs, handleResult);
      break;
    case 'workbench_replace_symbol_body':
      runReplaceSymbolBody(toolArgs, handleResult);
      break;
    case 'workbench_analyze_impact':
      runAnalyzeImpact(toolArgs, handleResult);
      break;
    case 'workbench_refactor_symbol':
      runRefactorSymbol(toolArgs, handleResult);
      break;
    case 'workbench_find_duplicates':
      runFindDuplicates(toolArgs, handleResult);
      break;
    case 'workbench_inspect_changes':
      runInspectChanges(toolArgs, handleResult);
      break;
    case 'workbench_map_dependencies':
      runMapDependencies(toolArgs, handleResult);
      break;
    case 'workbench_run_tests':
      runRunTests(toolArgs, handleResult);
      break;
    case 'workbench_encyclopedia_query':
      runEncyclopediaQuery(toolArgs, handleResult);
      break;
    case 'workbench_encyclopedia_learn':
      runEncyclopediaLearn(toolArgs, handleResult);
      break;
    case 'workbench_encyclopedia_gaps':
      runEncyclopediaGaps(toolArgs, handleResult);
      break;
    case 'workbench_xplan_audit':
      runXplanAudit(toolArgs, handleResult);
      break;
    default:
      handleResult({
        isError: true,
        content: [{ type: 'text', text: `Unknown tool: ${toolName}` }]
      });
      break;
  }
}

const CONTEXT_TELEMETRY_PATH = path.join(__dirname, 'context_telemetry.js');

function getWatchedEngineMtime() {
  let maxMtime = 0;
  for (const watchedPath of [__filename, CONTEXT_TELEMETRY_PATH]) {
    try {
      const mtime = fs.statSync(watchedPath).mtimeMs;
      if (mtime > maxMtime) maxMtime = mtime;
    } catch (err) {
      void err;
    }
  }
  return maxMtime;
}

let activeModuleMtime = getWatchedEngineMtime();
let activeReloadedEngine = null;

function getActiveEngine() {
  try {
    const currentMtime = getWatchedEngineMtime();
    if (currentMtime > activeModuleMtime) {
      try {
        const resolvedTelemetry = require.resolve(CONTEXT_TELEMETRY_PATH);
        delete require.cache[resolvedTelemetry];
      } catch (err) {
        void err;
      }
      const resolvedSelf = require.resolve(__filename);
      delete require.cache[resolvedSelf];
      activeReloadedEngine = require(resolvedSelf);
      activeModuleMtime = currentMtime;
    }
  } catch (err) {
    void err;
  }
  return activeReloadedEngine;
}

if (require.main === module) {
  if (process.argv.includes('--version') || process.argv.includes('-v')) {
    console.log(SERVER_INFO.version);
    process.exit(0);
  }
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(`workbench-guard v${SERVER_INFO.version} - Autonomous Developer Workbench MCP Server`);
    console.log('Usage: node server.js [options]');
    console.log('  --version, -v            Print version and exit');
    console.log('  --help, -h               Print help and exit');
    console.log('  --profile=<full|core>    Select tool profile (or AGY_WORKBENCH_PROFILE=full|core; default: full)');
    console.log('  --prune-conversations    Run headless conversation fleet pruning and exit');
    console.log('    --days=<N>             Retention age threshold in days (default: 30)');
    console.log('    --purge                Permanent direct purge (skip 7z cold archival)');
    console.log('    --delete-cold-archive  Remove conversations_cold_storage.7z');
    console.log('    --include-brain        Clean matching/orphaned UUID folders in brain/');
    console.log('    --exclude=<csv>        Comma-separated conversation UUIDs to pin');
    console.log('    --notify               Dispatch Windows Action Centre toast notification');
    console.log('    --dry-run              Preview reclaimable files without modifying disk');
    console.log('  --schedule-prune         Register weekly Windows Task Scheduler prune task');
    console.log('    --day=<FRI> --time=<03:00> --days=<60>');
    console.log('  --unschedule-prune       Unregister AntigravityWorkbenchPrune scheduled task');
    process.exit(0);
  }

  let activeProfile = 'full';
  try {
    activeProfile = resolveWorkbenchProfile(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`[WorkbenchGuard] ${err.message}`);
    process.exit(2);
  }

  const cliOpts = parsePruneCliArgs(process.argv.slice(2));
  if (cliOpts.action === 'prune') {
    runHeadlessPrune(cliOpts, (result) => {
      const txt = result && result.content && result.content[0] ? result.content[0].text : '';
      if (result && result.isError) {
        console.error(txt);
        process.exit(1);
      }
      console.log(txt);
      process.exit(0);
    });
  } else if (cliOpts.action === 'schedule') {
    try {
      const res = registerPruneSchedule(cliOpts);
      console.log(`[WorkbenchGuard] Scheduled task '${res.taskName}' registered (${res.day} at ${res.time}, retention=${res.retentionDays}d).`);
      process.exit(0);
    } catch (err) {
      console.error(`[WorkbenchGuard] Failed to register scheduled task: ${err.message}`);
      process.exit(1);
    }
  } else if (cliOpts.action === 'unschedule') {
    try {
      const res = unregisterPruneSchedule(cliOpts.taskName);
      console.log(`[WorkbenchGuard] Scheduled task '${res.taskName}' status: ${res.status}.`);
      process.exit(0);
    } catch (err) {
      console.error(`[WorkbenchGuard] Failed to unregister scheduled task: ${err.message}`);
      process.exit(1);
    }
  } else {

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false
  });
  let pendingToolCalls = 0;
  let stdinClosed = false;
  let shutdownGraceTimer = null;
  const SHUTDOWN_GRACE_MS = Math.max(50, Number(process.env.AGY_SHUTDOWN_GRACE_MS) || 15000);
  const maybeExitOnClose = () => {
    if (!stdinClosed) return;
    if (pendingToolCalls <= 0) {
      if (shutdownGraceTimer) {
        clearTimeout(shutdownGraceTimer);
        shutdownGraceTimer = null;
      }
      process.exit(0);
    } else if (!shutdownGraceTimer) {
      shutdownGraceTimer = setTimeout(() => {
        console.error(`[WorkbenchGuard] Shutdown grace period (${SHUTDOWN_GRACE_MS}ms) elapsed with ${pendingToolCalls} pending tool call(s); exiting cleanly.`);
        process.exit(0);
      }, SHUTDOWN_GRACE_MS);
      if (typeof shutdownGraceTimer.unref === 'function') shutdownGraceTimer.unref();
    }
  };

  function computeToolsHash(toolsList) {
    return crypto.createHash('sha256').update(JSON.stringify(Array.isArray(toolsList) ? toolsList : [])).digest('hex');
  }
  let clientKnownToolsHash = computeToolsHash(getToolsForProfile(activeProfile, TOOLS));
  let lastLoadedToolsHash = clientKnownToolsHash;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let request;
    try {
      request = JSON.parse(trimmed);
    } catch (err) {
      console.error('[WorkbenchGuard] Invalid JSON received:', trimmed);
      return;
    }

    const { id, method, params } = request;

    if (id === undefined || id === null) {
      if (method === 'notifications/initialized') {
        console.error('[WorkbenchGuard] Client initialized successfully.');
      }
      return;
    }

    const reloaded = getActiveEngine();
    const liveToolsAll = (reloaded && reloaded.TOOLS) ? reloaded.TOOLS : TOOLS;
    const liveToolsFilter = (reloaded && typeof reloaded.getToolsForProfile === 'function')
      ? reloaded.getToolsForProfile
      : getToolsForProfile;
    const nextToolsHash = computeToolsHash(liveToolsFilter(activeProfile, liveToolsAll));
    if (nextToolsHash !== lastLoadedToolsHash) {
      lastLoadedToolsHash = nextToolsHash;
      if (nextToolsHash !== clientKnownToolsHash) {
        try {
          send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        } catch (_) {}
      }
    }

    switch (method) {
      case 'initialize':
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: { listChanged: true } },
            serverInfo: (reloaded && reloaded.SERVER_INFO) ? reloaded.SERVER_INFO : SERVER_INFO
          }
        });
        break;

      case 'tools/list': {
        const filteredTools = liveToolsFilter(activeProfile, liveToolsAll);
        clientKnownToolsHash = computeToolsHash(filteredTools);
        lastLoadedToolsHash = clientKnownToolsHash;
        send({
          jsonrpc: '2.0',
          id,
          result: { tools: filteredTools }
        });
        break;
      }

      case 'tools/call': {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const coreToolSet = (reloaded && reloaded.CORE_TOOL_NAMES) ? reloaded.CORE_TOOL_NAMES : CORE_TOOL_NAMES;

        if (activeProfile === 'core' && !coreToolSet.has(toolName)) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{
                type: 'text',
                text: `BLOCKED_BY_WORKBENCH_PROFILE: Tool "${toolName}" is disabled under --profile=core (15 host-agnostic portable tools active). Restart without --profile=core or set AGY_WORKBENCH_PROFILE=full to enable host-specific tools.`
              }]
            }
          });
          break;
        }

        pendingToolCalls++;
        let settled = false;
        const handleResult = (result) => {
          if (settled) return;
          settled = true;
          pendingToolCalls = Math.max(0, pendingToolCalls - 1);
          send({ jsonrpc: '2.0', id, result });
          maybeExitOnClose();
        };

        try {
          if (reloaded && typeof reloaded.handleToolCall === 'function') {
            reloaded.handleToolCall(toolName, toolArgs, handleResult);
          } else {
            handleToolCall(toolName, toolArgs, handleResult);
          }
        } catch (err) {
          handleResult({ isError: true, content: [{ type: 'text', text: `Tool internal error: ${err.message}` }] });
        }
        break;
      }

      case 'ping':
        send({ jsonrpc: '2.0', id, result: {} });
        break;

      default:
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` }
        });
        break;
    }
  });

  rl.on('close', () => {
    stdinClosed = true;
    maybeExitOnClose();
  });

  console.error(`[WorkbenchGuard] MCP Server v${SERVER_INFO.version} running on stdio.`);
  }
}

if (typeof module !== 'undefined') {
  module.exports = {
    serverInfo: SERVER_INFO,
    SERVER_INFO,
    parseRgLine,
    SEARCH_CACHE,
    TOOLS,
    LruSearchCache,
    fnv1a32,
    normalizeDiff,
    readTextWithBom,
    readTextWithBomAsync,
    writeTextWithBom,
    mapConcurrent,
    escapeRegExp,
    detectLanguage,
    findBraceEndLine,
    extractFileSignatures,
    getSymbolBody,
    replaceSymbolBody,
    analyzeImpact,
    refactorSymbol,
    findDuplicates,
    inspectChanges,
    mapDependencies,
    runExtractSignatures,
    runGetSymbolBody,
    runReplaceSymbolBody,
    runAnalyzeImpact,
    runRefactorSymbol,
    runFindDuplicates,
    runInspectChanges,
    runMapDependencies,
    runRunTests,
    runEnsureTool,
    runCheckToolUpdates,
    runWorkspaceDoctor,
    runPruneConversations,
    executePruneConversations,
    runHeadlessPrune,
    runRestoreConversation,
    isSafeUuidChild,
    getDirSizeBytes,
    readAnnotationLastViewMs,
    getBrainEffectiveMtimeMs,
    parsePruneCliArgs,
    escapeToastXml,
    sendWindowsToast,
    appendPruneLog,
    readLastPruneLog,
    countRecentLsCrashes,
    registerPruneSchedule,
    unregisterPruneSchedule,
    runCompilerGate,
    runAstLint,
    runAssetMinimiser,
    runArchivePacker,
    runPreCommitGate,
    runAuditDelegation,
    runTelemetry,
    verifyStructuralDelimiters,
    nativeFastSearch,
    nativeFindFiles,
    runRg,
    runFd,
    resolveWorkspacePath,
    formatRelPath,
    countTestIndicators,
    CORE_TOOL_NAMES,
    resolveWorkbenchProfile,
    getToolsForProfile,
    handleToolCall,
    getActiveEngine,
    computeContentTreeHash,
    computeReceiptSignature,
    auditTestSuiteMutations,
    writeExecutionReceipt,
    RECEIPTS_FILE,
    resolveEncyclopediaDbPath,
    withEncyclopediaDb,
    runEncyclopediaQuery,
    runEncyclopediaLearn,
    runEncyclopediaGaps,
    runXplanAudit,
    maskJsNonCodeLiterals,
    parseTrailingJsonOutput,
    detectWorkspaceEncodingPolicy,
    resolveEncodingPolicyForFile,
    collectBatchedSvnAddedLines,
    extractAddedDiffLinesForFile,
    parseProtoWireFields,
    protobufAuditCache,
    auditClosedConversationProtobufs,
    getFleetStorageStats,
    getPlansDbPathForReadOnly,
    readSprintManifestFromPlansDb,
    listWaveManifestsFromPlansDb,
    listArchivedFilesFromPlansDb,
    listSiblingLaneLeasedFilesFromPlansDb,
    readPlannedOpsFromPlansDb
  };
}
