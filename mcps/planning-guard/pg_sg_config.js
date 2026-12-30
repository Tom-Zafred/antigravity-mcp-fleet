/**
 * planning-guard v7.0.1 - L1a Session Config, Pricing & File Hygiene (pg_sg_config.js)
 * Architecture: Acyclic L1a module (Node builtins + ./plans_db_contract, <=340L)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { computeWorkspaceHash } = require('./plans_db_contract');

const SERVER_VERSION = '2.10.1';
const PARENT_PID_AT_BOOT = process.ppid;
const HOST_MEMORY_TTL_MS = 60000;
const HEAVY_CONTEXT_MIGRATE_BYTES = 160 * 1024;
const HEAVY_HELIUM_UPSHIFT_BYTES = HEAVY_CONTEXT_MIGRATE_BYTES;
const HEAVY_HYDROGEN_UPSHIFT_BYTES = HEAVY_CONTEXT_MIGRATE_BYTES;

let discoveryCache = { result: null, expiresAt: 0 };
const storageStatCache = new Map();

function resolveHomeDir(opts) {
  if (opts && typeof opts.homeDir === 'string' && opts.homeDir.trim()) return opts.homeDir.trim();
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function getSessionConfigPaths(opts = {}) {
  const homeDir = resolveHomeDir(opts);
  const antigravityDir = path.join(homeDir, '.gemini', 'antigravity');
  const configDir = path.join(homeDir, '.gemini', 'config', 'chat-migrate');
  const planningGuardDir = path.join(antigravityDir, 'planning-guard');
  const legacyHealthDir = path.join(antigravityDir, 'session-guard');
  const healthDir = planningGuardDir;
  const pgTail = path.join(planningGuardDir, 'last_ls_exit_tail.log');
  const legacyTail = path.join(legacyHealthDir, 'last_ls_exit_tail.log');
  const lsExitTailFile = (fs.existsSync(pgTail) || !fs.existsSync(legacyTail)) ? pgTail : legacyTail;
  const pgWatermarks = path.join(planningGuardDir, 'reanchor_watermarks.json');
  const legacyWatermarks = path.join(legacyHealthDir, 'reanchor_watermarks.json');
  const watermarksFile = (fs.existsSync(pgWatermarks) || !fs.existsSync(legacyWatermarks)) ? pgWatermarks : legacyWatermarks;
  return {
    homeDir, antigravityDir,
    brainDir: path.join(antigravityDir, 'brain'),
    conversationsDir: path.join(antigravityDir, 'conversations'),
    daemonDir: path.join(antigravityDir, 'daemon'),
    pluginsDir: path.join(homeDir, '.gemini', 'config', 'plugins'),
    configDir, channelsDir: path.join(configDir, 'channels'), workspacesDir: path.join(configDir, 'workspaces'),
    latestFile: path.join(configDir, 'latest.json'), lineageLedgerFile: path.join(configDir, 'lineage_ledger.jsonl'),
    planningGuardDir, legacyHealthDir, healthDir, healthStatusFile: path.join(healthDir, 'health_status.json'),
    watermarksFile, lsExitTailFile
  };
}

function getModelEconomicLimits(tierCode, isAdvisory) {
  switch (tierCode) {
    case 'N4H': return { warnTurns: 16, ceilTurns: 22, warnKb: 220, ceilKb: 300, warnTokens: 155000, ceilTokens: 180000, upMigrateTokens: 145000, warnEtr: 2, warnOutTokens: null };
    case 'N4X': return { warnTurns: 10, ceilTurns: 14, warnKb: 180, ceilKb: 240, warnTokens: 120000, ceilTokens: 160000, upMigrateTokens: 100000, warnEtr: 2, warnOutTokens: 60000 };
    case 'C4H':
    case 'C4M': return { warnTurns: 16, ceilTurns: 22, warnKb: 220, ceilKb: 300, warnTokens: 130000, ceilTokens: 170000, upMigrateTokens: 120000, warnEtr: 2, warnOutTokens: null };
    case 'HE4X':
    case 'H4X': return { warnTurns: 26, ceilTurns: 36, warnKb: 250, ceilKb: 320, warnTokens: 180000, ceilTokens: 220000, upMigrateTokens: 170000, warnEtr: 3, warnOutTokens: 60000 };
    case 'HE4H':
    case 'H4H': return { warnTurns: 32, ceilTurns: 44, warnKb: 280, ceilKb: 350, warnTokens: 190000, ceilTokens: 230000, upMigrateTokens: 180000, warnEtr: 3, warnOutTokens: null };
    case 'RET': return { warnTurns: 1, ceilTurns: 16, warnKb: 180, ceilKb: 250, warnTokens: 120000, ceilTokens: 160000, upMigrateTokens: 110000, warnEtr: 1, warnOutTokens: null, retiredModel: true };
    default: return { warnTurns: isAdvisory ? 80 : 50, ceilTurns: isAdvisory ? 100 : 70, warnKb: 600, ceilKb: 800, warnTokens: 190000, ceilTokens: 230000, upMigrateTokens: 180000, warnEtr: 5, warnOutTokens: null };
  }
}

function getModelPricingRates(tierCode) {
  if (tierCode === 'N4H' || tierCode === 'N4X' || tierCode === 'C4H' || tierCode === 'C4M') {
    return { inputPerM: 3.0, outputPerM: 15.0, cacheReadPerM: 0.15 };
  }
  return { inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.075 };
}

function isInvalidConversationId(conversationId) {
  if (typeof conversationId !== 'string') return false;
  const trimmed = conversationId.trim();
  return Boolean(trimmed) && /[\/\\]|\.\.|[\x00-\x1f<>:"|?*]/.test(trimmed);
}

function resetDiscoveryCache() { discoveryCache = { result: null, expiresAt: 0 }; }

function findTranscriptPath(conversationId, options = {}) {
  const { brainDir } = getSessionConfigPaths(options);
  if (conversationId !== undefined && conversationId !== null && conversationId !== '') {
    if (isInvalidConversationId(conversationId)) return { conversationId: String(conversationId), path: '', invalid: true };
    const cleanId = conversationId.trim();
    const directPath = path.join(brainDir, cleanId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(directPath)) return { conversationId: cleanId, path: directPath };
    return options.allowMissingTurn1Fallback ? { conversationId: cleanId, path: directPath, missingTurn1: true } : null;
  }
  const now = Date.now();
  const bypassCache = Boolean(options.bypassCache || options.homeDir);
  const excludeId = options.excludeConversationId ? String(options.excludeConversationId) : null;
  if (!bypassCache && discoveryCache.result && now < discoveryCache.expiresAt) {
    if ((!excludeId || discoveryCache.result.conversationId !== excludeId) && fs.existsSync(discoveryCache.result.path)) return discoveryCache.result;
  }
  if (!fs.existsSync(brainDir)) return null;
  const candidateFolders = [];
  for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.length <= 20) continue;
    try { candidateFolders.push({ name: d.name, mtime: fs.statSync(path.join(brainDir, d.name)).mtimeMs }); } catch (err) { void err; }
  }
  candidateFolders.sort((a, b) => b.mtime - a.mtime);
  const verifiedEntries = [];
  for (const c of candidateFolders.slice(0, 5)) {
    const p = path.join(brainDir, c.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (fs.existsSync(p)) verifiedEntries.push({ conversationId: c.name, path: p, mtime: fs.statSync(p).mtimeMs });
    } catch (err) { void err; }
  }
  verifiedEntries.sort((a, b) => b.mtime - a.mtime);
  const filteredEntries = excludeId ? verifiedEntries.filter((e) => e.conversationId !== excludeId) : verifiedEntries;
  const result = filteredEntries.length > 0 ? filteredEntries[0] : (verifiedEntries[0] || null);
  if (!bypassCache && !excludeId && result) discoveryCache = { result, expiresAt: now + 5000 };
  return result;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function getConversationStorageStats(conversationId, options = {}) {
  const empty = { dbBytes: 0, walBytes: 0, dbFormatted: '0 B', walFormatted: '0 B', isWalTier1: false, isWalTier2: false, isDbWarning: false, status: 'Healthy' };
  if (!conversationId || typeof conversationId !== 'string') return empty;
  const safeId = path.basename(conversationId.trim());
  if (!safeId) return empty;
  const { conversationsDir } = getSessionConfigPaths(options);
  const cacheKey = `${conversationsDir}|${safeId}`;
  const now = Date.now();
  const cached = storageStatCache.get(cacheKey);
  if (cached && !options.bypassCache && (now - cached.timestamp < 3000)) return cached.data;
  let dbBytes = 0; let walBytes = 0;
  try {
    const dbPath = path.join(conversationsDir, `${safeId}.db`);
    const walPath = path.join(conversationsDir, `${safeId}.db-wal`);
    if (fs.existsSync(dbPath)) dbBytes = fs.statSync(dbPath).size;
    if (fs.existsSync(walPath)) walBytes = fs.statSync(walPath).size;
  } catch (stErr) { void stErr; }
  const isWalTier1 = walBytes >= 8 * 1024 * 1024;
  const isWalTier2 = walBytes >= 20 * 1024 * 1024;
  const isDbWarning = dbBytes >= 50 * 1024 * 1024;
  const status = isWalTier2 ? 'CRITICAL_WAL_BLOAT' : ((isWalTier1 || isDbWarning) ? 'WARN_HIGH_CHURN' : 'Healthy');
  const data = { dbBytes, walBytes, dbFormatted: formatBytes(dbBytes), walFormatted: formatBytes(walBytes), isWalTier1, isWalTier2, isDbWarning, status };
  storageStatCache.set(cacheKey, { timestamp: now, data });
  return data;
}

function scanPluginJsonBomFiles(options = {}) {
  const { pluginsDir } = getSessionConfigPaths(options);
  const bomFiles = [];
  if (!fs.existsSync(pluginsDir)) return bomFiles;
  try {
    for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const pJson = path.join(pluginsDir, ent.name, 'plugin.json');
      if (!fs.existsSync(pJson)) continue;
      try {
        const raw = fs.readFileSync(pJson);
        if (raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) bomFiles.push({ plugin: ent.name, path: pJson });
      } catch (err) { void err; }
    }
  } catch (err) { void err; }
  return bomFiles;
}

function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
  } catch (err) {
    void err;
    const end = Date.now() + ms;
    while (Date.now() < end) { /* bounded wait */ }
  }
}

function atomicWriteFileSync(targetFile, content, options = {}) {
  const dir = path.dirname(targetFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${targetFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  const maxRetries = Number.isInteger(options.maxRetries) ? options.maxRetries : 4;
  const retryDelayMs = Number.isFinite(options.retryDelayMs) ? options.retryDelayMs : 15;
  const renameImpl = typeof options.renameSyncFn === 'function' ? options.renameSyncFn : fs.renameSync;
  const sleepImpl = typeof options.sleepSyncFn === 'function' ? options.sleepSyncFn : sleepSyncMs;
  fs.writeFileSync(tmpFile, content, 'utf8');
  try {
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try { renameImpl(tmpFile, targetFile); lastErr = null; break; } catch (err) {
        lastErr = err;
        const code = err && err.code;
        if (!(code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') || attempt === maxRetries) break;
        sleepImpl(retryDelayMs * (attempt + 1));
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (err) { void err; }
  }
}

function cleanupStaleTmpFilesSync(dirPath, options = {}) {
  const removed = [];
  if (!dirPath || !fs.existsSync(dirPath)) return removed;
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : 60000;
  const prefix = options.prefix ? String(options.prefix) : '';
  const now = Date.now();
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.tmp')) continue;
      if (prefix && !entry.name.startsWith(prefix)) continue;
      if (!/\.\d+\.\d+\.[a-z0-9]+\.tmp$/i.test(entry.name) && !prefix) continue;
      const full = path.join(dirPath, entry.name);
      try {
        if ((now - fs.statSync(full).mtimeMs) >= maxAgeMs) { fs.unlinkSync(full); removed.push(full); }
      } catch (err) { void err; }
    }
  } catch (err) { void err; }
  return removed;
}

function pruneStaleHealthStatusFilesSync(dirPath, maxAgeMs = 7 * 86400000) {
  const removed = [];
  if (!dirPath || !fs.existsSync(dirPath)) return removed;
  const effectiveMax = Number.isFinite(maxAgeMs) ? maxAgeMs : 7 * 86400000;
  const now = Date.now();
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile() || !/^health_status_[0-9a-f]+\.json$/i.test(entry.name)) continue;
      const full = path.join(dirPath, entry.name);
      try {
        if ((now - fs.statSync(full).mtimeMs) >= effectiveMax) { fs.unlinkSync(full); removed.push(full); }
      } catch (err) { void err; }
    }
  } catch (err) { void err; }
  return removed;
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return Boolean(err && err.code === 'EPERM'); }
}

function readTailUtf8Sync(filePath, maxBytes) {
  if (!filePath || !fs.existsSync(filePath)) return '';
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    if (!size || size <= 0) return '';
    const readLen = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(readLen);
    return buf.subarray(0, fs.readSync(fd, buf, 0, readLen, size - readLen)).toString('utf8');
  } catch (err) { void err; return ''; } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (err) { void err; } }
  }
}

function extractLatestFatalContext(logText) {
  if (!logText || typeof logText !== 'string') return null;
  const lines = logText.split(/\r?\n/);
  let hitIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^(?:ERROR:\s*logging before google\.Init:\s*)?F\d{4}\s+/i.test(lines[i]) || /^(?:panic|fatal error):\s*/i.test(lines[i])) {
      hitIdx = i; break;
    }
  }
  if (hitIdx === -1) return null;
  return {
    fatalLine: lines[hitIdx].trim().slice(0, 500),
    fatalBlock: lines.slice(hitIdx, Math.min(lines.length, hitIdx + 6)).map((l) => l.trimEnd()).join('\n').slice(0, 2048),
    isNearStartOfTail: hitIdx <= 8
  };
}

function captureLsExitTailSync(options = {}) {
  const parentPid = Number.isInteger(options.parentPid) ? options.parentPid : PARENT_PID_AT_BOOT;
  if (!Number.isInteger(parentPid) || parentPid <= 0) return { captured: false, reason: 'INVALID_PARENT_PID' };
  const isAliveFn = typeof options.isPidAliveFn === 'function' ? options.isPidAliveFn : defaultIsPidAlive;
  if (isAliveFn(parentPid)) return { captured: false, reason: 'PARENT_ALIVE' };
  const cfg = getSessionConfigPaths(options);
  const appDataDir = options.appDataDir || process.env.APPDATA || path.join(cfg.homeDir, 'AppData', 'Roaming');
  const mainLogPath = options.mainLogPath || path.join(appDataDir, 'Antigravity', 'logs', 'main.log');
  const lsLogPath = options.lsLogPath || path.join(appDataDir, 'Antigravity', 'logs', 'language_server.log');
  const outPath = options.outPath || cfg.lsExitTailFile;
  const maxTailBytes = Number.isFinite(options.maxTailBytes) ? options.maxTailBytes : 65536;
  const mainTail = readTailUtf8Sync(mainLogPath, 1024);
  if (mainTail) {
    const tailLines = mainTail.trim().split(/\r?\n/).filter(Boolean).slice(-5);
    const lastShutdownIdx = tailLines.reduce((acc, l, idx) => (l.includes('Shutting down language server') ? idx : acc), -1);
    const lastRestartIdx = tailLines.reduce((acc, l, idx) => ((l.includes('Starting app') || l.includes('Language server crashed')) ? idx : acc), -1);
    if (lastShutdownIdx !== -1 && lastShutdownIdx > lastRestartIdx) return { captured: false, reason: 'INTENTIONAL_SHUTDOWN' };
  }
  const lsTail = readTailUtf8Sync(lsLogPath, maxTailBytes);
  if (!lsTail || !lsTail.trim()) return { captured: false, reason: 'EMPTY_LS_LOG' };
  const fatalInTail = extractLatestFatalContext(lsTail);
  const fatalInLookback = fatalInTail || extractLatestFatalContext(readTailUtf8Sync(lsLogPath, Math.max(maxTailBytes, 524288)));
  const fatalTag = fatalInLookback ? ` | FATAL: ${fatalInLookback.fatalLine}` : '';
  const extraPrefix = (!fatalInTail && fatalInLookback && fatalInLookback.fatalBlock)
    ? `[F_FATAL_HEADER]\n${fatalInLookback.fatalBlock}\n[...GOROUTINE_TAIL_CONTINUES...]\n` : '';
  const tailBytes = Buffer.byteLength(lsTail, 'utf8');
  atomicWriteFileSync(outPath, `[CAPTURED_AT: ${new Date().toISOString()} | PARENT_PID: ${parentPid} | BYTES: ${tailBytes}${fatalTag}]\n${extraPrefix}${lsTail}`);
  return { captured: true, outPath, bytes: tailBytes, fatalLine: fatalInLookback ? fatalInLookback.fatalLine : null };
}

function getWorkspaceHealthFile(wsPath, opts = {}) {
  const { healthDir, healthStatusFile } = getSessionConfigPaths(opts);
  const wsHash = wsPath ? computeWorkspaceHash(wsPath) : '';
  return wsHash ? path.join(healthDir, `health_status_${wsHash}.json`) : healthStatusFile;
}

module.exports = {
  SERVER_VERSION, PARENT_PID_AT_BOOT, HOST_MEMORY_TTL_MS,
  HEAVY_CONTEXT_MIGRATE_BYTES, HEAVY_HELIUM_UPSHIFT_BYTES, HEAVY_HYDROGEN_UPSHIFT_BYTES,
  getSessionConfigPaths, getWorkspaceHealthFile, getModelEconomicLimits, getModelPricingRates,
  isInvalidConversationId, findTranscriptPath, resetDiscoveryCache, formatBytes,
  getConversationStorageStats, scanPluginJsonBomFiles, sleepSyncMs, atomicWriteFileSync,
  cleanupStaleTmpFilesSync, pruneStaleHealthStatusFilesSync, defaultIsPidAlive,
  readTailUtf8Sync, extractLatestFatalContext, captureLsExitTailSync
};
