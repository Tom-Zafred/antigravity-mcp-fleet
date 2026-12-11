#!/usr/bin/env node
/**
 * session-guard: Native Session Lifecycle Management, Tiered Context Health Watchdog
 *                & Automated Session Handoff (/migrate) MCP Server
 * Protocol: Model Context Protocol (MCP) JSON-RPC 2.0 via stdio
 * Capabilities: Sub-millisecond transcript delta scanning, in-memory mtime cache (<0.20ms),
 *               fast-path token matcher, giant-line fast-exit (>64 KiB), passive SQLite WAL checkpointing,
 *               5-second TTL brain discovery cache, zero-disk stdio logger,
 *               adaptive compact telemetry, Tier 1 (Turn 50) & Tier 2 (Turn 70) watchdog alerts,
 *               atomic workspace-partitioned state export (/migrate), 3-way lockstep state resumption (/resume),
 *               BS-13 GENERIC token isolation, CreationDate-guarded orphaned sidecar reaper, pure-hex plugin.json
 *               BOM scanner, dual Eager alwaysLoad handoff tools, fused 1-call /resume, zero Turn-1 subprocess spawns,
 *               50ms-settled parent-death LS exit-tail capture, pre-migration VCS conflict tripwire, and DAG lineage.
 * Version: 2.6.1
 * 
 * @license MIT
 * @author Tom Zafred
 * @sponsor Biomed Systems Limited (UK)
 * @copyright 2026 Tom Zafred & Biomed Systems Limited
 * SPDX-License-Identifier: MIT
 */

const { execFile, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const SERVER_VERSION = "2.10.1";
const PARENT_PID_AT_BOOT = process.ppid;
const HOST_MEMORY_TTL_MS = 60000;
const HEAVY_CONTEXT_MIGRATE_BYTES = 160 * 1024;
const HEAVY_HYDROGEN_UPSHIFT_BYTES = HEAVY_CONTEXT_MIGRATE_BYTES;

const SG_STALE_WATCH_FILES = Object.freeze(["server.js", "context_telemetry.js"]);
const sgBootSnapshotCache = new Map();

function captureSgBootSnapshot(baseDir, moduleFiles) {
  const key = `${path.resolve(baseDir)}|${moduleFiles.join(",")}`;
  let snap = sgBootSnapshotCache.get(key);
  if (snap) return snap;
  snap = new Map();
  for (const rel of moduleFiles) {
    const abs = path.join(baseDir, rel);
    try {
      const st = fs.statSync(abs);
      const sha256 = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
      snap.set(rel, { abs, mtimeMs: st.mtimeMs, size: st.size, sha256 });
    } catch (_) {
      snap.set(rel, { abs, mtimeMs: -1, size: -1, sha256: null });
    }
  }
  sgBootSnapshotCache.set(key, snap);
  return snap;
}

function checkMcpProcessStaleness(opts = {}) {
  const baseDir = opts.baseDir || __dirname;
  const moduleFiles = Array.isArray(opts.moduleFiles) && opts.moduleFiles.length > 0
    ? opts.moduleFiles
    : SG_STALE_WATCH_FILES;
  const snap = captureSgBootSnapshot(baseDir, moduleFiles);
  const driftedFiles = [];
  for (const [rel, entry] of snap.entries()) {
    try {
      const st = fs.statSync(entry.abs);
      if (st.mtimeMs === entry.mtimeMs && st.size === entry.size) continue;
      const curHash = crypto.createHash("sha256").update(fs.readFileSync(entry.abs)).digest("hex");
      if (entry.sha256 && curHash !== entry.sha256) {
        driftedFiles.push(rel);
      } else {
        entry.mtimeMs = st.mtimeMs;
        entry.size = st.size;
      }
    } catch (_) {
      if (entry.sha256) driftedFiles.push(rel);
    }
  }
  return { stale: driftedFiles.length > 0, driftedFiles };
}

// Capture boot hashes immediately on module load
try { captureSgBootSnapshot(__dirname, SG_STALE_WATCH_FILES); } catch (_) {}

function getModelEconomicLimits(tierCode, isAdvisory) {
  switch (tierCode) {
    case "N4H":
      return { warnTurns: 16, ceilTurns: 22, warnKb: 220, ceilKb: 300, warnTokens: 140000, ceilTokens: 180000, upMigrateTokens: 120000, warnEtr: 2, warnOutTokens: null };
    case "N4X":
      return { warnTurns: 10, ceilTurns: 14, warnKb: 180, ceilKb: 240, warnTokens: 120000, ceilTokens: 160000, upMigrateTokens: 100000, warnEtr: 2, warnOutTokens: 60000 };
    case "H4X":
      return { warnTurns: 26, ceilTurns: 36, warnKb: 250, ceilKb: 320, warnTokens: 180000, ceilTokens: 220000, upMigrateTokens: 170000, warnEtr: 3, warnOutTokens: 60000 };
    case "H4H":
      return { warnTurns: 32, ceilTurns: 44, warnKb: 280, ceilKb: 350, warnTokens: 190000, ceilTokens: 230000, upMigrateTokens: 180000, warnEtr: 3, warnOutTokens: null };
    case "RET":
      return { warnTurns: 1, ceilTurns: 16, warnKb: 180, ceilKb: 250, warnTokens: 120000, ceilTokens: 160000, upMigrateTokens: 110000, warnEtr: 1, warnOutTokens: null, retiredModel: true };
    default:
      return { warnTurns: isAdvisory ? 80 : 50, ceilTurns: isAdvisory ? 100 : 70, warnKb: 600, ceilKb: 800, warnTokens: 190000, ceilTokens: 230000, upMigrateTokens: 180000, warnEtr: 5, warnOutTokens: null };
  }
}

function getModelPricingRates(tierCode) {
  if (tierCode === "N4H" || tierCode === "N4X") {
    return { inputPerM: 3.0, outputPerM: 15.0, cacheReadPerM: 0.15 };
  }
  return { inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.075 };
}

function classifyModelSelectionLabel(rawLabel) {
  if (!rawLabel || typeof rawLabel !== "string") return "UNK";
  const s = rawLabel.trim().toLowerCase();
  const isXHigh = /(?:^|[\s(-])(?:xhigh|extra[\s-]+high)(?:$|[\s)-])/.test(s);
  const isLow = /(?:^|[\s(-])low(?:$|[\s)-])/.test(s);
  const isMed = /(?:^|[\s(-])(?:medium|med)(?:$|[\s)-])/.test(s);
  if (isLow || isMed || /\b(?:carbon|argon|flash|claude|opus|sonnet|2\.5|gpt-oss|pro|ultra)\b/i.test(s)) {
    return "RET";
  }
  if (/\bneon\b/i.test(s)) {
    return isXHigh ? "N4X" : "N4H";
  }
  if (/\bhydrogen\b/i.test(s)) {
    return isXHigh ? "H4X" : "H4H";
  }
  return "UNK";
}

// In-memory byte-0 incremental cache for transcript model tier detection (BS-01/BS-02)
const modelTierCursorCache = new Map();
const MODEL_SELECTION_RX = /changed setting\s+\\?`?Model Selection\\?`?\s+from\s+[^\n\r`]+?\s+to\s+([^<\n\r`\\]+?)(?:\.\s+No need|\.\s+If reporting|\.\s*$|\r|\n|<|\\n|`|$)/gi;

function extractModelSelectionFromText(text) {
  if (!text || typeof text !== "string") return null;
  MODEL_SELECTION_RX.lastIndex = 0;
  let lastRaw = null;
  let m;
  while ((m = MODEL_SELECTION_RX.exec(text)) !== null) {
    if (m[1]) lastRaw = m[1].trim().replace(/\.$/, "");
  }
  return lastRaw;
}

function scanModelTierInText(chunkText, initialRaw = null) {
  if (!chunkText) return initialRaw ? { tierCode: classifyModelSelectionLabel(initialRaw), rawLabel: initialRaw } : null;
  let lastRaw = initialRaw;
  const lines = chunkText.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.indexOf("Model Selection") !== -1) {
      if (trimmed.startsWith("{") && !/"source"\s*:\s*"USER_EXPLICIT"|"type"\s*:\s*"USER_INPUT"/i.test(trimmed)) {
        // Ignore quoted Model Selection inside non-USER_INPUT steps
      } else {
        const foundUi = extractModelSelectionFromText(trimmed);
        if (foundUi) lastRaw = foundUi;
        continue;
      }
    }
    if (trimmed.startsWith("{") && /"type"\s*:\s*"PLANNER_RESPONSE"/.test(trimmed.slice(0, 400))) {
      const headSlice = trimmed.slice(0, 400);
      const pm = headSlice.match(/(?:^|[,{])\s*"model"\s*:\s*"([^"\\]{1,128})"/);
      const rawPm = pm && pm[1] ? pm[1].trim() : null;
      if (rawPm && classifyModelSelectionLabel(rawPm) !== "UNK") {
        lastRaw = rawPm;
      }
    }
  }
  if (!lastRaw) return null;
  return { tierCode: classifyModelSelectionLabel(lastRaw), rawLabel: lastRaw };
}

function readSliceSignature(fd, offset, length) {
  if (length <= 0) return "";
  const sigBuf = Buffer.allocUnsafe(length);
  const n = fs.readSync(fd, sigBuf, 0, length, offset);
  return crypto.createHash("sha256").update(sigBuf.subarray(0, n)).digest("hex").slice(0, 16);
}

function detectTranscriptModelTier(transcriptPath, statSize) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return { tierCode: "UNK", rawLabel: "Unknown" };
    const stSize = (typeof statSize === "number" && statSize >= 0) ? statSize : fs.statSync(transcriptPath).size;
    if (!stSize || stSize <= 0) {
      modelTierCursorCache.delete(transcriptPath);
      return { tierCode: "UNK", rawLabel: "Unknown" };
    }

    const CHUNK_BYTES = 64 * 1024;
    const SIG_BYTES = 256;
    const fd = fs.openSync(transcriptPath, "r");
    try {
      let cached = modelTierCursorCache.get(transcriptPath);
      const headLen = Math.min(stSize, SIG_BYTES);
      const curHeadSig = readSliceSignature(fd, 0, headLen);

      if (cached) {
        let valid = stSize >= cached.offset && curHeadSig === cached.headSig;
        if (valid && cached.offset > 0) {
          const tailLen = Math.min(cached.offset, SIG_BYTES);
          const curTailSig = readSliceSignature(fd, cached.offset - tailLen, tailLen);
          if (curTailSig !== cached.tailSig) valid = false;
        }
        if (!valid) cached = null;
      }

      if (cached && cached.offset === stSize) {
        return cached.lastRaw
          ? { tierCode: classifyModelSelectionLabel(cached.lastRaw), rawLabel: cached.lastRaw }
          : { tierCode: "UNK", rawLabel: "Unknown" };
      }

      let cursorOffset = cached ? cached.offset : 0;
      let lastRaw = cached ? cached.lastRaw : null;
      let remainderBuf = Buffer.alloc(0);
      const chunkBuf = Buffer.allocUnsafe(CHUNK_BYTES);

      let scanPos = cursorOffset;
      while (scanPos < stSize) {
        const toRead = Math.min(CHUNK_BYTES, stSize - scanPos);
        const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, scanPos);
        if (bytesRead <= 0) break;
        const combined = remainderBuf.length > 0
          ? Buffer.concat([remainderBuf, chunkBuf.subarray(0, bytesRead)])
          : chunkBuf.subarray(0, bytesRead);
        const lastNl = combined.lastIndexOf(0x0A);
        if (lastNl !== -1) {
          const completeStr = combined.subarray(0, lastNl + 1).toString("utf8");
          const found = scanModelTierInText(completeStr, lastRaw);
          if (found && found.rawLabel) lastRaw = found.rawLabel;
          const tailStartInCombined = lastNl + 1;
          remainderBuf = Buffer.from(combined.subarray(tailStartInCombined));
          cursorOffset = scanPos + bytesRead - remainderBuf.length;
        } else {
          remainderBuf = Buffer.from(combined);
        }
        scanPos += bytesRead;
      }

      // Inspect unterminated trailing line ONLY if complete JSON/line; otherwise preserve BS-02 cursor before incomplete tail
      let effectiveRaw = lastRaw;
      if (remainderBuf.length > 0) {
        const tailStr = remainderBuf.toString("utf8").trim();
        let completeTail = false;
        if (tailStr.startsWith("{")) {
          if (tailStr.endsWith("}")) {
            try { JSON.parse(tailStr); completeTail = true; } catch (_) {}
          }
        } else if (tailStr.length > 0) {
          completeTail = true;
        }
        if (completeTail) {
          const tailFound = scanModelTierInText(tailStr, lastRaw);
          if (tailFound && tailFound.rawLabel) effectiveRaw = tailFound.rawLabel;
          lastRaw = effectiveRaw;
          cursorOffset = stSize;
        }
      }

      const finalHeadLen = Math.min(stSize, SIG_BYTES);
      const finalTailLen = Math.min(cursorOffset, SIG_BYTES);
      modelTierCursorCache.set(transcriptPath, {
        offset: cursorOffset,
        lastRaw,
        headSig: finalHeadLen > 0 ? readSliceSignature(fd, 0, finalHeadLen) : "",
        tailSig: finalTailLen > 0 ? readSliceSignature(fd, cursorOffset - finalTailLen, finalTailLen) : ""
      });

      return effectiveRaw
        ? { tierCode: classifyModelSelectionLabel(effectiveRaw), rawLabel: effectiveRaw }
        : { tierCode: "UNK", rawLabel: "Unknown" };
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {}
  return { tierCode: "UNK", rawLabel: "Unknown" };
}

// Paths (dynamic getConfigDir() honours SESSION_GUARD_CONFIG_DIR for verify/test sandboxing)
const USER_HOME = process.env.USERPROFILE || process.env.HOME || "";

function getConfigDir() {
  const override = String(process.env.SESSION_GUARD_CONFIG_DIR || "").trim();
  if (override) return path.resolve(override);
  return path.join(USER_HOME, ".gemini", "config", "chat-migrate");
}

function getLatestStateFile() { return path.join(getConfigDir(), "latest.json"); }
function getWorkspacesDir() { return path.join(getConfigDir(), "workspaces"); }
function getChannelsDir() { return path.join(getConfigDir(), "channels"); }
function getLineageLedgerFile() { return path.join(getConfigDir(), "lineage_ledger.jsonl"); }

const CONFIG_DIR = getConfigDir();
const LATEST_STATE_FILE = getLatestStateFile();
const WORKSPACES_DIR = getWorkspacesDir();
const CHANNELS_DIR = getChannelsDir();
const LINEAGE_LEDGER_FILE = getLineageLedgerFile();
const BRAIN_DIR = path.join(USER_HOME, ".gemini", "antigravity", "brain");
const CONVERSATIONS_DIR = path.join(USER_HOME, ".gemini", "antigravity", "conversations");
const HEALTH_STATUS_DIR = path.join(USER_HOME, ".gemini", "antigravity", "session-guard");
const HEALTH_STATUS_FILE = path.join(HEALTH_STATUS_DIR, "health_status.json");
const REANCHOR_WATERMARKS_FILE = path.join(HEALTH_STATUS_DIR, "reanchor_watermarks.json");

function ensureConfigDirsSync() {
  for (const dir of [getConfigDir(), getWorkspacesDir(), getChannelsDir(), HEALTH_STATUS_DIR]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}

// Ensure config directories exist
ensureConfigDirsSync();

// Zero-Disk Hot Path: In-Memory Ring Buffer Logging (Flushed only on exception)
const LOG_FILE = path.join(__dirname, "debug.log");
const debugRingBuffer = [];
const MAX_RING_BUFFER = 100;

function logDebug(msg) {
  const entry = `[${new Date().toISOString()}] [PID ${process.pid}] ${msg}`;
  debugRingBuffer.push(entry);
  if (debugRingBuffer.length > MAX_RING_BUFFER) {
    debugRingBuffer.shift();
  }
}

function flushDebugLog() {
  try {
    if (debugRingBuffer.length > 0) {
      fs.appendFileSync(LOG_FILE, debugRingBuffer.join("\n") + "\n", "utf8");
      debugRingBuffer.length = 0;
    }
  } catch (e) {}
}

if (require.main === module && (process.argv.includes("--version") || process.argv.includes("-v"))) {
  process.stdout.write(`${SERVER_VERSION}\n`);
  process.exit(0);
}

logDebug(`SessionGuard v${SERVER_VERSION} server process started`);

process.on("uncaughtException", (err) => {
  logDebug(`UNCAUGHT EXCEPTION: ${err.stack || err.message}`);
  flushDebugLog();
});

// In-memory cache for transcript health:
// path -> { mtimeMs, size, userTurns, truncatedSteps, contextCompressions, toolCallBytes, linesCount, firstStepIndex, prefixTruncated, latestCheckpointStep, latestCheckpointOffset, latestCheckpointTurns, latestCheckpointToolBytes, latestPromptTokens, postCheckpointBytes, modelInfo, lastOffset }
const transcriptCache = new Map();

// Watermark map for post-compaction re-anchoring acknowledgement (conversationId -> reanchoredCheckpointStep)
const reanchorStateMap = new Map();

// Dirty-checking cache for health_status.json atomic file writes (RFC-002 v1.7.0)
let lastWrittenFunctionalDigest = null;
const latestHealthSnapshotByConv = new Map();
let lastWrittenTimestamp = 0;

function loadReanchorWatermarks() {
  try {
    if (fs.existsSync(REANCHOR_WATERMARKS_FILE)) {
      const data = JSON.parse(fs.readFileSync(REANCHOR_WATERMARKS_FILE, "utf8"));
      if (typeof data === "object" && data !== null) {
        for (const [k, v] of Object.entries(data)) {
          const stepNum = Number(v);
          if (!isNaN(stepNum)) reanchorStateMap.set(k, stepNum);
        }
        logDebug(`Loaded ${reanchorStateMap.size} re-anchor watermarks from disk`);
      }
    }
  } catch (e) {
    logDebug(`Error loading reanchor_watermarks.json: ${e.message}`);
  }
}

function persistReanchorWatermarks() {
  try {
    const obj = {};
    const entries = Array.from(reanchorStateMap.entries()).slice(-100);
    for (const [k, v] of entries) {
      obj[k] = v;
    }
    atomicWriteFileSync(REANCHOR_WATERMARKS_FILE, JSON.stringify(obj, null, 2));
  } catch (e) {
    logDebug(`Error saving reanchor_watermarks.json: ${e.message}`);
  }
}

// Hydrate re-anchor watermarks on server startup
loadReanchorWatermarks();

// 5-Second TTL Cache for active conversation discovery
let discoveryCache = {
  result: null,
  expiresAt: 0
};

// Helper: Normalize & Hash workspace path
function hashWorkspacePath(wsPath) {
  if (!wsPath || typeof wsPath !== "string") return null;
  const norm = path.resolve(wsPath).toLowerCase().replace(/\\/g, "/");
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

const MAX_ACTIVE_LANES_PER_WORKSPACE = 12;
const STALE_LANE_IDLE_MS = 30 * 60 * 1000;

function normalizeLaneId(raw) {
  if (raw === null || raw === undefined) return "default";
  const cleaned = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 64)
    .replace(/^[-_]+|[-_]+$/g, "");
  return cleaned || "default";
}

function stripWorkspaceHashLanePrefix(raw, wsHash) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (wsHash) {
    const prefix = `${String(wsHash).toLowerCase()}--`;
    if (s.toLowerCase().startsWith(prefix)) {
      return s.slice(prefix.length);
    }
  }
  const m = s.match(/^[0-9a-f]{16}--(.+)$/i);
  return m ? m[1] : s;
}

function computeLanePartitionKey(wsPath, laneId) {
  const wsHash = hashWorkspacePath(wsPath);
  if (!wsHash) return "";
  const safeLane = normalizeLaneId(laneId);
  return safeLane === "default" ? wsHash : `${wsHash}--${safeLane}`;
}

function derivePacketLaneId(filePath, pkt, wsHash) {
  if (pkt && typeof pkt === "object" && pkt.lane_id && String(pkt.lane_id).trim()) {
    return normalizeLaneId(pkt.lane_id);
  }
  if (filePath && typeof filePath === "string") {
    const base = path.basename(filePath, ".json");
    if (wsHash) {
      const prefix = `${String(wsHash).toLowerCase()}--`;
      if (base.toLowerCase().startsWith(prefix)) {
        return normalizeLaneId(base.slice(prefix.length));
      }
    }
    const m = base.match(/^[0-9a-f]{16}--(.+)$/i);
    if (m) {
      return normalizeLaneId(m[1]);
    }
  }
  return "default";
}


// Helper: Resolve workspace-partitioned health status file (RFC-002 v1.8.0 / AGY v2.22.0)
function resolveHealthStatusFile(wsPath) {
  const hash = hashWorkspacePath(wsPath || process.cwd());
  const partitionedFile = hash ? path.join(HEALTH_STATUS_DIR, `health_status_${hash}.json`) : null;
  return {
    partitionedFile,
    globalFile: HEALTH_STATUS_FILE,
    hash
  };
}

function sleepSyncMs(ms) {
  if (!ms || ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function cleanupStaleTmpFilesSync(dirPath, options = {}) {
  const removed = [];
  if (!dirPath || !fs.existsSync(dirPath)) return removed;
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : 60000;
  const prefix = options.prefix ? String(options.prefix) : "";
  const now = Date.now();
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
      if (prefix && !entry.name.startsWith(prefix)) continue;
      if (!/\.\d+\.\d+\.[a-z0-9]+\.tmp$/i.test(entry.name) && !prefix) continue;
      const full = path.join(dirPath, entry.name);
      try {
        const st = fs.statSync(full);
        if ((now - st.mtimeMs) >= maxAgeMs) {
          fs.unlinkSync(full);
          removed.push(full);
        }
      } catch (_) {}
    }
  } catch (_) {}
  return removed;
}

// Helper: Atomic file write via temporary file with Windows EPERM retry & guaranteed .tmp cleanup
function atomicWriteFileSync(targetFile, content, options = {}) {
  const dir = path.dirname(targetFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${targetFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  const maxRetries = Number.isInteger(options.maxRetries) ? options.maxRetries : 4;
  const retryDelayMs = Number.isFinite(options.retryDelayMs) ? options.retryDelayMs : 15;
  const renameImpl = typeof options.renameSyncFn === "function" ? options.renameSyncFn : fs.renameSync;
  const sleepImpl = typeof options.sleepSyncFn === "function" ? options.sleepSyncFn : sleepSyncMs;

  fs.writeFileSync(tmpFile, content, "utf8");
  try {
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        renameImpl(tmpFile, targetFile);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const code = err && err.code;
        const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
        if (!retryable || attempt === maxRetries) break;
        sleepImpl(retryDelayMs * (attempt + 1));
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch (_) {}
  }
}

// Helper: Append event to immutable lineage ledger
function appendLineageRecord(record) {
  try {
    const cfgDir = getConfigDir();
    if (!fs.existsSync(cfgDir)) fs.mkdirSync(cfgDir, { recursive: true });
    fs.appendFileSync(getLineageLedgerFile(), JSON.stringify(record) + "\n", "utf8");
  } catch (e) {
    logDebug(`Failed to append lineage record: ${e.message}`);
  }
}

// Helper: Find VCS root by traversing up parent directories
function findVcsRoot(startDir) {
  if (!startDir || typeof startDir !== "string") return { system: "none", root: "" };
  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, ".svn"))) return { system: "svn", root: cur };
    if (fs.existsSync(path.join(cur, ".git"))) return { system: "git", root: cur };
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { system: "none", root: path.resolve(startDir) };
}

// Helper: Fast-path string token matcher with Giant-Line Fast-Exit (v1.8.1)
function scanLineTokens(line, onToken) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return; // Discard partial, corrupt, or truncated lines
  }

  const lineLen = trimmed.length;
  const lineBytes = Buffer.byteLength(line, "utf8") + 1;
  const tokHead = trimmed.substring(0, 400);
  const head = trimmed.substring(0, 256);
  const isSystem = head.indexOf('"source":"SYSTEM"') !== -1 || head.indexOf('"source": "SYSTEM"') !== -1;
  const isModel = head.indexOf('"source":"MODEL"') !== -1 || head.indexOf('"source": "MODEL"') !== -1;
  const isPlannerResponse = tokHead.indexOf('"type":"PLANNER_RESPONSE"') !== -1 || tokHead.indexOf('"type": "PLANNER_RESPONSE"') !== -1;
  const isGenericToolStep = tokHead.indexOf('"type":"GENERIC"') !== -1 || tokHead.indexOf('"type": "GENERIC"') !== -1;
  const isUserInput = !isModel && !isPlannerResponse && (
    head.indexOf('"source":"USER_EXPLICIT"') !== -1 ||
    head.indexOf('"source": "USER_EXPLICIT"') !== -1 ||
    head.indexOf('"type":"USER_INPUT"') !== -1 ||
    head.indexOf('"type": "USER_INPUT"') !== -1
  );

  // Fast step index extraction from head
  let stepIndex = null;
  const sm = head.match(/"step_index"\s*:\s*(\d+)/);
  if (sm) stepIndex = parseInt(sm[1], 10);

  // Single-pass model extraction (USER_INPUT Model Selection & PLANNER_RESPONSE.model)
  let modelSignal = null;
  if (isUserInput && trimmed.indexOf("Model Selection") !== -1) {
    const msIdx = trimmed.indexOf("Model Selection");
    const msSlice = trimmed.slice(Math.max(0, msIdx - 80), msIdx + 512);
    const uiRaw = extractModelSelectionFromText(msSlice);
    if (uiRaw) {
      modelSignal = { source: "USER_SELECTION", rawLabel: uiRaw, tierCode: classifyModelSelectionLabel(uiRaw) };
    }
  }

  // Pre-fast-exit live prompt-token + PLANNER_RESPONSE.model extraction (BS-12 + BS-13)
  let promptTokens = null;
  const isCheckpointHeader = isSystem && (
    tokHead.indexOf('"type":"CHECKPOINT"') !== -1 ||
    tokHead.indexOf('"type": "CHECKPOINT"') !== -1
  );
  let tokenUsage = null;
  if (!isGenericToolStep && (isPlannerResponse || isCheckpointHeader)) {
    let inTok = null;
    let crTok = null;
    let outTok = null;
    let plannerModel = null;
    let createdAtMs = null;
    const mIn = tokHead.match(/(?:^|[,{])\s*"input_tokens"\s*:\s*(\d+)/);
    const mCr = tokHead.match(/(?:^|[,{])\s*"cache_read_tokens"\s*:\s*(\d+)/);
    const mOut = isPlannerResponse ? tokHead.match(/(?:^|[,{])\s*"output_tokens"\s*:\s*(\d+)/) : null;
    const mMod = isPlannerResponse ? tokHead.match(/(?:^|[,{])\s*"model"\s*:\s*"([^"\\]{1,128})"/) : null;
    const mTs = isPlannerResponse ? tokHead.match(/(?:^|[,{])\s*"(?:created_at|createdAt)"\s*:\s*"([^"\\]{10,40})"/) : null;
    if (mIn) inTok = parseInt(mIn[1], 10);
    if (mCr) crTok = parseInt(mCr[1], 10);
    if (mOut) outTok = parseInt(mOut[1], 10);
    if (mMod && mMod[1]) plannerModel = mMod[1].trim();
    if (mTs && mTs[1]) {
      const parsedTs = Date.parse(mTs[1].trim());
      if (Number.isFinite(parsedTs)) createdAtMs = parsedTs;
    }
    if ((inTok === null || crTok === null || outTok === null || (isPlannerResponse && !plannerModel)) && isPlannerResponse && lineLen > 400) {
      const tokTail = trimmed.substring(Math.max(400, lineLen - 256));
      if (tokTail.indexOf('"content"') === -1 && tokTail.indexOf('"thinking"') === -1) {
        const mInTail = tokTail.match(/(?:^|[,{])\s*"input_tokens"\s*:\s*(\d+)/);
        const mCrTail = tokTail.match(/(?:^|[,{])\s*"cache_read_tokens"\s*:\s*(\d+)/);
        const mOutTail = tokTail.match(/(?:^|[,{])\s*"output_tokens"\s*:\s*(\d+)/);
        const mModTail = !plannerModel ? tokTail.match(/(?:^|[,{])\s*"model"\s*:\s*"([^"\\]{1,128})"/) : null;
        const mTsTail = createdAtMs === null ? tokTail.match(/(?:^|[,{])\s*"(?:created_at|createdAt)"\s*:\s*"([^"\\]{10,40})"/) : null;
        if (inTok === null && mInTail) inTok = parseInt(mInTail[1], 10);
        if (crTok === null && mCrTail) crTok = parseInt(mCrTail[1], 10);
        if (outTok === null && mOutTail) outTok = parseInt(mOutTail[1], 10);
        if (!plannerModel && mModTail && mModTail[1]) plannerModel = mModTail[1].trim();
        if (createdAtMs === null && mTsTail && mTsTail[1]) {
          const parsedTailTs = Date.parse(mTsTail[1].trim());
          if (Number.isFinite(parsedTailTs)) createdAtMs = parsedTailTs;
        }
      }
    }
    if (plannerModel) {
      modelSignal = { source: "PLANNER_MODEL", rawLabel: plannerModel, tierCode: classifyModelSelectionLabel(plannerModel) };
    }
    if (inTok !== null || crTok !== null || outTok !== null) {
      if (inTok !== null || crTok !== null) {
        promptTokens = (inTok || 0) + (crTok || 0);
      }
      if (isPlannerResponse) {
        tokenUsage = { inputTokens: inTok, cacheReadTokens: crTok, outputTokens: outTok, model: plannerModel, createdAtMs, isPlannerUsage: true };
      }
    }
  }

  // Anti-EOF stream resilience detection (ERROR_MESSAGE or PLANNER_RESPONSE status ERROR only)
  const isErrorMessage = tokHead.indexOf('"type":"ERROR_MESSAGE"') !== -1 || tokHead.indexOf('"type": "ERROR_MESSAGE"') !== -1;
  const isPlannerError = isPlannerResponse && (
    /"status"\s*:\s*"ERROR"/i.test(tokHead) ||
    (lineLen > 400 && /"status"\s*:\s*"ERROR"/i.test(trimmed.substring(Math.max(0, lineLen - 512))))
  );
  let eofSignal = false;
  if (isErrorMessage || isPlannerError) {
    const eofSlice = lineLen > 8192 ? (trimmed.substring(0, 4096) + trimmed.substring(lineLen - 4096)) : trimmed;
    eofSignal = /(?:streamGenerateContent[^\r\n]*EOF|stream reading error:\s*unexpected EOF|wsarecv[^\r\n]*forcibly closed|forcibly closed by the remote host)/i.test(eofSlice);
  }

  // Giant-line fast-exit (> 64 KiB, e.g. large tool output payloads)
  if (lineLen > 65536) {
    if (!isModel && !isPlannerResponse && !isSystem && !isUserInput) {
      onToken("", false, false, 0, false, stepIndex, promptTokens, lineBytes, tokenUsage, modelSignal, eofSignal);
      return;
    }
  }

  const isTruncated = trimmed.indexOf('"truncated_fields":') !== -1 && trimmed.indexOf('"truncated_fields":[]') === -1;

  // Genuine system compaction/checkpoint detection: MUST be emitted by SYSTEM source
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
  if (isModel || isPlannerResponse || !isUserInput) {
    const toolIdx = trimmed.indexOf('"tool_calls":');
    if (toolIdx !== -1) {
      const endBracket = trimmed.lastIndexOf(']');
      if (endBracket > toolIdx) {
        toolBytes = endBracket - toolIdx;
      } else {
        toolBytes = trimmed.length - toolIdx;
      }
    }
  }

  onToken(isUserInput ? "USER_INPUT" : "", isTruncated, isCompression, toolBytes, isPrefixCleared, stepIndex, promptTokens, lineBytes, tokenUsage, modelSignal, eofSignal);
}

// Helper: Harvest workspace negative constraints from AGENTS.md, instructions, and global rules
function harvestWorkspaceConstraints(wsPath) {
  const constraints = new Set();
  const candidates = [];
  if (wsPath) {
    candidates.push(path.join(wsPath, "AGENTS.md"));
    candidates.push(path.join(wsPath, ".gemini-instructions.md"));
    const parentDir = path.dirname(path.resolve(wsPath));
    if (parentDir && parentDir !== wsPath) {
      candidates.push(path.join(parentDir, "AGENTS.md"));
    }
  } else {
    candidates.push(path.join(process.cwd(), "AGENTS.md"));
  }
  if (USER_HOME) {
    candidates.push(path.join(USER_HOME, ".gemini", "GEMINI.md"));
  }

  for (const cPath of candidates) {
    if (fs.existsSync(cPath)) {
      try {
        const rawText = fs.readFileSync(cPath, "utf8");
        const text = rawText.replace(/<!--\s*BEGIN_PLANNING_GUARD_INVARIANTS\s*-->[\s\S]*?<!--\s*END_PLANNING_GUARD_INVARIANTS\s*-->/gi, "");
        const matches = text.match(/!([A-Z0-9_-]{3,80})/g);
        if (matches) {
          for (const m of matches) {
            constraints.add(m.toUpperCase());
          }
        }
        // Multi-pattern ANIR negative directive harvester (RFC-002 v1.7.0 Trap 5 Fix)
        const directiveMatches = text.match(/\b(?:NEVER|PROHIBIT)_[A-Z0-9_]+\b/g);
        if (directiveMatches) {
          for (const dm of directiveMatches) {
            const token = `!${dm.toUpperCase()}`.slice(0, 80);
            constraints.add(token);
          }
        }
      } catch (e) {}
    }
  }

  if (constraints.size === 0) {
    return ["!CMD_C_WRAPPING", "!GIT_COMMANDS", "!JQUERY", "!EM_DASH", "!AMERICAN_SPELLING"];
  }
  return Array.from(constraints);
}

const TOOLS = [
  {
    name: "session_get_health",
    _meta: { "antigravity/alwaysLoad": true },
    description: "[ANIR:SG2] Context health, live PLANNER_RESPONSE tokens & compaction radar; pass resume:true for 1-call /resume.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "Conversation UUID" },
        desk_mode: { type: "string", enum: ["standard", "advisory"], description: "Fallback turns: standard=50/70, advisory=80/100" },
        compact: { type: "boolean", description: "true=[HEALTH:...], false=markdown, omitted=[SG2|...]" },
        format: { type: "string", enum: ["anir", "compact", "markdown"], description: "Output format (default: anir)" },
        resume: { type: "boolean", description: "Fuse Turn-1 /resume + [PG_GATE] into health call" },
        workspace_path: { type: "string", description: "Workspace root (for resume:true)" },
        channel_name: { type: "string", description: "Channel slug (for resume:true)" },
        lane: { type: "string", description: "Optional planning lane ID (for resume:true disambiguation)" },
        resuming_conversation_id: { type: "string", description: "Successor UUID (for resume:true)" }
      }
    }
  },
  {
    name: "session_export_state",
    _meta: { "antigravity/alwaysLoad": true },
    description: "[ANIR:MIGRATE] Export session state to workspace/latest.json with VCS check and DAG lineage.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "Active conversation UUID" },
        workspace_path: { type: "string", description: "Workspace root path" },
        module_name: { type: "string", description: "Module or feature name" },
        ledger_path: { type: "string", description: "Master ledger path" },
        index_path: { type: "string", description: "docs/INDEX.md path" },
        completed_milestones: { type: "array", items: { type: "string" }, description: "Completed milestones" },
        pending_tasks: { type: "array", items: { type: "string" }, description: "Queued successor tasks" },
        active_constraints: { type: "array", items: { type: "string" }, description: "Negative constraints" },
        channel_name: { type: "string", description: "Channel slug" },
        lane: { type: "string", description: "Optional planning lane ID (default: resolved from conversation_lanes or 'default')" },
        format: { type: "string", enum: ["anir", "json"], description: "Format (default: anir)" },
        force: { type: "boolean", description: "Bypass VCS conflict gate" }
      },
      required: ["conversation_id", "workspace_path", "module_name", "completed_milestones", "pending_tasks"]
    }
  },
  {
    name: "session_resume_state",
    description: "[ANIR:RESUME] Fallback rehydration from latest.json/workspace packet (marks PENDING -> CONSUMED).",
    inputSchema: {
      type: "object",
      properties: {
        resuming_conversation_id: { type: "string", description: "Successor conversation UUID" },
        workspace_path: { type: "string", description: "Workspace root path" },
        channel_name: { type: "string", description: "Channel slug" },
        lane: { type: "string", description: "Optional planning lane ID to resume when multiple lanes are pending" },
        format: { type: "string", enum: ["anir", "json"], description: "Format (default: anir)" }
      }
    }
  },
  {
    name: "session_inspect_lineage",
    description: "[ANIR:DAG] Reconstruct parent-child conversation DAG from lineage ledger.",
    inputSchema: {
      type: "object",
      properties: {
        max_entries: { type: "number", description: "Max entries (default: 10)" }
      }
    }
  },
  {
    name: "session_reanchor_constraints",
    description: "[ANIR:REANCHOR] Restore workspace negative constraints after compaction.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "Conversation UUID" },
        workspace_path: { type: "string", description: "Workspace root path" }
      }
    }
  },
  {
    name: "session_open_cockpit",
    description: "[ANIR:COCKPIT] Open the zero-token Session Cockpit UI (Dual Cap, TopLevelTokenGroup, Prompt Cache & Quick Actions).",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "Optional conversation UUID (defaults to latest active transcript)" },
        workspace_path: { type: "string", description: "Optional workspace root path" }
      }
    },
    _meta: {
      ui: {
        resourceUri: "ui://session-guard/cockpit.html",
        visibility: ["app"]
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Session Cockpit" },
          { type: "global", title: "Session Cockpit" }
        ]
      }
    }
  },
  {
    name: "session_refresh_cockpit",
    description: "[ANIR:COCKPIT_POLL] Poll Session Cockpit telemetry with revision-fingerprint fast path and conversation switching.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: { type: "string", description: "Optional conversation UUID" },
        workspace_path: { type: "string", description: "Optional workspace root path" },
        last_revision: { type: "string", description: "Previous revision fingerprint for sub-millisecond unchanged fast path" }
      }
    },
    _meta: {
      ui: {
        visibility: ["app"]
      }
    }
  }
];

function isInvalidConversationId(conversationId) {
  if (conversationId === undefined || conversationId === null || conversationId === "") return false;
  if (typeof conversationId !== "string") return true;
  const trimmed = conversationId.trim();
  if (!trimmed) return false;
  return /[\/\\]|\.\.|[\x00-\x1f<>:"|?*]/.test(trimmed);
}

// Helper: resolve active transcript path with 5-second TTL cache and top-5 mtime pruning
function findTranscriptPath(conversationId, options = {}) {
  if (conversationId !== undefined && conversationId !== null && conversationId !== "") {
    if (isInvalidConversationId(conversationId)) {
      return { conversationId: String(conversationId), path: "", invalid: true };
    }
    const cleanId = conversationId.trim();
    const directPath = path.join(BRAIN_DIR, cleanId, ".system_generated", "logs", "transcript.jsonl");
    if (fs.existsSync(directPath)) return { conversationId: cleanId, path: directPath };
    if (options.allowMissingTurn1Fallback) {
      return { conversationId: cleanId, path: directPath, missingTurn1: true };
    }
    return null;
  }

  const now = Date.now();
  const bypassCache = Boolean(options && options.bypassCache);
  const excludeId = options && options.excludeConversationId ? String(options.excludeConversationId) : null;
  if (!bypassCache && discoveryCache.result && now < discoveryCache.expiresAt) {
    if ((!excludeId || discoveryCache.result.conversationId !== excludeId) && fs.existsSync(discoveryCache.result.path)) {
      return discoveryCache.result;
    }
  }

  if (!fs.existsSync(BRAIN_DIR)) return null;

  const dirEntries = fs.readdirSync(BRAIN_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && d.name.length > 20);

  const candidateFolders = [];
  for (const d of dirEntries) {
    try {
      const folderStat = fs.statSync(path.join(BRAIN_DIR, d.name));
      candidateFolders.push({ name: d.name, mtime: folderStat.mtimeMs });
    } catch (e) {}
  }
  candidateFolders.sort((a, b) => b.mtime - a.mtime);

  const topCandidates = candidateFolders.slice(0, 5);
  const verifiedEntries = [];
  for (const c of topCandidates) {
    const p = path.join(BRAIN_DIR, c.name, ".system_generated", "logs", "transcript.jsonl");
    try {
      if (fs.existsSync(p)) {
        const stat = fs.statSync(p);
        verifiedEntries.push({ conversationId: c.name, path: p, mtime: stat.mtimeMs });
      }
    } catch (e) {}
  }

  verifiedEntries.sort((a, b) => b.mtime - a.mtime);
  const filteredEntries = excludeId
    ? verifiedEntries.filter(e => e.conversationId !== excludeId)
    : verifiedEntries;
  const result = filteredEntries.length > 0
    ? filteredEntries[0]
    : (verifiedEntries.length > 0 ? verifiedEntries[0] : null);

  if (!bypassCache && !excludeId && result) {
    discoveryCache = {
      result,
      expiresAt: now + 5000 // 5-second TTL
    };
  }

  return result;
}

// --- STORAGE & V8 PROCESS TELEMETRY HELPERS (v1.5.0) ---
function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// Sliding 3-second TTL In-Memory Stat Cache (<0.02ms latency)
const storageStatCache = new Map();

function getConversationStorageStats(conversationId) {
  if (!conversationId || typeof conversationId !== "string") return { dbBytes: 0, walBytes: 0, dbFormatted: "0 B", walFormatted: "0 B", isWalTier1: false, isWalTier2: false, isDbWarning: false, status: "Healthy" };
  const safeId = path.basename(conversationId.trim());
  if (!safeId) return { dbBytes: 0, walBytes: 0, dbFormatted: "0 B", walFormatted: "0 B", isWalTier1: false, isWalTier2: false, isDbWarning: false, status: "Healthy" };
  const now = Date.now();
  const cached = storageStatCache.get(safeId);
  if (cached && (now - cached.timestamp < 3000)) {
    return cached.data;
  }

  let dbBytes = 0;
  let walBytes = 0;
  try {
    const dbPath = path.join(CONVERSATIONS_DIR, `${safeId}.db`);
    const walPath = path.join(CONVERSATIONS_DIR, `${safeId}.db-wal`);
    if (fs.existsSync(dbPath)) {
      dbBytes = fs.statSync(dbPath).size;
    }
    if (fs.existsSync(walPath)) {
      walBytes = fs.statSync(walPath).size;
    }
  } catch (e) {
    // Non-blocking fallback
  }

  const isWalTier1 = walBytes >= 8 * 1024 * 1024;
  const isWalTier2 = walBytes >= 20 * 1024 * 1024;
  const isDbWarning = dbBytes >= 50 * 1024 * 1024;

  let status = "Healthy";
  if (isWalTier2) {
    status = "CRITICAL_WAL_BLOAT";
    passiveCheckpointWalAsync(safeId);
  } else if (isWalTier1 || isDbWarning) {
    status = "WARN_HIGH_CHURN";
    if (isWalTier1) passiveCheckpointWalAsync(safeId);
  }

  const data = {
    dbBytes,
    walBytes,
    dbFormatted: formatBytes(dbBytes),
    walFormatted: formatBytes(walBytes),
    isWalTier1,
    isWalTier2,
    isDbWarning,
    status
  };

  storageStatCache.set(safeId, { timestamp: now, data });
  return data;
}

// Non-blocking asynchronous Dual Host Process Working Set / RSS memory tracker (30s sliding TTL)
let cachedProcessMemory = {
  ideBytes: 0,
  ideFormatted: "0 B",
  ideCount: 0,
  ideStatus: "Healthy",
  lspBytes: 0,
  lspFormatted: "0 B",
  lspCount: 0,
  lspStatus: "Healthy",
  totalBytes: 0,
  totalFormatted: "0 B",
  rssBytes: 0,
  rssFormatted: "0 B",
  status: "Healthy",
  combinedStatus: "Healthy",
  isTier1: false,
  isTier2: false,
  timestamp: 0
};
let memoryRefreshInProgress = false;

const WIN32_IDE_IMAGES = ["Antigravity.exe", "Antigravity IDE.exe"];
const WIN32_LSP_IMAGES = ["language_server.exe", "language_server_windows_x64.exe"];

function parseTasklistCsvMemory(csvStdout, imageName) {
  if (!csvStdout) return { count: 0, bytes: 0 };
  const targets = Array.isArray(imageName)
    ? imageName.map(n => String(n || "").toLowerCase()).filter(Boolean)
    : (imageName ? [String(imageName).toLowerCase()] : []);
  let totalBytes = 0;
  let count = 0;
  for (const line of String(csvStdout).trim().split(/\r?\n/)) {
    if (!line) continue;
    const lowLine = line.toLowerCase();
    if (targets.length > 0 && !targets.some(t => lowLine.includes(t))) continue;
    const parts = line.split('","');
    if (parts.length >= 5) {
      const rawMemStr = parts[4].replace(/[^\d]/g, "");
      const kb = parseInt(rawMemStr, 10);
      if (!isNaN(kb)) {
        totalBytes += kb * 1024;
        count++;
      }
    }
  }
  return { count, bytes: totalBytes };
}

function buildHostMemorySnapshot(ideBytes, ideCount, lspBytes, lspCount, nowTs = Date.now()) {
  const totalBytes = ideBytes + lspBytes;

  let lspStatus = "Healthy";
  if (lspBytes >= 2.5 * 1024 * 1024 * 1024) lspStatus = "CRITICAL_HEAP";
  else if (lspBytes >= 1.5 * 1024 * 1024 * 1024) lspStatus = "WARN_ELEVATED";

  let ideStatus = "Healthy";
  if (ideBytes >= 3.0 * 1024 * 1024 * 1024) ideStatus = "CRITICAL_HEAP";
  else if (ideBytes >= 2.0 * 1024 * 1024 * 1024) ideStatus = "WARN_ELEVATED";

  let combinedStatus = "Healthy";
  if (totalBytes >= 3.5 * 1024 * 1024 * 1024 || lspStatus === "CRITICAL_HEAP" || ideStatus === "CRITICAL_HEAP") combinedStatus = "CRITICAL_HEAP";
  else if (totalBytes >= 2.5 * 1024 * 1024 * 1024 || lspStatus === "WARN_ELEVATED" || ideStatus === "WARN_ELEVATED") combinedStatus = "WARN_ELEVATED";

  return {
    ideBytes,
    ideFormatted: formatBytes(ideBytes),
    ideCount,
    ideStatus,
    lspBytes,
    lspFormatted: formatBytes(lspBytes),
    lspCount,
    lspStatus,
    totalBytes,
    totalFormatted: formatBytes(totalBytes),
    rssBytes: totalBytes,
    rssFormatted: formatBytes(totalBytes),
    status: lspStatus,
    combinedStatus,
    isTier1: (combinedStatus === "WARN_ELEVATED"),
    isTier2: (combinedStatus === "CRITICAL_HEAP"),
    timestamp: nowTs
  };
}

function parsePosixPsMemory(psStdout) {
  let ideBytes = 0;
  let ideCount = 0;
  let lspBytes = 0;
  let lspCount = 0;
  for (const line of String(psStdout || "").trim().split(/\r?\n/).filter(Boolean)) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const kb = parseInt(match[1], 10);
    if (isNaN(kb)) continue;
    const comm = match[2].toLowerCase();
    if (comm.includes("antigravity") || comm.includes("electron")) {
      ideBytes += kb * 1024;
      ideCount++;
    } else if (comm.includes("language_server")) {
      lspBytes += kb * 1024;
      lspCount++;
    }
  }
  return { ideBytes, ideCount, lspBytes, lspCount };
}

function refreshHostProcessMemorySync() {
  try {
    if (process.platform === "win32") {
      const res = spawnSync("tasklist", ["/FI", "SESSIONNAME ne Services", "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        timeout: 2500,
        windowsHide: true
      });
      if (!res.error && res.stdout) {
        const ideParsed = parseTasklistCsvMemory(res.stdout, WIN32_IDE_IMAGES);
        const lspParsed = parseTasklistCsvMemory(res.stdout, WIN32_LSP_IMAGES);
        cachedProcessMemory = buildHostMemorySnapshot(ideParsed.bytes, ideParsed.count, lspParsed.bytes, lspParsed.count);
        return;
      }
    } else {
      const res = spawnSync("ps", ["-A", "-o", "rss,comm"], {
        encoding: "utf8",
        timeout: 2500
      });
      if (!res.error && res.stdout) {
        const parsed = parsePosixPsMemory(res.stdout);
        cachedProcessMemory = buildHostMemorySnapshot(parsed.ideBytes, parsed.ideCount, parsed.lspBytes, parsed.lspCount);
        return;
      }
    }
  } catch (memErr) {
    void memErr;
  }
  cachedProcessMemory.timestamp = Date.now();
}

function refreshHostProcessMemoryAsync() {
  const now = Date.now();
  if (memoryRefreshInProgress || (now - cachedProcessMemory.timestamp < HOST_MEMORY_TTL_MS)) return;
  memoryRefreshInProgress = true;

  if (process.platform === "win32") {
    const queryWin = (imageName) => new Promise((resolve) => {
      execFile("tasklist", ["/FI", `IMAGENAME eq ${imageName}`, "/FO", "CSV", "/NH"], { timeout: 3000, windowsHide: true }, (err, stdout) => {
        if (err || !stdout) return resolve({ count: 0, bytes: 0 });
        resolve(parseTasklistCsvMemory(stdout, imageName));
      });
    });

    Promise.all([
      Promise.all(WIN32_IDE_IMAGES.map(queryWin)),
      Promise.all(WIN32_LSP_IMAGES.map(queryWin))
    ]).then(([ideList, lspList]) => {
      memoryRefreshInProgress = false;
      const ideBytes = ideList.reduce((acc, r) => acc + r.bytes, 0);
      const ideCount = ideList.reduce((acc, r) => acc + r.count, 0);
      const lspBytes = lspList.reduce((acc, r) => acc + r.bytes, 0);
      const lspCount = lspList.reduce((acc, r) => acc + r.count, 0);
      cachedProcessMemory = buildHostMemorySnapshot(ideBytes, ideCount, lspBytes, lspCount);
      try { reapOrphanedSidecarsAsync().catch(() => {}); } catch (_) {}
    }).catch(() => {
      memoryRefreshInProgress = false;
      cachedProcessMemory.timestamp = Date.now();
    });
  } else {
    execFile("ps", ["-A", "-o", "rss,comm"], { timeout: 3000 }, (err, stdout) => {
      memoryRefreshInProgress = false;
      if (!err && stdout) {
        try {
          const parsed = parsePosixPsMemory(stdout);
          cachedProcessMemory = buildHostMemorySnapshot(parsed.ideBytes, parsed.ideCount, parsed.lspBytes, parsed.lspCount);
          return;
        } catch (e) {}
      }
      cachedProcessMemory.timestamp = Date.now();
    });
  }
}

function getHostProcessMemory(options = {}) {
  if (!options || !options.skipRefresh) {
    if (options && options.syncIfCold && cachedProcessMemory.timestamp === 0) {
      refreshHostProcessMemorySync();
    } else {
      refreshHostProcessMemoryAsync();
    }
  }
  return cachedProcessMemory;
}

// Backward-compatibility aliases
const getLanguageServerMemory = getHostProcessMemory;
const refreshLanguageServerMemoryAsync = refreshHostProcessMemoryAsync;

// Safe Read-Only Post-Migration WAL Telemetry Observer (v2.4.1: !EXTERNAL_SQLITE_WAL_LOCK)
// Upstream language_server.exe owns exclusive write/checkpoint locks on conversations/*.db.
function compactRetiredConversationAsync(conversationId) {
  if (!conversationId || typeof conversationId !== "string") return { observerOnly: true, lockedExternalSqlite: false, walBytes: 0 };
  const safeId = path.basename(conversationId.trim());
  if (!safeId) return { observerOnly: true, lockedExternalSqlite: false, walBytes: 0 };
  const walPath = path.join(CONVERSATIONS_DIR, `${safeId}.db-wal`);
  let walBytes = 0;
  try {
    if (fs.existsSync(walPath)) walBytes = fs.statSync(walPath).size;
  } catch (_) {}
  logDebug(`Read-only post-migration WAL observer for ${safeId}: ${walBytes} bytes`);
  return { observerOnly: true, lockedExternalSqlite: false, walBytes };
}

// Read-only passive WAL observer for active conversations (v2.4.1: !EXTERNAL_SQLITE_WAL_LOCK)
let lastPassiveCheckpointTime = 0;
function passiveCheckpointWalAsync(conversationId) {
  if (!conversationId || typeof conversationId !== "string") return { observerOnly: true, lockedExternalSqlite: false, walBytes: 0 };
  const safeId = path.basename(conversationId.trim());
  if (!safeId) return { observerOnly: true, lockedExternalSqlite: false, walBytes: 0 };
  const now = Date.now();
  if (now - lastPassiveCheckpointTime < 30000) return { observerOnly: true, throttled: true, lockedExternalSqlite: false, walBytes: 0 };
  lastPassiveCheckpointTime = now;
  const walPath = path.join(CONVERSATIONS_DIR, `${safeId}.db-wal`);
  let walBytes = 0;
  try {
    if (fs.existsSync(walPath)) walBytes = fs.statSync(walPath).size;
  } catch (_) {}
  logDebug(`Read-only passive WAL observer for ${safeId}: ${walBytes} bytes`);
  return { observerOnly: true, lockedExternalSqlite: false, walBytes };
}

// Autonomous Pre-LS Orphaned Sidecar & Dead Daemon Hub Reaper (v2.4.1 / BS-10)
let lastSidecarReapTime = 0;
let sidecarReapInProgress = false;

function defaultQueryWin32ProcessesAsync() {
  return new Promise((resolve) => {
    const psCmd = [
      "Get-CimInstance Win32_Process -Filter \"Name='Antigravity.exe' OR Name='Antigravity IDE.exe' OR Name='language_server.exe' OR Name='language_server_windows_x64.exe' OR Name='node.exe'\"",
      "| Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{N='CreatedMs';E={[int64]([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}}",
      "| ConvertTo-Json -Compress"
    ].join(" ");
    const runShell = (exe) => {
      execFile(exe, ["-NoProfile", "-NonInteractive", "-Command", psCmd], { timeout: 5000, windowsHide: true }, (err, stdout) => {
        if (err && err.code === "ENOENT" && exe === "pwsh") {
          return runShell("powershell.exe");
        }
        if (err || !stdout || !stdout.trim()) return resolve([]);
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve(Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []));
        } catch (_) {
          resolve([]);
        }
      });
    };
    runShell("pwsh");
  });
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

async function reapOrphanedSidecarsAsync(options = {}) {
  const customQuery = typeof options.processListFn === "function";
  if (process.platform !== "win32" && !customQuery && !options.force) {
    return { skipped: true, reason: "NON_WIN32", reapedPids: [], reapedSidecarPids: [], reapedMcpPids: [], prunedHubFiles: [] };
  }
  const now = Date.now();
  if (!options.force && !customQuery && (sidecarReapInProgress || (now - lastSidecarReapTime < 60000))) {
    return { skipped: true, reason: "THROTTLED", reapedPids: [], reapedSidecarPids: [], reapedMcpPids: [], prunedHubFiles: [] };
  }
  sidecarReapInProgress = true;
  if (!options.force && !customQuery) lastSidecarReapTime = now;

  try {
    const procRows = customQuery ? await options.processListFn() : await defaultQueryWin32ProcessesAsync();
    const rows = Array.isArray(procRows) ? procRows : [];
    const lsRows = rows.filter((r) => {
      const nameLow = String(r && r.Name || "").toLowerCase();
      return nameLow.includes("language_server") && Number.isFinite(Number(r.CreatedMs)) && Number(r.CreatedMs) > 0;
    });
    if (lsRows.length === 0) {
      return { skipped: true, reason: "NO_ACTIVE_LANGUAGE_SERVER", reapedPids: [], reapedSidecarPids: [], reapedMcpPids: [], prunedHubFiles: [] };
    }
    const activeLsCreatedMs = Math.max(...lsRows.map((r) => Number(r.CreatedMs)));
    const liveLsPidSet = new Set(lsRows.map((r) => Number(r && r.ProcessId)).filter((p) => Number.isInteger(p) && p > 0));
    const killFn = typeof options.killFn === "function" ? options.killFn : ((pid) => process.kill(pid));
    const isAliveFn = typeof options.isPidAliveFn === "function" ? options.isPidAliveFn : defaultIsPidAlive;
    const reapedSidecarPids = [];
    const reapedMcpPids = [];

    // BS-10: agy-node.cmd exits immediately so active sidecars have dead ParentProcessId;
    // filter sidecars strictly by sidecar_sdk/register_loader.js AND CreatedMs < activeLsCreatedMs - 5000ms.
    // Conversely, MCP node.exe servers are direct children of language_server and must be reaped strictly on dead ParentProcessId.
    for (const proc of rows) {
      const pid = Number(proc && proc.ProcessId);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
      const nameLow = String(proc && proc.Name || "").toLowerCase();
      const cmdNorm = String(proc && proc.CommandLine || "").replace(/\\/g, "/").toLowerCase();

      if (nameLow.includes("antigravity")) {
        if (!cmdNorm.includes("sidecar_sdk/register_loader.js")) continue;
        const createdMs = Number(proc && proc.CreatedMs);
        if (!Number.isFinite(createdMs) || createdMs <= 0) continue;
        if (createdMs < (activeLsCreatedMs - 5000)) {
          try {
            await killFn(pid);
            reapedSidecarPids.push(pid);
          } catch (_) {}
        }
      } else if (nameLow === "node.exe" || nameLow === "node") {
        if (!/\.gemini\/mcp-servers\/[^"'\s]+\/server\.js(?:\s|$|["'])/.test(cmdNorm)) continue;
        if (/(?:--version|-v|--status|verify\.js|install\.js|uninstall\.js)/.test(cmdNorm)) continue;
        const ppid = Number(proc && proc.ParentProcessId);
        if (!Number.isInteger(ppid) || ppid <= 0 || ppid === process.pid) continue;
        if (liveLsPidSet.has(ppid) || isAliveFn(ppid)) continue;
        try {
          await killFn(pid);
          reapedMcpPids.push(pid);
        } catch (_) {}
      }
    }

    const reapedPids = [...reapedSidecarPids, ...reapedMcpPids];
    const homeDir = options.homeDir || USER_HOME;
    const daemonDir = homeDir ? path.join(homeDir, ".gemini", "antigravity", "daemon") : "";
    const prunedHubFiles = [];
    if (daemonDir && fs.existsSync(daemonDir)) {
      try {
        for (const fname of fs.readdirSync(daemonDir)) {
          if (!/^hub_.*\.json$/i.test(fname)) continue;
          const full = path.join(daemonDir, fname);
          try {
            const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
            const hubPid = Number(parsed && parsed.pid);
            if (Number.isInteger(hubPid) && hubPid > 0 && hubPid !== process.pid && !isAliveFn(hubPid)) {
              fs.unlinkSync(full);
              prunedHubFiles.push(full);
            }
          } catch (_) {}
        }
      } catch (_) {}
    }

    if (reapedPids.length > 0 || prunedHubFiles.length > 0) {
      logDebug(`Reaped ${reapedSidecarPids.length} sidecar(s), ${reapedMcpPids.length} orphaned MCP(s), and ${prunedHubFiles.length} stale daemon hub file(s)`);
    }
    return {
      skipped: false,
      activeLsCreatedMs,
      reapedPids,
      reapedSidecarPids,
      reapedMcpPids,
      prunedHubFiles
    };
  } finally {
    sidecarReapInProgress = false;
  }
}

// Pure-Hex UTF-8 BOM Detector for ~/.gemini/config/plugins/*/plugin.json (v2.4.1 / BS-14 / BS-16)
function scanPluginJsonBomFiles(options = {}) {
  const baseHome = options.homeDir || USER_HOME;
  const bomFiles = [];
  if (!baseHome) return bomFiles;
  const pluginsDir = path.join(baseHome, ".gemini", "config", "plugins");
  if (!fs.existsSync(pluginsDir)) return bomFiles;
  try {
    const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const pJson = path.join(pluginsDir, ent.name, "plugin.json");
      if (!fs.existsSync(pJson)) continue;
      try {
        const raw = fs.readFileSync(pJson);
        if (raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) {
          bomFiles.push({ plugin: ent.name, path: pJson });
        }
      } catch (_) {}
    }
  } catch (_) {}
  return bomFiles;
}

// Tool 1: session_get_health (v1.5.0 with Incremental Delta Byte Scanner & Storage Watchdog; v2.4.2 fused Eager /resume)

function listPendingWorkspaceHandoffs(wsPath) {
  if (!wsPath || typeof wsPath !== "string") return [];
  const wsHash = hashWorkspacePath(wsPath);
  if (!wsHash) return [];
  const channelsDir = getChannelsDir();
  const workspacesDir = getWorkspacesDir();
  const primaryWsPath = path.join(workspacesDir, `${wsHash}.json`);

  const filesToScan = [];
  const seenFiles = new Set();
  const addScanTarget = (fp, isPrimary, isLaneChannel) => {
    if (!fp) return;
    const norm = path.resolve(fp);
    if (seenFiles.has(norm)) return;
    seenFiles.add(norm);
    filesToScan.push({ path: fp, isPrimary: Boolean(isPrimary), isLaneChannel: Boolean(isLaneChannel) });
  };

  addScanTarget(primaryWsPath, true, false);
  if (fs.existsSync(channelsDir)) {
    const lanePrefix = `${wsHash}--`;
    try {
      for (const f of fs.readdirSync(channelsDir)) {
        if (f.endsWith(".json") && f.toLowerCase().startsWith(lanePrefix.toLowerCase())) {
          addScanTarget(path.join(channelsDir, f), false, true);
        }
      }
    } catch (err) { void err; }
  }

  const candidates = [];
  const consumedMaxTsByLane = new Map();
  const consumedParentsByLane = new Map();

  for (const item of filesToScan) {
    const cand = readHandoffCandidate(item.path);
    if (!cand) continue;
    const pktHash = cand.packet.workspace_hash || hashWorkspacePath(cand.packet.workspace_path);
    if (pktHash !== wsHash) continue;
    const laneId = derivePacketLaneId(cand.path, cand.packet, wsHash);
    const parentId = cand.packet.parent_conversation_id ? String(cand.packet.parent_conversation_id) : "";
    const statusStr = String(cand.packet.status || "").toUpperCase();
    if (cand.consumed || statusStr === "CONSUMED") {
      const prevTs = consumedMaxTsByLane.get(laneId) || 0;
      if (cand.tsMs > prevTs) consumedMaxTsByLane.set(laneId, cand.tsMs);
      if (parentId) {
        let pSet = consumedParentsByLane.get(laneId);
        if (!pSet) {
          pSet = new Set();
          consumedParentsByLane.set(laneId, pSet);
        }
        pSet.add(parentId);
      }
    } else if (statusStr === "PENDING_RESUMPTION" || !cand.consumed) {
      candidates.push({
        ...cand,
        lane_id: laneId,
        parent_conversation_id: parentId,
        isPrimary: item.isPrimary,
        isLaneChannel: item.isLaneChannel
      });
    }
  }

  const byDedupeKey = new Map();
  for (const cand of candidates) {
    const consumedTs = consumedMaxTsByLane.get(cand.lane_id) || 0;
    const consumedParents = consumedParentsByLane.get(cand.lane_id);
    if (cand.parent_conversation_id && consumedParents && consumedParents.has(cand.parent_conversation_id)) {
      continue;
    }
    if (consumedTs > 0 && (cand.isPrimary ? cand.tsMs < consumedTs : cand.tsMs <= consumedTs)) {
      continue;
    }
    const dedupeKey = cand.lane_id !== "default"
      ? `lane:${cand.lane_id}`
      : (cand.parent_conversation_id ? `parent:${cand.parent_conversation_id}` : `lane:${cand.lane_id}`);
    const existing = byDedupeKey.get(dedupeKey);
    const candScore = (cand.tsMs * 10) + (cand.isLaneChannel && cand.lane_id !== "default" ? 2 : (cand.isPrimary ? 1 : 0));
    const existingScore = existing
      ? ((existing.tsMs * 10) + (existing.isLaneChannel && existing.lane_id !== "default" ? 2 : (existing.isPrimary ? 1 : 0)))
      : -1;
    if (!existing || candScore > existingScore) {
      byDedupeKey.set(dedupeKey, {
        lane_id: cand.lane_id,
        module_name: String(cand.packet.module_name || "GENERAL"),
        parent_conversation_id: cand.parent_conversation_id || "",
        timestamp: String(cand.packet.timestamp || ""),
        tsMs: cand.tsMs,
        path: cand.path,
        packet: cand.packet,
        isPrimary: cand.isPrimary,
        isLaneChannel: cand.isLaneChannel
      });
    }
  }

  return Array.from(byDedupeKey.values()).sort((a, b) => b.tsMs - a.tsMs);
}

function resolveResumeCandidateFile(args) {
  const safeArgs = (args && typeof args === "object") ? args : {};
  const channelsDir = getChannelsDir();
  const workspacesDir = getWorkspacesDir();
  const latestStateFile = getLatestStateFile();
  const wsHash = safeArgs.workspace_path ? hashWorkspacePath(safeArgs.workspace_path) : null;
  let targetFile = null;

  if (safeArgs.lane && String(safeArgs.lane).trim()) {
    const reqLane = normalizeLaneId(stripWorkspaceHashLanePrefix(safeArgs.lane, wsHash));
    if (wsHash) {
      const laneChanPath = path.join(channelsDir, `${wsHash}--${reqLane}.json`);
      const primaryWsPath = path.join(workspacesDir, `${wsHash}.json`);
      if (fs.existsSync(laneChanPath)) {
        return laneChanPath;
      }
      if (fs.existsSync(primaryWsPath)) {
        const primaryCand = readHandoffCandidate(primaryWsPath);
        if (primaryCand && derivePacketLaneId(primaryWsPath, primaryCand.packet, wsHash) === reqLane) {
          return primaryWsPath;
        }
      }
      return reqLane === "default" ? primaryWsPath : laneChanPath;
    }
    if (fs.existsSync(channelsDir)) {
      const matches = [];
      try {
        for (const f of fs.readdirSync(channelsDir)) {
          if (!f.endsWith(".json")) continue;
          const fp = path.join(channelsDir, f);
          const cand = readHandoffCandidate(fp);
          if (cand && derivePacketLaneId(fp, cand.packet, null) === reqLane) {
            matches.push(cand);
          }
        }
      } catch (err) { void err; }
      if (matches.length > 0) {
        matches.sort((a, b) => (Number(!a.consumed) - Number(!b.consumed)) || (b.tsMs - a.tsMs));
        return matches[0].path;
      }
    }
    const lat = readHandoffCandidate(latestStateFile);
    if (lat && derivePacketLaneId(latestStateFile, lat.packet, null) === reqLane) {
      return latestStateFile;
    }
    return path.join(channelsDir, `${reqLane}.json`);
  }

  if (safeArgs.channel_name && String(safeArgs.channel_name).trim()) {
    const rawChan = path.basename(String(safeArgs.channel_name));
    const directChan = path.join(channelsDir, `${rawChan}.json`);
    if (fs.existsSync(directChan)) {
      return directChan;
    }
    if (wsHash) {
      const stripped = stripWorkspaceHashLanePrefix(rawChan, wsHash);
      const normLane = normalizeLaneId(stripped);
      const laneChan = path.join(channelsDir, `${wsHash}--${normLane}.json`);
      if (fs.existsSync(laneChan)) {
        return laneChan;
      }
    }
    targetFile = directChan;
  } else if (safeArgs.workspace_path) {
    const primaryWsPath = wsHash ? path.join(workspacesDir, `${wsHash}.json`) : null;
    const pendingHandoffs = listPendingWorkspaceHandoffs(safeArgs.workspace_path);

    if (pendingHandoffs.length === 1) {
      return pendingHandoffs[0].path;
    }
    if (pendingHandoffs.length >= 2) {
      return pendingHandoffs[0].path;
    }

    // Anti-Zombie Fast-Path (v2.6.1): if primary workspace pointer is PENDING_RESUMPTION, return immediately (skips channels/*.json scan)
    if (primaryWsPath) {
      const primaryCand = readHandoffCandidate(primaryWsPath);
      if (primaryCand && !primaryCand.consumed) {
        const pktHash = primaryCand.packet.workspace_hash || hashWorkspacePath(primaryCand.packet.workspace_path);
        if (wsHash ? (pktHash && pktHash === wsHash) : !pktHash) {
          return primaryCand.path;
        }
      }
    }

    const candidates = [];
    const seen = new Set();
    const pushIfWsMatch = (fp, isPrimary) => {
      if (!fp || seen.has(fp)) return;
      seen.add(fp);
      const cand = readHandoffCandidate(fp);
      if (!cand) return;
      const pktHash = cand.packet.workspace_hash || hashWorkspacePath(cand.packet.workspace_path);
      if (wsHash ? (pktHash && pktHash === wsHash) : !pktHash) {
        candidates.push({ ...cand, isPrimary: Boolean(isPrimary) });
      }
    };

    if (primaryWsPath) {
      pushIfWsMatch(primaryWsPath, true);
    }
    pushIfWsMatch(latestStateFile, true);
    if (fs.existsSync(channelsDir)) {
      try {
        for (const f of fs.readdirSync(channelsDir)) {
          if (f.endsWith(".json")) pushIfWsMatch(path.join(channelsDir, f), false);
        }
      } catch (_) {}
    }

    // Anti-Zombie Channel Resurrection guard: non-primary channels must be strictly newer than the newest consumed handoff
    const newestConsumedTsMs = candidates
      .filter(c => c.consumed)
      .reduce((max, c) => Math.max(max, c.tsMs || 0), 0);
    const eligibleUnconsumed = candidates
      .filter(c => !c.consumed && (c.isPrimary ? c.tsMs >= newestConsumedTsMs : c.tsMs > newestConsumedTsMs))
      .sort((a, b) => b.tsMs - a.tsMs);

    if (eligibleUnconsumed.length > 0) {
      targetFile = eligibleUnconsumed[0].path;
    } else if (candidates.length > 0) {
      candidates.sort((a, b) => b.tsMs - a.tsMs);
      targetFile = candidates[0].path;
    }
  } else {
    const candidates = [];
    const lat = readHandoffCandidate(latestStateFile);
    if (lat) candidates.push({ ...lat, isPrimary: true });
    if (fs.existsSync(channelsDir)) {
      try {
        for (const f of fs.readdirSync(channelsDir)) {
          if (f.endsWith(".json")) {
            const c = readHandoffCandidate(path.join(channelsDir, f));
            if (c) candidates.push({ ...c, isPrimary: false });
          }
        }
      } catch (_) {}
    }
    const newestConsumedTsMs = candidates
      .filter(c => c.consumed)
      .reduce((max, c) => Math.max(max, c.tsMs || 0), 0);
    const eligibleUnconsumed = candidates
      .filter(c => !c.consumed && (c.isPrimary ? c.tsMs >= newestConsumedTsMs : c.tsMs > newestConsumedTsMs))
      .sort((a, b) => b.tsMs - a.tsMs);
    if (eligibleUnconsumed.length > 0) {
      targetFile = eligibleUnconsumed[0].path;
    } else if (candidates.length > 0) {
      candidates.sort((a, b) => b.tsMs - a.tsMs);
      targetFile = candidates[0].path;
    }
  }

  if (!targetFile || !fs.existsSync(targetFile)) {
    if (safeArgs.workspace_path && !safeArgs.channel_name && !safeArgs.lane) {
      return wsHash ? path.join(workspacesDir, `${wsHash}.json`) : "";
    }
    if (!targetFile) {
      targetFile = latestStateFile;
    }
  }
  return targetFile;
}

function peekHandoffParentId(args) {
  try {
    const safeArgs = (args && typeof args === "object") ? args : {};
    if (!safeArgs.lane && !safeArgs.channel_name && safeArgs.workspace_path) {
      if (listPendingWorkspaceHandoffs(safeArgs.workspace_path).length >= 2) {
        return null;
      }
    }
    const candidateFile = resolveResumeCandidateFile(safeArgs);
    const cand = readHandoffCandidate(candidateFile);
    return (cand && cand.packet && cand.packet.parent_conversation_id) ? String(cand.packet.parent_conversation_id) : null;
  } catch (_) {
    return null;
  }
}

function handleGetHealth(args, callback) {
  const start = Date.now();
  const wantResume = args.resume === true || args.resume === "true";
  const formatMode = args.format
    ? String(args.format).toLowerCase()
    : (args.compact === true || args.compact === "true"
        ? "compact"
        : (args.compact === false || args.compact === "false" ? "markdown" : "anir"));

  const emitHealthWithOptionalResume = (baseText, resolvedConvId, detectedTier) => {
    if (!wantResume) {
      callback({ content: [{ type: "text", text: baseText }] });
      return;
    }
    const resumeArgs = {
      workspace_path: args.workspace_path,
      channel_name: args.channel_name,
      lane: args.lane,
      resuming_conversation_id: args.resuming_conversation_id || (typeof args.conversation_id === "string" && args.conversation_id.trim()) || resolvedConvId,
      active_tier: String(detectedTier || "UNK").toUpperCase(),
      format: (formatMode === "compact" || formatMode === "markdown") ? "json" : "anir"
    };
    handleResumeState(resumeArgs, (resumeRes) => {
      const resumeText = (resumeRes && resumeRes.content && resumeRes.content[0] && resumeRes.content[0].text) || "";
      if (resumeRes && resumeRes.isError) {
        callback({ content: [{ type: "text", text: `${baseText}\n\n[RESUME_NOTICE: ${resumeText || "No unconsumed session hand-off packet found"}]` }] });
      } else {
        callback({ content: [{ type: "text", text: resumeText ? `${baseText}\n\n${resumeText}` : baseText }] });
      }
    });
  };

  const excludeParentId = (wantResume && !args.conversation_id) ? peekHandoffParentId(args) : null;
  const transcriptInfo = findTranscriptPath(args.conversation_id, {
    bypassCache: wantResume,
    excludeConversationId: excludeParentId,
    allowMissingTurn1Fallback: wantResume
  });

  if (transcriptInfo && transcriptInfo.invalid) {
    callback({
      content: [{ type: "text", text: `Error: Invalid conversation_id '${args.conversation_id}'` }],
      isError: true
    });
    return;
  }

  if (!transcriptInfo || !fs.existsSync(transcriptInfo.path)) {
    if (wantResume && transcriptInfo && transcriptInfo.missingTurn1) {
      const staleCheck = checkMcpProcessStaleness();
      const staleTag = staleCheck.stale ? "|STALE_MCP" : "";
      const fallbackSg2 = `[SG2|ST:OK|M:UNK|T:1/70|KB:0/800|TOK:0/230000|PCT:0|V:4K|ETR:69|CMP:LOW|UP:OK|EST:$0.00${staleTag}|ACT:OK]`;
      emitHealthWithOptionalResume(fallbackSg2, transcriptInfo.conversationId, "UNK");
      return;
    }
    callback({
      content: [{ type: "text", text: `Error: Unable to locate transcript.jsonl for conversation '${args.conversation_id || "active"}'` }],
      isError: true
    });
    return;
  }

  const isAdvisory = args.desk_mode === "advisory";
  const isCompact = formatMode === "compact";

  try {
    const stat = fs.statSync(transcriptInfo.path);
    const cached = transcriptCache.get(transcriptInfo.path);

    let userTurns = 0;
    let truncatedSteps = 0;
    let contextCompressions = 0;
    let toolCallBytes = 0;
    let linesCount = 0;
    let firstStepIndex = null;
    let prefixTruncated = false;
    let latestCheckpointStep = null;
    let latestCheckpointOffset = 0;
    let latestCheckpointTurns = 0;
    let latestCheckpointToolBytes = 0;
    let latestPromptTokens = 0;
    let totalInputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalOutputTokens = 0;
    let estCostUsd = 0;
    let postCheckpointBytes = 0;
    let prevCacheReadTokens = 0;
    let prevPlannerModel = null;
    let plannerResponsesSinceReset = 0;
    let turnsSinceCheckpoint = 0;
    let kvCollapse = false;
    let kvTtlPause = false;
    let lastPlannerAtMs = 0;
    let lowCacheStreak = 0;
    let brokenCacheAlarm = false;
    let lastCacheDropCause = "healthy";
    let cacheHitRatePct = 100;
    let recentTurnTokenDeltas = [];
    let recentTurnByteDeltas = [];
    let recentStepTokenDeltas = [];
    let prevTurnPromptTokens = 0;
    let prevTurnActiveBytes = 0;
    let prevStepPromptTokens = 0;
    let userInputSeenSinceLastTurnDelta = false;
    let modelInfo = { tierCode: "UNK", rawLabel: "Unknown" };
    let eofErrorCount = 0;
    let eofStreak = 0;
    let cleanTurnsSinceEof = 0;
    let lastTurnOutputTokens = 0;
    let maxTurnOutputTokens = 0;
    let cacheStatus = "cold-miss";

    const pushBoundedDelta = (arr, delta) => {
      if (Number.isFinite(delta) && delta > 0) {
        arr.push(delta);
        if (arr.length > 12) arr.shift();
      }
    };

    const applyScannedToken = (lineOffset) => (type, isTruncated, isCompression, toolBytes, isPrefixCleared, stepIndex, promptTokens, lineBytes, tokenUsage, modelSignal, eofSignal = false) => {
      if (type === "USER_INPUT") {
        userTurns++;
        turnsSinceCheckpoint++;
        userInputSeenSinceLastTurnDelta = true;
      }
      if (isTruncated) truncatedSteps++;
      toolCallBytes += toolBytes;

      if (modelSignal && modelSignal.rawLabel) {
        if (modelSignal.source === "USER_SELECTION") {
          const switchedViaUi = modelInfo.tierCode !== "UNK" && modelInfo.rawLabel !== modelSignal.rawLabel;
          modelInfo = { tierCode: modelSignal.tierCode, rawLabel: modelSignal.rawLabel, source: "USER_SELECTION" };
          if (switchedViaUi) {
            prevCacheReadTokens = 0;
            plannerResponsesSinceReset = 0;
            kvCollapse = false;
            kvTtlPause = false;
            lowCacheStreak = 0;
            brokenCacheAlarm = false;
            lastCacheDropCause = "model_switch";
            eofStreak = 0;
          }
        } else if (modelSignal.source === "PLANNER_MODEL" && modelSignal.tierCode !== "UNK") {
          const switchedViaPlanner = modelInfo.tierCode !== "UNK" && modelInfo.tierCode !== modelSignal.tierCode;
          if (modelInfo.tierCode === "UNK" || modelInfo.tierCode !== modelSignal.tierCode || modelInfo.source === "PLANNER_MODEL") {
            modelInfo = { tierCode: modelSignal.tierCode, rawLabel: modelSignal.rawLabel, source: "PLANNER_MODEL" };
          }
          if (switchedViaPlanner) eofStreak = 0;
        }
      }

      if (isCompression) {
        contextCompressions++;
        latestCheckpointStep = (stepIndex !== null) ? stepIndex : linesCount;
        latestCheckpointOffset = lineOffset;
        latestCheckpointTurns = userTurns;
        latestCheckpointToolBytes = toolCallBytes;
        postCheckpointBytes = 0;
        latestPromptTokens = (promptTokens !== null && promptTokens > 0) ? promptTokens : 0;
        turnsSinceCheckpoint = 0;
        prevCacheReadTokens = 0;
        prevPlannerModel = null;
        plannerResponsesSinceReset = 0;
        kvCollapse = false;
        kvTtlPause = false;
        lowCacheStreak = 0;
        brokenCacheAlarm = false;
        lastCacheDropCause = "checkpoint";
        eofStreak = 0;
        recentTurnTokenDeltas = [];
        recentTurnByteDeltas = [];
        recentStepTokenDeltas = [];
        prevTurnPromptTokens = latestPromptTokens;
        prevTurnActiveBytes = 0;
        prevStepPromptTokens = latestPromptTokens;
        userInputSeenSinceLastTurnDelta = false;
      } else {
        postCheckpointBytes += lineBytes;
        if (promptTokens !== null && promptTokens > 0) {
          latestPromptTokens = promptTokens;
        }
        if (eofSignal) {
          eofErrorCount++;
          eofStreak++;
          cleanTurnsSinceEof = 0;
        } else if (tokenUsage && tokenUsage.isPlannerUsage) {
          const inTok = tokenUsage.inputTokens !== null ? tokenUsage.inputTokens : 0;
          const crTok = tokenUsage.cacheReadTokens !== null ? tokenUsage.cacheReadTokens : 0;
          const outTok = tokenUsage.outputTokens !== null ? tokenUsage.outputTokens : 0;
          totalInputTokens += inTok;
          totalCacheReadTokens += crTok;
          totalOutputTokens += outTok;
          eofStreak = 0;
          if (eofErrorCount > 0) cleanTurnsSinceEof++;
          lastTurnOutputTokens = outTok;
          if (outTok > maxTurnOutputTokens) maxTurnOutputTokens = outTok;
          const rawTurnTier = tokenUsage.model ? classifyModelSelectionLabel(tokenUsage.model) : "UNK";
          const turnTier = rawTurnTier !== "UNK" ? rawTurnTier : modelInfo.tierCode;
          const rates = getModelPricingRates(turnTier);
          estCostUsd += ((inTok / 1e6) * rates.inputPerM) + ((crTok / 1e6) * rates.cacheReadPerM) + ((outTok / 1e6) * rates.outputPerM);

          const stepTotalIn = inTok + crTok;
          const stepHitRate = stepTotalIn > 0 ? (crTok / stepTotalIn) : 1;
          cacheHitRatePct = Math.round(stepHitRate * 100);

          if (promptTokens !== null && promptTokens > 0) {
            if (prevStepPromptTokens > 0 && promptTokens > prevStepPromptTokens) {
              pushBoundedDelta(recentStepTokenDeltas, promptTokens - prevStepPromptTokens);
            }
            prevStepPromptTokens = promptTokens;
            if (userInputSeenSinceLastTurnDelta) {
              if (prevTurnPromptTokens > 0 && promptTokens > prevTurnPromptTokens) {
                pushBoundedDelta(recentTurnTokenDeltas, promptTokens - prevTurnPromptTokens);
              }
              if (prevTurnActiveBytes > 0 && postCheckpointBytes > prevTurnActiveBytes) {
                pushBoundedDelta(recentTurnByteDeltas, postCheckpointBytes - prevTurnActiveBytes);
              }
              prevTurnPromptTokens = promptTokens;
              prevTurnActiveBytes = postCheckpointBytes;
              userInputSeenSinceLastTurnDelta = false;
            }
          }

          const gapMs = (tokenUsage.createdAtMs && lastPlannerAtMs > 0)
            ? (tokenUsage.createdAtMs - lastPlannerAtMs)
            : 0;
          const isTtlPauseGap = gapMs >= 300000;
          if (tokenUsage.createdAtMs) {
            lastPlannerAtMs = tokenUsage.createdAtMs;
          }

          const curModelNorm = tokenUsage.model ? String(tokenUsage.model).trim().toLowerCase() : null;
          const modelSwitched = Boolean(prevPlannerModel && curModelNorm && prevPlannerModel !== curModelNorm);
          if (modelSwitched) {
            plannerResponsesSinceReset = 1;
            kvCollapse = false;
            kvTtlPause = false;
            lowCacheStreak = 0;
            brokenCacheAlarm = false;
            lastCacheDropCause = "model_switch";
            prevCacheReadTokens = crTok > 0 ? crTok : 0;
            prevPlannerModel = curModelNorm;
          } else if (isTtlPauseGap) {
            // >=5-minute gap: classify as non-collapse TTL pause and reset baseline for re-warming
            plannerResponsesSinceReset = 1;
            if (curModelNorm) prevPlannerModel = curModelNorm;
            kvTtlPause = true;
            kvCollapse = false;
            lowCacheStreak = 0;
            brokenCacheAlarm = false;
            lastCacheDropCause = "ttl_pause";
            prevCacheReadTokens = crTok > 0 ? crTok : 0;
          } else {
            plannerResponsesSinceReset++;
            if (curModelNorm) prevPlannerModel = curModelNorm;
            kvTtlPause = false;
            const canDetectCollapse = plannerResponsesSinceReset >= 2;
            const zeroCacheDrop = (crTok === 0 && inTok >= 25000);
            const seventyPctDrop = (prevCacheReadTokens >= 30000 && crTok < (prevCacheReadTokens * 0.30));
            const isLowHitStep = (stepTotalIn >= 5000 && stepHitRate < 0.50);
            if (canDetectCollapse) {
              if (isLowHitStep || zeroCacheDrop || seventyPctDrop) {
                lowCacheStreak++;
              } else {
                lowCacheStreak = 0;
              }
              brokenCacheAlarm = (lowCacheStreak >= 2);
              kvCollapse = Boolean(zeroCacheDrop || seventyPctDrop || brokenCacheAlarm);
              if (brokenCacheAlarm) {
                lastCacheDropCause = "broken_cache";
              } else if (zeroCacheDrop || seventyPctDrop || isLowHitStep) {
                lastCacheDropCause = "cold_miss";
              } else {
                lastCacheDropCause = "healthy";
              }
            } else {
              kvCollapse = false;
              lowCacheStreak = 0;
              brokenCacheAlarm = false;
              lastCacheDropCause = "healthy";
            }
            if (!kvCollapse && crTok > 0) {
              prevCacheReadTokens = Math.max(prevCacheReadTokens, crTok);
            }
          }
        } else if (modelSignal && modelSignal.source === "PLANNER_MODEL" && modelSignal.rawLabel) {
          prevPlannerModel = String(modelSignal.rawLabel).trim().toLowerCase();
        }
      }
      if (isPrefixCleared) prefixTruncated = true;
    };

    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      // 1. Static Cache Hit (<0.10ms, zero disk I/O)
      userTurns = cached.userTurns;
      truncatedSteps = cached.truncatedSteps;
      contextCompressions = cached.contextCompressions;
      toolCallBytes = cached.toolCallBytes;
      linesCount = cached.linesCount;
      firstStepIndex = cached.firstStepIndex ?? 0;
      prefixTruncated = cached.prefixTruncated ?? (firstStepIndex >= 5);
      latestCheckpointStep = cached.latestCheckpointStep ?? null;
      latestCheckpointOffset = cached.latestCheckpointOffset ?? 0;
      latestCheckpointTurns = cached.latestCheckpointTurns ?? 0;
      latestCheckpointToolBytes = cached.latestCheckpointToolBytes ?? 0;
      latestPromptTokens = cached.latestPromptTokens ?? 0;
      totalInputTokens = cached.totalInputTokens ?? 0;
      totalCacheReadTokens = cached.totalCacheReadTokens ?? 0;
      totalOutputTokens = cached.totalOutputTokens ?? 0;
      estCostUsd = cached.estCostUsd ?? 0;
      postCheckpointBytes = cached.postCheckpointBytes ?? 0;
      prevCacheReadTokens = cached.prevCacheReadTokens ?? 0;
      prevPlannerModel = cached.prevPlannerModel ?? null;
      plannerResponsesSinceReset = cached.plannerResponsesSinceReset ?? 0;
      turnsSinceCheckpoint = cached.turnsSinceCheckpoint ?? userTurns;
      kvCollapse = cached.kvCollapse ?? false;
      kvTtlPause = cached.kvTtlPause ?? false;
      lastPlannerAtMs = cached.lastPlannerAtMs ?? 0;
      lowCacheStreak = cached.lowCacheStreak ?? 0;
      brokenCacheAlarm = cached.brokenCacheAlarm ?? false;
      lastCacheDropCause = cached.lastCacheDropCause ?? "healthy";
      cacheHitRatePct = cached.cacheHitRatePct ?? 100;
      recentTurnTokenDeltas = Array.isArray(cached.recentTurnTokenDeltas) ? cached.recentTurnTokenDeltas.slice() : [];
      recentTurnByteDeltas = Array.isArray(cached.recentTurnByteDeltas) ? cached.recentTurnByteDeltas.slice() : [];
      recentStepTokenDeltas = Array.isArray(cached.recentStepTokenDeltas) ? cached.recentStepTokenDeltas.slice() : [];
      prevTurnPromptTokens = cached.prevTurnPromptTokens ?? 0;
      prevTurnActiveBytes = cached.prevTurnActiveBytes ?? 0;
      prevStepPromptTokens = cached.prevStepPromptTokens ?? 0;
      userInputSeenSinceLastTurnDelta = cached.userInputSeenSinceLastTurnDelta ?? false;
      modelInfo = cached.modelInfo || { tierCode: "UNK", rawLabel: "Unknown" };
      eofErrorCount = cached.eofErrorCount ?? 0;
      eofStreak = cached.eofStreak ?? 0;
      cleanTurnsSinceEof = cached.cleanTurnsSinceEof ?? 0;
      lastTurnOutputTokens = cached.lastTurnOutputTokens ?? 0;
      maxTurnOutputTokens = cached.maxTurnOutputTokens ?? 0;
      cacheStatus = "cache-hit";
    } else if (cached && stat.size > cached.size && cached.lastOffset > 0 && stat.size > cached.lastOffset) {
      // 2. Incremental Delta Scan (<0.25ms): Read strictly new bytes appended
      const deltaBytes = stat.size - cached.lastOffset;
      const buf = Buffer.alloc(deltaBytes);
      let fd;
      try {
        fd = fs.openSync(transcriptInfo.path, "r");
        fs.readSync(fd, buf, 0, deltaBytes, cached.lastOffset);
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }

      // Scan backwards for last newline to prevent mid-line split corruption
      const lastNewlineIdx = buf.lastIndexOf(0x0A);
      if (lastNewlineIdx === -1) {
        // Incomplete line fragment; retain cached counts without advancing offset
        userTurns = cached.userTurns;
        truncatedSteps = cached.truncatedSteps;
        contextCompressions = cached.contextCompressions;
        toolCallBytes = cached.toolCallBytes;
        linesCount = cached.linesCount;
        firstStepIndex = cached.firstStepIndex ?? 0;
        prefixTruncated = cached.prefixTruncated ?? (firstStepIndex >= 5);
        latestCheckpointStep = cached.latestCheckpointStep ?? null;
        latestCheckpointOffset = cached.latestCheckpointOffset ?? 0;
        latestCheckpointTurns = cached.latestCheckpointTurns ?? 0;
        latestCheckpointToolBytes = cached.latestCheckpointToolBytes ?? 0;
        latestPromptTokens = cached.latestPromptTokens ?? 0;
        totalInputTokens = cached.totalInputTokens ?? 0;
        totalCacheReadTokens = cached.totalCacheReadTokens ?? 0;
        totalOutputTokens = cached.totalOutputTokens ?? 0;
        estCostUsd = cached.estCostUsd ?? 0;
        postCheckpointBytes = cached.postCheckpointBytes ?? 0;
        prevCacheReadTokens = cached.prevCacheReadTokens ?? 0;
        prevPlannerModel = cached.prevPlannerModel ?? null;
        plannerResponsesSinceReset = cached.plannerResponsesSinceReset ?? 0;
        turnsSinceCheckpoint = cached.turnsSinceCheckpoint ?? userTurns;
        kvCollapse = cached.kvCollapse ?? false;
        kvTtlPause = cached.kvTtlPause ?? false;
        lastPlannerAtMs = cached.lastPlannerAtMs ?? 0;
        lowCacheStreak = cached.lowCacheStreak ?? 0;
        brokenCacheAlarm = cached.brokenCacheAlarm ?? false;
        lastCacheDropCause = cached.lastCacheDropCause ?? "healthy";
        cacheHitRatePct = cached.cacheHitRatePct ?? 100;
        recentTurnTokenDeltas = Array.isArray(cached.recentTurnTokenDeltas) ? cached.recentTurnTokenDeltas.slice() : [];
        recentTurnByteDeltas = Array.isArray(cached.recentTurnByteDeltas) ? cached.recentTurnByteDeltas.slice() : [];
        recentStepTokenDeltas = Array.isArray(cached.recentStepTokenDeltas) ? cached.recentStepTokenDeltas.slice() : [];
        prevTurnPromptTokens = cached.prevTurnPromptTokens ?? 0;
        prevTurnActiveBytes = cached.prevTurnActiveBytes ?? 0;
        prevStepPromptTokens = cached.prevStepPromptTokens ?? 0;
        userInputSeenSinceLastTurnDelta = cached.userInputSeenSinceLastTurnDelta ?? false;
        modelInfo = cached.modelInfo || { tierCode: "UNK", rawLabel: "Unknown" };
        eofErrorCount = cached.eofErrorCount ?? 0;
        eofStreak = cached.eofStreak ?? 0;
        cleanTurnsSinceEof = cached.cleanTurnsSinceEof ?? 0;
        lastTurnOutputTokens = cached.lastTurnOutputTokens ?? 0;
        maxTurnOutputTokens = cached.maxTurnOutputTokens ?? 0;
        cacheStatus = "delta-partial-pending";
      } else {
        const completeDeltaBuf = buf.subarray(0, lastNewlineIdx + 1);
        const chunk = completeDeltaBuf.toString("utf8");
        const lines = chunk.trim().split(/\r?\n/).filter(l => l.trim().length > 0);

        userTurns = cached.userTurns;
        truncatedSteps = cached.truncatedSteps;
        contextCompressions = cached.contextCompressions;
        toolCallBytes = cached.toolCallBytes;
        linesCount = cached.linesCount + lines.length;
        firstStepIndex = cached.firstStepIndex ?? 0;
        prefixTruncated = cached.prefixTruncated ?? (firstStepIndex >= 5);
        latestCheckpointStep = cached.latestCheckpointStep ?? null;
        latestCheckpointOffset = cached.latestCheckpointOffset ?? 0;
        latestCheckpointTurns = cached.latestCheckpointTurns ?? 0;
        latestCheckpointToolBytes = cached.latestCheckpointToolBytes ?? 0;
        latestPromptTokens = cached.latestPromptTokens ?? 0;
        totalInputTokens = cached.totalInputTokens ?? 0;
        totalCacheReadTokens = cached.totalCacheReadTokens ?? 0;
        totalOutputTokens = cached.totalOutputTokens ?? 0;
        estCostUsd = cached.estCostUsd ?? 0;
        postCheckpointBytes = cached.postCheckpointBytes ?? 0;
        prevCacheReadTokens = cached.prevCacheReadTokens ?? 0;
        prevPlannerModel = cached.prevPlannerModel ?? null;
        plannerResponsesSinceReset = cached.plannerResponsesSinceReset ?? 0;
        turnsSinceCheckpoint = cached.turnsSinceCheckpoint ?? userTurns;
        kvCollapse = cached.kvCollapse ?? false;
        kvTtlPause = cached.kvTtlPause ?? false;
        lastPlannerAtMs = cached.lastPlannerAtMs ?? 0;
        lowCacheStreak = cached.lowCacheStreak ?? 0;
        brokenCacheAlarm = cached.brokenCacheAlarm ?? false;
        lastCacheDropCause = cached.lastCacheDropCause ?? "healthy";
        cacheHitRatePct = cached.cacheHitRatePct ?? 100;
        recentTurnTokenDeltas = Array.isArray(cached.recentTurnTokenDeltas) ? cached.recentTurnTokenDeltas.slice() : [];
        recentTurnByteDeltas = Array.isArray(cached.recentTurnByteDeltas) ? cached.recentTurnByteDeltas.slice() : [];
        recentStepTokenDeltas = Array.isArray(cached.recentStepTokenDeltas) ? cached.recentStepTokenDeltas.slice() : [];
        prevTurnPromptTokens = cached.prevTurnPromptTokens ?? 0;
        prevTurnActiveBytes = cached.prevTurnActiveBytes ?? 0;
        prevStepPromptTokens = cached.prevStepPromptTokens ?? 0;
        userInputSeenSinceLastTurnDelta = cached.userInputSeenSinceLastTurnDelta ?? false;
        modelInfo = cached.modelInfo || { tierCode: "UNK", rawLabel: "Unknown" };
        eofErrorCount = cached.eofErrorCount ?? 0;
        eofStreak = cached.eofStreak ?? 0;
        cleanTurnsSinceEof = cached.cleanTurnsSinceEof ?? 0;
        lastTurnOutputTokens = cached.lastTurnOutputTokens ?? 0;
        maxTurnOutputTokens = cached.maxTurnOutputTokens ?? 0;

        let deltaLineOffset = cached.lastOffset;
        for (const line of lines) {
          scanLineTokens(line, applyScannedToken(deltaLineOffset));
          deltaLineOffset += Buffer.byteLength(line, "utf8") + 1;
        }

        transcriptCache.set(transcriptInfo.path, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          userTurns,
          truncatedSteps,
          contextCompressions,
          toolCallBytes,
          linesCount,
          firstStepIndex,
          prefixTruncated,
          latestCheckpointStep,
          latestCheckpointOffset,
          latestCheckpointTurns,
          latestCheckpointToolBytes,
          latestPromptTokens,
          totalInputTokens,
          totalCacheReadTokens,
          totalOutputTokens,
          estCostUsd,
          postCheckpointBytes,
          prevCacheReadTokens,
          prevPlannerModel,
          plannerResponsesSinceReset,
          turnsSinceCheckpoint,
          kvCollapse,
          kvTtlPause,
          lastPlannerAtMs,
          lowCacheStreak,
          brokenCacheAlarm,
          lastCacheDropCause,
          cacheHitRatePct,
          recentTurnTokenDeltas: recentTurnTokenDeltas.slice(),
          recentTurnByteDeltas: recentTurnByteDeltas.slice(),
          recentStepTokenDeltas: recentStepTokenDeltas.slice(),
          prevTurnPromptTokens,
          prevTurnActiveBytes,
          prevStepPromptTokens,
          userInputSeenSinceLastTurnDelta,
          modelInfo,
          eofErrorCount,
          eofStreak,
          cleanTurnsSinceEof,
          lastTurnOutputTokens,
          maxTurnOutputTokens,
          lastOffset: cached.lastOffset + lastNewlineIdx + 1
        });
        cacheStatus = "delta-hit";
      }
    } else {
      // 3. Cold Stream Scan: Option A 64KB Chunk Buffer & Direct Byte Scanner (<2MB peak heap allocation)
      const CHUNK_SIZE = 64 * 1024;
      const chunkBuf = Buffer.allocUnsafe(CHUNK_SIZE);
      let fd;
      let lineRemainder = "";
      let initialOffset = 0;

      try {
        fd = fs.openSync(transcriptInfo.path, "r");
        let bytesRead = 0;
        let filePos = 0;

        while ((bytesRead = fs.readSync(fd, chunkBuf, 0, CHUNK_SIZE, filePos)) > 0) {
          filePos += bytesRead;
          const chunkStr = lineRemainder + chunkBuf.toString("utf8", 0, bytesRead);
          const lastNl = chunkStr.lastIndexOf("\n");

          if (lastNl === -1) {
            lineRemainder = chunkStr;
          } else {
            const processChunk = chunkStr.substring(0, lastNl);
            lineRemainder = chunkStr.substring(lastNl + 1);

            const lines = processChunk.split(/\r?\n/).filter(l => l.trim().length > 0);
            linesCount += lines.length;

            let currentLineOffset = filePos - bytesRead;
            for (const line of lines) {
              if (firstStepIndex === null) {
                const m = line.match(/"step_index"\s*:\s*(\d+)/);
                if (m) firstStepIndex = parseInt(m[1], 10);
              }
              scanLineTokens(line, applyScannedToken(currentLineOffset));
              currentLineOffset += Buffer.byteLength(line, "utf8") + 1;
            }
          }
        }
        initialOffset = filePos;

        if (lineRemainder.trim().length > 0) {
          linesCount++;
          if (firstStepIndex === null) {
            const m = lineRemainder.match(/"step_index"\s*:\s*(\d+)/);
            if (m) firstStepIndex = parseInt(m[1], 10);
          }
          scanLineTokens(lineRemainder, applyScannedToken(initialOffset));
        }
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }

      if (firstStepIndex === null) firstStepIndex = 0;
      if (firstStepIndex >= 5) prefixTruncated = true;

      transcriptCache.set(transcriptInfo.path, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        userTurns,
        truncatedSteps,
        contextCompressions,
        toolCallBytes,
        linesCount,
        firstStepIndex,
        prefixTruncated,
        latestCheckpointStep,
        latestCheckpointOffset,
        latestCheckpointTurns,
        latestCheckpointToolBytes,
        latestPromptTokens,
        totalInputTokens,
        totalCacheReadTokens,
        totalOutputTokens,
        estCostUsd,
        postCheckpointBytes,
        prevCacheReadTokens,
        prevPlannerModel,
        plannerResponsesSinceReset,
        turnsSinceCheckpoint,
        kvCollapse,
        kvTtlPause,
        lastPlannerAtMs,
        lowCacheStreak,
        brokenCacheAlarm,
        lastCacheDropCause,
        cacheHitRatePct,
        recentTurnTokenDeltas: recentTurnTokenDeltas.slice(),
        recentTurnByteDeltas: recentTurnByteDeltas.slice(),
        recentStepTokenDeltas: recentStepTokenDeltas.slice(),
        prevTurnPromptTokens,
        prevTurnActiveBytes,
        prevStepPromptTokens,
        userInputSeenSinceLastTurnDelta,
        modelInfo,
        eofErrorCount,
        eofStreak,
        cleanTurnsSinceEof,
        lastTurnOutputTokens,
        maxTurnOutputTokens,
        lastOffset: initialOffset
      });
      cacheStatus = "cold-miss";
    }

    const elapsed = Date.now() - start;
    const toolBloatPercent = stat.size > 0 ? ((toolCallBytes / stat.size) * 100).toFixed(1) : 0;

    // Resolve full transcript size (transcript_full.jsonl) & live prompt-token economic profile (RFC-002 v2.3.0)
    let fullSize = 0;
    try {
      const fullPath = path.join(path.dirname(transcriptInfo.path), "transcript_full.jsonl");
      if (fs.existsSync(fullPath)) fullSize = fs.statSync(fullPath).size;
    } catch (_) {}
    const effectiveBytes = Math.max(stat.size, fullSize);
    const econ = getModelEconomicLimits(modelInfo.tierCode, isAdvisory);
    const tier1Threshold = econ.warnTurns;
    const tier2Threshold = econ.ceilTurns;

    // Delta metrics since latest checkpoint
    const deltaSteps = (latestCheckpointStep !== null) ? Math.max(0, linesCount - latestCheckpointStep) : linesCount;
    const deltaBytes = (latestCheckpointOffset > 0) ? Math.max(0, stat.size - latestCheckpointOffset) : stat.size;
    const deltaTurns = (latestCheckpointStep !== null) ? Math.max(0, userTurns - latestCheckpointTurns) : userTurns;
    const deltaToolBytes = (latestCheckpointStep !== null) ? Math.max(0, toolCallBytes - latestCheckpointToolBytes) : toolCallBytes;

    // Post-compaction normalized active bytes, live PLANNER_RESPONSE prompt tokens, & rolling-median ETR (BS-03/BS-11/BS-12)
    const computeRollingMedian = (arr) => {
      if (!Array.isArray(arr) || arr.length === 0) return 0;
      const sorted = arr.slice().sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return (sorted.length % 2 === 1) ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
    };
    const tokenSource = latestPromptTokens > 0 ? "planner_response" : "byte_fallback";
    const postCkptBytes = contextCompressions > 0 ? Math.max(postCheckpointBytes, deltaBytes, 0) : effectiveBytes;
    const activeBytes = contextCompressions > 0 ? Math.max(postCheckpointBytes, 0) : effectiveBytes;
    const activeKb = Math.round(activeBytes / 1024);
    const livePromptTokens = latestPromptTokens > 0
      ? latestPromptTokens
      : Math.round(postCkptBytes / 4);
    const burnBasisBytes = contextCompressions > 0 ? Math.max(postCkptBytes, 4096) : effectiveBytes;
    const burnBasisTurns = contextCompressions > 0 ? Math.max(deltaTurns, 1) : Math.max(userTurns, 1);
    const meanBurnBytesPerTurn = Math.max(Math.round(burnBasisBytes / burnBasisTurns), 4096);
    const burnBytesPerTurn = recentTurnByteDeltas.length >= 2
      ? Math.max(computeRollingMedian(recentTurnByteDeltas), 4096)
      : meanBurnBytesPerTurn;
    const burnKbPerTurn = Math.max(1, Math.round(burnBytesPerTurn / 1024));
    const tokDivisorTurns = contextCompressions > 0 ? Math.max(deltaTurns, 4) : Math.max(userTurns, 1);
    const meanBurnTokensPerTurn = Math.max(Math.round(livePromptTokens / tokDivisorTurns), 4096);
    const medianBurnTokensPerTurn = recentTurnTokenDeltas.length >= 2
      ? Math.max(computeRollingMedian(recentTurnTokenDeltas), 4096)
      : meanBurnTokensPerTurn;
    const burnTokensPerTurn = medianBurnTokensPerTurn;
    const medianTokensPerStep = recentStepTokenDeltas.length >= 1
      ? computeRollingMedian(recentStepTokenDeltas)
      : 0;
    const turnRem = Math.max(0, tier2Threshold - userTurns);
    const tokRem = Math.max(0, econ.ceilTokens - livePromptTokens);
    const byteRem = Math.max(0, (econ.ceilKb * 1024) - activeBytes);
    const tokEtr = Math.floor(tokRem / burnTokensPerTurn);
    const byteEtr = Math.floor(byteRem / burnBytesPerTurn);
    const budgetEtr = latestPromptTokens > 0 ? tokEtr : byteEtr;
    const etr = (modelInfo.tierCode === "UNK") ? turnRem : Math.max(0, Math.min(turnRem, budgetEtr));
    const turnPct = Math.round((userTurns / Math.max(tier2Threshold, 1)) * 100);
    const tokPct = (modelInfo.tierCode === "UNK") ? 0 : Math.round((livePromptTokens / Math.max(econ.ceilTokens, 1)) * 100);
    const bytePct = (modelInfo.tierCode === "UNK") ? 0 : Math.round((activeKb / Math.max(econ.ceilKb, 1)) * 100);
    const budgetPct = Math.min(999, Math.max(turnPct, latestPromptTokens > 0 ? tokPct : bytePct));
    const upMigrate = (modelInfo.tierCode === "N4H" || modelInfo.tierCode === "N4X" || modelInfo.tierCode === "H4X" || modelInfo.tierCode === "H4H") && (
      latestPromptTokens > 0
        ? livePromptTokens >= econ.upMigrateTokens
        : postCkptBytes >= HEAVY_CONTEXT_MIGRATE_BYTES
    );

    // Post-Compaction Re-anchoring Watermark (evaluated before status so post-CHECKPOINT low-token turns recover cleanly)
    const activeConvId = transcriptInfo.conversationId || "active";
    const lastReanchoredStep = reanchorStateMap.get(activeConvId) ?? -1;
    let reanchorRequired = false;
    if (latestCheckpointStep !== null && latestCheckpointStep > lastReanchoredStep) {
      reanchorRequired = true;
    }

    // Multi-Dimensional Status evaluation (Decoupled from Turn-1 Host WAL/RSS pressure; v2.3.0 resets post-CHECKPOINT)
    const storage = getConversationStorageStats(transcriptInfo.conversationId);
    const skipProcRefresh = (userTurns <= 1 && formatMode === "anir") || wantResume;
    const memory = getHostProcessMemory({
      skipRefresh: skipProcRefresh,
      syncIfCold: isCompact && !skipProcRefresh && userTurns > 1
    });

    const isWalTier1 = storage.isWalTier1;
    const isWalTier2 = storage.isWalTier2;
    const isMemTier2 = (memory.totalBytes >= 3.5 * 1024 * 1024 * 1024) || (memory.lspBytes >= 2.5 * 1024 * 1024 * 1024) || (memory.ideBytes >= 3.0 * 1024 * 1024 * 1024);
    const isMemTier1 = (memory.totalBytes >= 2.5 * 1024 * 1024 * 1024) || (memory.lspBytes >= 1.5 * 1024 * 1024 * 1024) || (memory.ideBytes >= 2.0 * 1024 * 1024 * 1024);
    const retiredModel = modelInfo.tierCode === "RET";
    const isCeilReached = (modelInfo.tierCode !== "UNK") && (
      latestPromptTokens > 0 ? livePromptTokens >= econ.ceilTokens : activeKb >= econ.ceilKb
    );
    const isWarnReached = (modelInfo.tierCode !== "UNK") && (
      (latestPromptTokens > 0 ? livePromptTokens >= econ.warnTokens : activeKb >= econ.warnKb) || etr <= econ.warnEtr
    );

    let status = "HEALTHY";
    let alertBanner = "\u2705 HEALTHY: Optimal reasoning capacity. Safe to continue development.";
    let actionRecommendation = "Continue normal engineering turns.";

    if (userTurns >= tier2Threshold || isCeilReached) {
      status = "CRITICAL_COMPACTION";
      const reasons = [];
      if (userTurns >= tier2Threshold) reasons.push(`Turn ${userTurns}/${tier2Threshold}`);
      if (isCeilReached) {
        reasons.push(latestPromptTokens > 0
          ? `Tokens ${livePromptTokens}/${econ.ceilTokens}`
          : `Context ${activeKb}/${econ.ceilKb} KB`);
      }
      if (contextCompressions > 0) reasons.push(`Context Compression active`);
      if (prefixTruncated) reasons.push(`Prefix Truncated (step ${firstStepIndex})`);
      alertBanner = `\u{1F6A8} CRITICAL (Tier 2): ${reasons.join(" | ")}!`;
      actionRecommendation = "Immediate /migrate serialisation recommended to prevent context loss and process crash.";
    } else if (prefixTruncated) {
      status = "PREFIX_TRUNCATED";
      alertBanner = `\u26A0\uFE0F WARNING: Server Prefix Truncation Detected (Earliest step: ${firstStepIndex}). Earliest governance rules and instructions have been purged from context memory.`;
      actionRecommendation = "Executing /migrate is recommended to restore complete governance context.";
    } else if (retiredModel) {
      status = "WARNING_TIER_1";
      alertBanner = `\u26A0\uFE0F RETIRED / WEAK MODEL SELECTED (${modelInfo.rawLabel}): Switch dropdown immediately to Gemini 4 Neon (High) or Gemini 4 Hydrogen (High/XHigh).`;
      actionRecommendation = "Switch Model Selection dropdown to Gemini 4 Neon (High) or Gemini 4 Hydrogen (High / XHigh) before continuing.";
    } else if (userTurns >= tier1Threshold || isWarnReached) {
      status = "MILESTONE_REACHED";
      const reasons = [];
      if (userTurns >= tier1Threshold) reasons.push(`Turn ${userTurns}/${tier1Threshold}`);
      if (isWarnReached) {
        reasons.push(latestPromptTokens > 0
          ? `Token budget ${livePromptTokens}/${econ.ceilTokens} (ETR: ${etr})`
          : `Economic budget ${activeKb}/${econ.ceilKb} KB (ETR: ${etr})`);
      }
      alertBanner = `\u26A0\uFE0F MILESTONE (Tier 1): ${reasons.join(" | ")}. Optimal hand-off capacity.`;
      actionRecommendation = "Consider concluding feature chunk and executing /migrate to preserve clean attention and compact storage.";
    } else if (reanchorRequired) {
      status = "POST_COMPACTION_REANCHOR";
      alertBanner = `\u26A0\uFE0F COMPACTION CHECKPOINT (step ${latestCheckpointStep}): Re-anchor negative constraints; active context recovered at ${livePromptTokens} tokens.`;
      actionRecommendation = "Call 'session_reanchor_constraints' to restore evaporated negative constraints into working memory.";
    }

    // Multi-Dimensional Predictive Compaction Risk Meter (RFC-002 v2.2.0)
    let riskScore = 0;
    if (deltaBytes >= 1.2 * 1024 * 1024) riskScore += 3;
    else if (deltaBytes >= 800 * 1024) riskScore += 2;
    else if (deltaBytes >= 400 * 1024) riskScore += 1;

    if (deltaSteps >= 900) riskScore += 3;
    else if (deltaSteps >= 600) riskScore += 2;
    else if (deltaSteps >= 300) riskScore += 1;

    if (deltaToolBytes >= 320 * 1024) riskScore += 3;
    else if (deltaToolBytes >= 250 * 1024) riskScore += 2;
    else if (deltaToolBytes >= 150 * 1024) riskScore += 1;

    if (deltaTurns >= 70) riskScore += 3;
    else if (deltaTurns >= 50) riskScore += 2;
    else if (deltaTurns >= 35) riskScore += 1;

    let compactionRisk = "LOW";
    if (riskScore >= 7 || deltaBytes >= 1.4 * 1024 * 1024 || deltaSteps >= 1000) {
      compactionRisk = "IMMINENT";
    } else if (riskScore >= 4 || deltaBytes >= 800 * 1024 || deltaSteps >= 600) {
      compactionRisk = "ELEVATED";
    } else if (riskScore >= 2 || deltaBytes >= 400 * 1024 || deltaSteps >= 300) {
      compactionRisk = "MODERATE";
    }

    // Machine-bytecode ANIR-SG2 line construction (RFC-002 v2.6.0 with pure-Google ACT:MIGRATE_CACHE_RESET, KV:TTL_PAUSE, V_OUT, & EST:$)
    const isHardCeiling = (userTurns >= tier2Threshold) || isCeilReached;
    const shouldMigrateCacheReset = Boolean(kvCollapse);
    const apiEofStorm = Boolean(eofStreak >= 2 || (eofErrorCount >= 2 && cleanTurnsSinceEof < 3));
    const neonEofRisk = Boolean(modelInfo.tierCode === "N4H" && livePromptTokens >= 120000 && lastTurnOutputTokens >= 4000);
    const highVerbosity = Boolean((modelInfo.tierCode === "N4X" || modelInfo.tierCode === "H4X") && econ.warnOutTokens && totalOutputTokens > econ.warnOutTokens);
    if (shouldMigrateCacheReset && status === "HEALTHY") {
      alertBanner = "\u26A0\uFE0F KV-CACHE COLLAPSE DETECTED: Prompt cache dropped. Execute /migrate (ACT:MIGRATE_CACHE_RESET) to reset KV cache cleanly.";
      actionRecommendation = "Execute /migrate (ACT:MIGRATE_CACHE_RESET) to start a fresh chat with warm prompt caching.";
    } else if (apiEofStorm && status === "HEALTHY") {
      alertBanner = `\u26A0\uFE0F API EOF STORM DETECTED (${eofStreak} streak / ${eofErrorCount} total): Split edits to <=2/turn, switch to Hydrogen, or execute /migrate (ACT:MIGRATE_EOF).`;
      actionRecommendation = "Execute /migrate (ACT:MIGRATE_EOF), pace edits to <=2/turn, or switch to Hydrogen.";
    } else if (highVerbosity && status === "HEALTHY") {
      alertBanner = `\u26A0\uFE0F VERBOSITY WARNING (V_OUT): ${modelInfo.tierCode} emitted ${totalOutputTokens} output tokens (>60k). Reduce verbosity or /migrate cleanly.`;
      actionRecommendation = "Trim output verbosity or execute /migrate before hitting economic budget ceilings.";
    }
    const sgSt = isHardCeiling ? "CRIT" : ((retiredModel || reanchorRequired || shouldMigrateCacheReset || apiEofStorm || highVerbosity || status !== "HEALTHY") ? "WARN" : "OK");
    const sgAct = isHardCeiling
      ? "MIGRATE_NOW"
      : (retiredModel
          ? "SWITCH_MODEL"
          : (reanchorRequired
              ? "REANCHOR"
              : (shouldMigrateCacheReset
                  ? "MIGRATE_CACHE_RESET"
                  : (apiEofStorm
                      ? "MIGRATE_EOF"
                      : (status !== "HEALTHY" ? "MIGRATE" : "OK")))));
    const staleCheck = checkMcpProcessStaleness();
    const hostTags = `${(isWalTier1 || isWalTier2) ? "|HOST:WAL" : ""}${(isMemTier1 || isMemTier2) ? "|HOST:RAM" : ""}${kvCollapse ? "|KV:COLLAPSE" : (kvTtlPause ? "|KV:TTL_PAUSE" : "")}${apiEofStorm ? `|API:EOF_STORM(${eofStreak}/${eofErrorCount})` : (neonEofRisk ? "|API:EOF_RISK" : "")}${highVerbosity ? `|V_OUT:${Math.round(totalOutputTokens / 1000)}K` : ""}${staleCheck.stale ? "|STALE_MCP" : ""}`;
    const sg2Line = `[SG2|ST:${sgSt}|M:${modelInfo.tierCode}|T:${userTurns}/${tier2Threshold}|KB:${activeKb}/${econ.ceilKb}|TOK:${livePromptTokens}/${econ.ceilTokens}|PCT:${budgetPct}|V:${burnKbPerTurn}K|ETR:${etr}|CMP:${compactionRisk}|UP:${upMigrate ? "MIGRATE" : "OK"}|EST:$${estCostUsd.toFixed(2)}${hostTags}|ACT:${sgAct}]`;

    // Functional State Dirty-Checking (RFC-002 v2.6.0)
    const functionalDigest = [
      activeConvId,
      status,
      compactionRisk,
      reanchorRequired ? 1 : 0,
      kvCollapse ? 1 : 0,
      kvTtlPause ? 1 : 0,
      lowCacheStreak,
      brokenCacheAlarm ? 1 : 0,
      lastCacheDropCause,
      cacheHitRatePct,
      highVerbosity ? 1 : 0,
      eofErrorCount,
      eofStreak,
      cleanTurnsSinceEof,
      apiEofStorm ? 1 : 0,
      neonEofRisk ? 1 : 0,
      lastTurnOutputTokens,
      latestCheckpointStep ?? -1,
      deltaSteps,
      deltaBytes,
      userTurns,
      toolCallBytes,
      deltaToolBytes,
      livePromptTokens,
      totalOutputTokens,
      estCostUsd.toFixed(2),
      tokenSource,
      memory.totalFormatted,
      modelInfo.tierCode,
      retiredModel ? 1 : 0,
      etr,
      medianBurnTokensPerTurn,
      medianTokensPerStep,
      upMigrate ? 1 : 0
    ].join("|");

    const now = Date.now();
    const isDirty = (functionalDigest !== lastWrittenFunctionalDigest) || (now - lastWrittenTimestamp >= 15000);

    const healthSnapshot = {
      conversationId: activeConvId,
      timestamp: now,
      status,
      compactionRisk,
      reanchorRequired,
      kvCollapse,
      kvTtlPause,
      lowCacheStreak,
      brokenCacheAlarm,
      cacheAttribution: lastCacheDropCause,
      cacheHitRatePct,
      highVerbosity,
      eofErrorCount,
      eofStreak,
      cleanTurnsSinceEof,
      apiEofStorm,
      neonEofRisk,
      lastTurnOutputTokens,
      maxTurnOutputTokens,
      retiredModel,
      latestCheckpointStep,
      deltaSteps,
      deltaBytes,
      deltaBytesFormatted: formatBytes(deltaBytes),
      userTurns,
      linesCount,
      toolCallBytes,
      deltaToolBytes,
      livePromptTokens,
      totalInputTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      estCostUsd: Number(estCostUsd.toFixed(4)),
      tokenSource,
      medianBurnTokensPerTurn,
      medianTokensPerStep,
      dualCap: {
        economicCeilingTokens: econ.ceilTokens,
        economicWarnTokens: econ.warnTokens,
        upMigrateTokens: econ.upMigrateTokens,
        hostCheckpointerLimitTokens: 512000
      },
      hostMemoryTotal: memory.totalFormatted,
      economic: {
        version: SERVER_VERSION,
        modelTier: modelInfo.tierCode,
        modelLabel: modelInfo.rawLabel,
        retiredModel,
        kvCollapse,
        kvTtlPause,
        lowCacheStreak,
        brokenCacheAlarm,
        cacheAttribution: lastCacheDropCause,
        cacheHitRatePct,
        highVerbosity,
        turnDepth: userTurns,
        turnWarn: tier1Threshold,
        turnCeil: tier2Threshold,
        effectiveBytes,
        activeBytes,
        activeKb,
        warnKb: econ.warnKb,
        ceilKb: econ.ceilKb,
        livePromptTokens,
        totalInputTokens,
        totalCacheReadTokens,
        totalOutputTokens,
        estCostUsd: Number(estCostUsd.toFixed(4)),
        warnTokens: econ.warnTokens,
        ceilTokens: econ.ceilTokens,
        upMigrateTokens: econ.upMigrateTokens,
        tokenSource,
        budgetPct,
        velocityKbPerTurn: burnKbPerTurn,
        medianBurnTokensPerTurn,
        medianTokensPerStep,
        etr,
        upMigrate,
        sg2: sg2Line
      }
    };

    latestHealthSnapshotByConv.set(activeConvId, {
      snapshot: healthSnapshot,
      sg2Line,
      sgSt,
      sgAct,
      memory,
      functionalDigest,
      updatedAtMs: now
    });
    if (latestHealthSnapshotByConv.size > 32) {
      const oldestKey = latestHealthSnapshotByConv.keys().next().value;
      latestHealthSnapshotByConv.delete(oldestKey);
    }

    if (isDirty) {
      try {
        const { partitionedFile, globalFile, hash } = resolveHealthStatusFile(args.workspace_path);
        healthSnapshot.workspaceHash = hash;
        healthSnapshot.workspaceRoot = args.workspace_path || process.cwd();
        const payload = JSON.stringify(healthSnapshot);
        atomicWriteFileSync(globalFile, payload);
        if (partitionedFile) {
          atomicWriteFileSync(partitionedFile, payload);
        }
        lastWrittenFunctionalDigest = functionalDigest;
        lastWrittenTimestamp = now;
      } catch (e) {
        logDebug(`Failed to write health_status.json: ${e.message}`);
      }
    }

    const shouldEmitAnir = (formatMode === "anir") && (
      wantResume ||
      String(args.format || "").toLowerCase() === "anir" ||
      Boolean(args.toolSummary) ||
      modelInfo.tierCode !== "UNK"
    );
    const detectedTier = (modelInfo && modelInfo.tierCode) || "UNK";
    if (shouldEmitAnir) {
      emitHealthWithOptionalResume(sg2Line, transcriptInfo.conversationId, detectedTier);
      return;
    }

    if (isCompact) {
      const actionCode = retiredModel ? "SWITCH_MODEL" : (status === "HEALTHY" ? (apiEofStorm ? "MIGRATE_EOF" : "CONTINUE") : ((status === "MILESTONE_REACHED" || status === "PREFIX_TRUNCATED" || status === "WARNING_TIER_1") ? "MIGRATE_RECOMMENDED" : "MIGRATE_CRITICAL"));
      const compactLine = `[HEALTH: ${status} | Risk: ${compactionRisk} | Turn: ${userTurns}/${tier1Threshold} | Model: ${modelInfo.tierCode} | DB: ${storage.dbFormatted} | WAL: ${storage.walFormatted} | RSS: ${memory.rssFormatted} (Host: ${memory.ideFormatted} | LSP: ${memory.lspFormatted}) | Bloat: ~${toolBloatPercent}% | Checkpoint: ${latestCheckpointStep !== null ? `step ${latestCheckpointStep} (${reanchorRequired ? "REANCHOR_NEEDED" : "REANCHORED"})` : "NONE"} | Prefix: ${prefixTruncated ? `TRUNCATED(step ${firstStepIndex})` : "INTACT"} | Latency: ${elapsed}ms (${cacheStatus})${apiEofStorm ? ` | API:EOF_STORM(${eofStreak}/${eofErrorCount})` : ""}${staleCheck.stale ? " | STALE_MCP" : ""} | Action: ${actionCode}]`;
      emitHealthWithOptionalResume(compactLine, transcriptInfo.conversationId, detectedTier);
      return;
    }

    const bomPlugins = isCompact || shouldEmitAnir ? [] : scanPluginJsonBomFiles();
    const report = [
      `=== CONTEXT HEALTH WATCHDOG TELEMETRY (${elapsed}ms [${cacheStatus}]) ===`,
      `Conversation ID: ${transcriptInfo.conversationId}`,
      `Desk Mode: ${isAdvisory ? "Strategic Advisory & Learning" : "Standard Engineering"}`,
      `Active Model Profile: ${modelInfo.tierCode} (${modelInfo.rawLabel})${retiredModel ? " [RETIRED / WEAK MODEL TRIPWIRE]" : ""}`,
      `Active Turn Depth: Turn ${userTurns} (Tier 1: ${tier1Threshold} | Tier 2: ${tier2Threshold})`,
      `Total Transcript Steps: ${linesCount} steps (${(stat.size / 1024).toFixed(1)} KB on disk)`,
      `Tool Output Saturation: ~${toolBloatPercent}% (${(toolCallBytes / 1024).toFixed(1)} KB total | Delta Tools: ${formatBytes(deltaToolBytes)})`,
      `Storage Footprint: ${storage.dbFormatted} DB | ${storage.walFormatted} WAL (${storage.status})`,
      `Antigravity Host IDE: ${memory.ideFormatted} across ${memory.ideCount} processes (${memory.ideStatus})`,
      `Language Server: ${memory.lspFormatted} RSS (${memory.status})`,
      `Combined Working Set: ${memory.totalFormatted} / 3.50 GB ceiling (${memory.combinedStatus})`,
      `Prefix Status: ${prefixTruncated ? `TRUNCATED (earliest step: ${firstStepIndex})` : "INTACT (step 0)"}`,
      `Live Prompt Tokens: ${livePromptTokens} / ${econ.ceilTokens} [${tokenSource}] (Warn: ${econ.warnTokens} | UP:MIGRATE: ${econ.upMigrateTokens} | ${upMigrate ? "UP:MIGRATE" : "UP:OK"})`,
      `Cumulative Tokens & Cost: ${totalInputTokens} in / ${totalCacheReadTokens} cached / ${totalOutputTokens} out (EST:$${estCostUsd.toFixed(2)})${highVerbosity ? " [V_OUT > 60k]" : ""}`,
      `Compaction Risk: ${compactionRisk} (Delta: ${deltaSteps} steps / ${formatBytes(deltaBytes)} since checkpoint)`,
      `Post-Compaction Re-anchoring: ${latestCheckpointStep === null ? "INTACT (Zero compaction events)" : (reanchorRequired ? `\u26A0\uFE0F REQUIRED (Checkpoint at step ${latestCheckpointStep} unacknowledged)` : `\u2705 REANCHORED (Checkpoint at step ${latestCheckpointStep} acknowledged)`)}`,
      ...(reanchorRequired ? [`Re-anchoring Directive: Call 'session_reanchor_constraints' to restore evaporated negative constraints into working memory.`] : []),
      ...((apiEofStorm || neonEofRisk) ? [`EOF Stream Resilience Advisory: ${apiEofStorm ? `API:EOF_STORM(${eofStreak}/${eofErrorCount}) active (clean turns since EOF: ${cleanTurnsSinceEof})` : `API:EOF_RISK (N4H ${livePromptTokens} prompt tokens, ${lastTurnOutputTokens} last-turn output tokens)`}; pace edits to <=2 edit_file/turn, switch to Hydrogen (High), or /migrate.`] : []),
      ...(bomPlugins.length > 0 ? [`Plugin BOM Advisory: UTF-8 BOM detected in ${bomPlugins.map(b => `${b.plugin}/plugin.json`).join(", ")} (run session-guard installer to heal).`] : []),
      ...(staleCheck.stale ? [`STALE_MCP Advisory: Disk drift detected in ${staleCheck.driftedFiles.join(", ")} since server boot; refresh MCP server.`] : []),
      `Truncated Steps: ${truncatedSteps}`,
      `Compression Events: ${contextCompressions}`,
      `Health Status: ${status}`,
      `Assessment: ${alertBanner}`,
      `Recommended Action: ${actionRecommendation}`
    ].join("\n");

    emitHealthWithOptionalResume(report, transcriptInfo.conversationId, detectedTier);
  } catch (err) {
    callback({ content: [{ type: "text", text: `Health analysis failed: ${err.message}` }], isError: true });
  }
}

// Tool 5: session_reanchor_constraints (RFC-002 v1.6.0)
function handleReanchorConstraints(args, callback) {
  const transcriptInfo = findTranscriptPath(args.conversation_id);
  const convId = transcriptInfo ? transcriptInfo.conversationId : (args.conversation_id || "active");
  const wsPath = args.workspace_path || process.cwd();

  let checkpointStep = 0;
  if (transcriptInfo && fs.existsSync(transcriptInfo.path)) {
    if (!transcriptCache.has(transcriptInfo.path)) {
      try { handleGetHealth({ conversation_id: convId, workspace_path: wsPath, format: "anir" }, () => {}); } catch (_) {}
    }
    if (transcriptCache.has(transcriptInfo.path)) {
      const cached = transcriptCache.get(transcriptInfo.path);
      checkpointStep = cached.latestCheckpointStep || 0;
    }
  }

  const constraints = harvestWorkspaceConstraints(wsPath);
  reanchorStateMap.set(convId, checkpointStep);
  persistReanchorWatermarks();
  lastWrittenFunctionalDigest = null; // Force refresh on next health query

  try {
    if (fs.existsSync(HEALTH_STATUS_FILE)) {
      const snap = JSON.parse(fs.readFileSync(HEALTH_STATUS_FILE, "utf8"));
      snap.reanchorRequired = false;
      snap.timestamp = Date.now();
      atomicWriteFileSync(HEALTH_STATUS_FILE, JSON.stringify(snap, null, 2));
    }
  } catch (e) {}

  const anirBlock = [
    `# --- ANIR POST-COMPACTION RE-ANCHORING DIRECTIVE (RFC-002 v2.10.1) ---`,
    `[REANCHOR_STATUS: SUCCESS | CHECKPOINT_STEP := ${checkpointStep} | CONSTRAINTS_RESTORED := ${constraints.length}]`,
    `[CONSTRAINTS: ${constraints.join(" + ")}]`,
    `[ATTENTION: COGNITIVE_BOUNDARIES_RESTORED_TO_WORKING_MEMORY]`,
    `# --------------------------------------------------------------------`
  ].join("\n");

  callback({
    content: [{ type: "text", text: anirBlock }]
  });
}

// Passive VCS check with conflict tripwire
function detectVcs(wsPath, onComplete) {
  const vcs = findVcsRoot(wsPath);
  const ioOpts = { cwd: vcs.root, timeout: 15000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 };
  if (vcs.system === "svn") {
    execFile("svn", ["status"], ioOpts, (err, stdout, stderr) => {
      const modified = [];
      const conflicted = [];
      const unversioned = [];
      const stderrText = String(stderr || "").trim();
      const vcsError = (err || /\b(?:W155007|E155007)\b|is not a working copy/i.test(stderrText))
        ? (stderrText || (err ? (err.message || String(err)) : "svn status error"))
        : "";
      if (stdout) {
        const VALID_COL0 = new Set([" ", "A", "D", "M", "R", "C", "X", "I", "?", "!", "~"]);
        const VALID_COL1 = new Set([" ", "M", "C"]);
        const VALID_COL6 = new Set([" ", "C"]);
        const lines = String(stdout).split(/\r?\n/);
        for (const l of lines) {
          if (!l || l.length < 9 || l.charAt(7) !== " ") continue;
          if (l.startsWith("---") || l.startsWith(">") || /^Summary of conflicts:/i.test(l) || /^\s*(?:Text|Tree|Property|Skipped)\s+conflicts:/i.test(l)) continue;
          const col0 = l.charAt(0);
          const col1 = l.charAt(1);
          const col6 = l.charAt(6);
          if (!VALID_COL0.has(col0) || !VALID_COL1.has(col1) || !VALID_COL6.has(col6)) continue;
          const file = l.substring(8).trim();
          if (!file) continue;
          if (col0 === "C" || col1 === "C" || col6 === "C") conflicted.push(file);
          else if (col0 === "?" || col0 === "I") unversioned.push(file);
          else if (col0 !== " " || col1 !== " ") modified.push(file);
        }
      }
      const res = {
        system: "svn",
        root: vcs.root,
        files_under_test: modified,
        conflicted_files: conflicted,
        unversioned_files: unversioned,
        modified_count: modified.length,
        unversioned_count: unversioned.length,
        conflicted_count: conflicted.length,
        has_conflicts: conflicted.length > 0,
        is_dirty: Boolean(modified.length > 0 || unversioned.length > 0 || conflicted.length > 0)
      };
      if (vcsError) res.vcs_error = vcsError;
      onComplete(res);
    });
  } else if (vcs.system === "git") {
    execFile("git", ["status", "--porcelain"], ioOpts, (err, stdout, stderr) => {
      const modified = [];
      const conflicted = [];
      const unversioned = [];
      const stderrText = String(stderr || "").trim();
      const vcsError = (err || /\bfatal:|not a git repository/i.test(stderrText))
        ? (stderrText || (err ? (err.message || String(err)) : "git status error"))
        : "";
      if (stdout) {
        const lines = String(stdout).split(/\r?\n/).filter(Boolean);
        for (const l of lines) {
          if (l.length < 4) continue;
          const xy = l.substring(0, 2);
          const file = l.substring(3).trim();
          if (!file) continue;
          if (xy === "UU" || xy === "AA" || xy === "DD" || xy.includes("U")) {
            conflicted.push(file);
          } else if (xy === "??") {
            unversioned.push(file);
          } else {
            modified.push(file);
          }
        }
      }
      const res = {
        system: "git",
        root: vcs.root,
        files_under_test: modified,
        conflicted_files: conflicted,
        unversioned_files: unversioned,
        modified_count: modified.length,
        unversioned_count: unversioned.length,
        conflicted_count: conflicted.length,
        has_conflicts: conflicted.length > 0,
        is_dirty: Boolean(modified.length > 0 || unversioned.length > 0 || conflicted.length > 0)
      };
      if (vcsError) res.vcs_error = vcsError;
      onComplete(res);
    });
  } else {
    onComplete({
      system: "none",
      root: wsPath,
      files_under_test: [],
      conflicted_files: [],
      unversioned_files: [],
      modified_count: 0,
      unversioned_count: 0,
      conflicted_count: 0,
      has_conflicts: false,
      is_dirty: false
    });
  }
}

// --- REDACT-BEFORE-TRUNCATE HYGIENE HELPER (v2.6.0) ---
function redactBeforeTruncate(str, maxChars = 160) {
  try {
    const ct = require("./context_telemetry.js");
    if (ct && typeof ct.redactBeforeTruncate === "function") {
      return ct.redactBeforeTruncate(str, maxChars);
    }
  } catch (_) {}
  const marker = "[redacted]";
  let s = String(str == null ? "" : str)
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, `Bearer ${marker}`)
    .replace(/\bAIza[0-9A-Za-z_-]{20,64}\b/g, marker)
    .replace(/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,128}\b/g, marker)
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,64}\b/g, marker)
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,100}\b/g, marker)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, marker)
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|csrf[_-]?token|client[_-]?secret|password|passwd|secret|token)\s*([:=])\s*["']?([^\s"'`,;]{6,})["']?/gi, `$1$2${marker}`);
  const limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit <= 0 || s.length <= limit) return s;
  let cut = limit;
  let idx = s.indexOf(marker);
  while (idx !== -1 && idx < cut) {
    const end = idx + marker.length;
    if (cut > idx && cut < end) {
      cut = idx;
      break;
    }
    idx = s.indexOf(marker, end);
  }
  return s.slice(0, cut).trimEnd();
}

// --- ANIR MACHINE TUPLE SERIALISATION ENGINE (v1.5.0) ---
function sanitizeAnirToken(str, maxWords = 5) {
  if (!str || typeof str !== "string") return "EMPTY";
  const STOP = new Set([
    "THE", "A", "AN", "IN", "ON", "AT", "TO", "FOR", "OF", "WITH", "BY", "FROM",
    "AND", "OR", "IS", "ARE", "WAS", "WERE", "HAS", "HAVE", "HAD", "BEEN",
    "SUCCESSFULLY"
  ]);

  const raw = str
    .replace(/[^\w\s-]/g, " ")
    .trim()
    .toUpperCase()
    .split(/[\s-]+/)
    .filter(Boolean);

  const filtered = raw.length > 2
    ? raw.filter(w => !STOP.has(w)).slice(0, maxWords)
    : raw.slice(0, maxWords);

  return (filtered.length > 0 ? filtered : raw).join("_").slice(0, 48) || "EMPTY";
}

function extractExecutorModelLabel(modelVal) {
  if (!modelVal) return "";
  if (typeof modelVal === "string") return modelVal.trim();
  if (typeof modelVal === "object" && modelVal.rawLabel) return String(modelVal.rawLabel).trim();
  return "";
}

function mapStepModelTierToDropdown(tier) {
  switch (String(tier || "").trim().toUpperCase()) {
    case "NEON_HIGH": return "Gemini 4 Neon (High)";
    case "NEON_XHIGH": return "Gemini 4 Neon (XHigh)";
    case "HYDROGEN_XHIGH": return "Gemini 4 Hydrogen (XHigh)";
    case "HYDROGEN_HIGH": return "Gemini 4 Hydrogen (High)";
    default: return "";
  }
}

function resolveStageAwarePhaseDropdown(pgState) {
  if (!pgState || !pgState.plan || !Array.isArray(pgState.plan.steps) || pgState.plan.steps.length === 0) return "";
  const doneCount = Array.isArray(pgState.completed_steps)
    ? pgState.completed_steps.filter(s => s && s.status !== "FAILED").length
    : 0;
  const totalSteps = pgState.plan.steps.length;
  if (doneCount >= totalSteps) return "";
  const liveNextTierDropdown = mapStepModelTierToDropdown(pgState.next_step_model);
  if (liveNextTierDropdown) return liveNextTierDropdown;
  const nextStep = Math.min(totalSteps, doneCount + 1);
  const phases = Array.isArray(pgState.plan.model_phases) ? pgState.plan.model_phases : [];
  const matchedPhase = phases.find(p => p && nextStep >= Number(p.startStep || 1) && nextStep <= Number(p.endStep || totalSteps)) || phases[0];
  if (matchedPhase && matchedPhase.primaryDropdown) return String(matchedPhase.primaryDropdown).trim();
  const approvedLabel = extractExecutorModelLabel(pgState.approved_executor_model);
  if (approvedLabel) return approvedLabel;
  return "Gemini 4 Neon (High)";
}

function formatWaveQueueTag(pgStateOrWp) {
  const wp = (pgStateOrWp && pgStateOrWp.wave_program && typeof pgStateOrWp.wave_program === "object")
    ? pgStateOrWp.wave_program
    : pgStateOrWp;
  if (!wp || !Array.isArray(wp.waves) || wp.waves.length === 0) return "";
  const items = wp.waves.map(w => {
    const wNum = Number(w && w.wave_num) || 1;
    const label = String((w && w.label) || `Wave ${wNum}`).replace(/[\[\]|]/g, " ").trim();
    const shortLabel = label.length > 36 ? `${label.slice(0, 33)}...` : label;
    const passCount = Number(w && w.remediation_pass_count) || 0;
    const passTag = passCount > 0 ? `,pass=${passCount}` : "";
    return `W${wNum}=${(w && w.status) || "PENDING"}(${shortLabel}${passTag})`;
  });
  return `[WAVE_QUEUE: active=W${Number(wp.active_wave) || 1} | ${items.join(" | ")}]`;
}

function detectUnclosedStepWarning(pgState) {
  if (!pgState || typeof pgState !== "object" || pgState.stage !== "STAGE_2_EXECUTION") return "";
  const steps = (pgState.plan && Array.isArray(pgState.plan.steps)) ? pgState.plan.steps : null;
  const totalSteps = steps
    ? steps.length
    : (Number.isFinite(Number(pgState.total_steps)) ? Math.max(0, Number(pgState.total_steps)) : 0);
  const doneCount = Array.isArray(pgState.completed_steps)
    ? pgState.completed_steps.filter(s => s && s.status !== "FAILED").length
    : (Number.isFinite(Number(pgState.completed_steps_count)) ? Math.max(0, Number(pgState.completed_steps_count)) : 0);
  if (totalSteps > 0 && doneCount < totalSteps) {
    const nextStep = (Number(pgState.next_step) > 0 && Number(pgState.next_step) <= totalSteps)
      ? Number(pgState.next_step)
      : Math.min(totalSteps, doneCount + 1);
    return `STAGE_2_EXECUTION active with unclosed step ${nextStep}/${totalSteps} (${doneCount} completed) - run planning_step_complete(${nextStep}) before closing or resume step ${nextStep}`;
  }
  if (totalSteps === 0) {
    return "STAGE_2_EXECUTION active with unclosed step gate - verify or complete active execution before handoff";
  }
  return "";
}

function resolveUnifiedNextDropdown(pendingTasks, options = {}) {
  const pgState = options && options.pgState ? options.pgState : null;
  const packet = options && options.packet ? options.packet : null;
  const fallbackDropdown = options && options.fallbackDropdown ? String(options.fallbackDropdown).trim() : "";
  const tasks = Array.isArray(pendingTasks)
    ? pendingTasks
    : (packet && Array.isArray(packet.pending_tasks) ? packet.pending_tasks : []);

  if (pgState && typeof pgState === "object") {
    const wfPhase = String(pgState.workflow_phase || "").toUpperCase();
    const stage = String(pgState.stage || "").toUpperCase();
    if (wfPhase === "AWAITING_XPLAN" || wfPhase === "XPLAN_PASSED") {
      return "Gemini 4 Neon (High)";
    }
    if (stage === "STAGE_1_DISCUSSION") {
      return "Gemini 4 Neon (High)";
    }
    if (stage === "STAGE_2_EXECUTION" || stage === "AWAITING_APPROVAL") {
      const totalSteps = (pgState.plan && Array.isArray(pgState.plan.steps))
        ? pgState.plan.steps.length
        : (Number.isFinite(Number(pgState.total_steps)) ? Math.max(0, Number(pgState.total_steps)) : 0);
      const doneCount = Array.isArray(pgState.completed_steps)
        ? pgState.completed_steps.filter(s => s && s.status !== "FAILED").length
        : (Number.isFinite(Number(pgState.completed_steps_count)) ? Math.max(0, Number(pgState.completed_steps_count)) : 0);
      if (totalSteps > 0 && doneCount >= totalSteps) {
        return "Gemini 4 Neon (High)";
      }
      const phaseDropdown = resolveStageAwarePhaseDropdown(pgState);
      if (phaseDropdown) return phaseDropdown;
      const nextTierDropdown = mapStepModelTierToDropdown(pgState.next_step_model);
      if (nextTierDropdown) return nextTierDropdown;
      const approvedLabel = extractExecutorModelLabel(pgState.approved_executor_model);
      if (approvedLabel) return approvedLabel;
      return fallbackDropdown || "Gemini 4 Neon (High)";
    }
  }

  if (packet && typeof packet === "object") {
    if (packet.sprint_ready && packet.sprint_ready.recommended_dropdown) {
      return String(packet.sprint_ready.recommended_dropdown).trim();
    }
    if (packet.model_routing && packet.model_routing.next_dropdown) {
      return String(packet.model_routing.next_dropdown).trim();
    }
  }

  if (fallbackDropdown) return fallbackDropdown;
  if (tasks.length === 0) {
    return "Gemini 4 Neon (High)";
  }
  const firstTask = String(tasks[0] || "");
  if (/\b(?:cplan|stage\s*1|gemini\s*4\s*neon|neon_high)\b/i.test(firstTask)) {
    return "Gemini 4 Neon (High)";
  }
  return "Gemini 4 Neon (High)";
}

function evaluateResumeModelCompatibility(activeTier, expectedDropdown) {
  const rawActual = String(activeTier || "UNK").trim();
  const upperActual = rawActual.toUpperCase();
  const normalizedActual = ["UNK", "RET", "N4H", "N4X", "H4H", "H4X"].includes(upperActual)
    ? upperActual
    : classifyModelSelectionLabel(rawActual);
  const expected = String(expectedDropdown || "").trim();
  if (!normalizedActual || normalizedActual === "UNK") {
    return { compatible: true, code: "OK", expected, actual: "UNK" };
  }
  if (normalizedActual === "RET") {
    return { compatible: false, code: "TURN0_WRONG_MODEL_HALT", expected, actual: "RET" };
  }
  const expectedFamily = /\bneon\b/i.test(expected)
    ? "NEON"
    : (/\bhydrogen\b/i.test(expected) ? "HYDROGEN" : "");
  const actualFamily = normalizedActual.startsWith("N4")
    ? "NEON"
    : (normalizedActual.startsWith("H4") ? "HYDROGEN" : "UNK");
  if (expectedFamily && actualFamily !== "UNK" && actualFamily !== expectedFamily) {
    return { compatible: false, code: "TURN0_WRONG_MODEL_HALT", expected, actual: normalizedActual };
  }
  return { compatible: true, code: "OK", expected, actual: normalizedActual };
}

function buildPgGateTag(pgState, fallbackDropdown) {
  if (!pgState || typeof pgState !== "object") {
    return `[PG_GATE: STAGE := STAGE_1_DISCUSSION | LOCK := LOCKED | STEP := 0/0 | NEXT := 0 | MODEL := ${fallbackDropdown || "Gemini 4 Neon (High)"} | NONCE := none]`;
  }
  const stage = pgState.stage || "STAGE_1_DISCUSSION";
  const isUnlocked = stage === "STAGE_2_EXECUTION";
  const steps = (pgState.plan && Array.isArray(pgState.plan.steps)) ? pgState.plan.steps : null;
  const totalSteps = steps
    ? steps.length
    : (Number.isFinite(Number(pgState.total_steps)) ? Math.max(0, Number(pgState.total_steps)) : 0);
  const doneCount = Array.isArray(pgState.completed_steps)
    ? pgState.completed_steps.filter(s => s && s.status !== "FAILED").length
    : (Number.isFinite(Number(pgState.completed_steps_count)) ? Math.max(0, Number(pgState.completed_steps_count)) : 0);
  const nextStep = (totalSteps > 0 && doneCount < totalSteps)
    ? (Number.isFinite(Number(pgState.next_step)) && Number(pgState.next_step) > 0
      ? Math.min(totalSteps, Number(pgState.next_step))
      : Math.min(totalSteps, doneCount + 1))
    : 0;
  const modelHint = resolveUnifiedNextDropdown([], {
    pgState,
    fallbackDropdown: fallbackDropdown || "Gemini 4 Neon (High)"
  });
  const nonce = pgState.plan_nonce || (pgState.plan && pgState.plan.plan_nonce) || "none";
  return `[PG_GATE: STAGE := ${stage} | LOCK := ${isUnlocked ? "UNLOCKED" : "LOCKED"} | STEP := ${doneCount}/${totalSteps} | NEXT := ${nextStep} | MODEL := ${modelHint} | NONCE := ${nonce}]`;
}

function resolveNextDropdownGuidance(pendingTasks, options = {}) {
  return resolveUnifiedNextDropdown(pendingTasks, options);
}

function resolveExportModelTier(conversationId, wsPath) {
  try {
    const info = findTranscriptPath(conversationId);
    if (info && info.path && fs.existsSync(info.path)) {
      const cached = transcriptCache.get(info.path);
      if (cached && cached.modelInfo && cached.modelInfo.tierCode) {
        return cached.modelInfo.tierCode;
      }
      const st = fs.statSync(info.path);
      const detected = detectTranscriptModelTier(info.path, st.size);
      if (detected && detected.tierCode) return detected.tierCode;
    }
  } catch (_) {}
  try {
    const { partitionedFile, globalFile } = resolveHealthStatusFile(wsPath);
    for (const candidate of [partitionedFile, globalFile]) {
      if (candidate && fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
        if (parsed && parsed.economic && parsed.economic.modelTier) {
          return String(parsed.economic.modelTier);
        }
      }
    }
  } catch (_) {}
  return "UNK";
}

function computeSanitisedWorkingTreeHash(wsPath) {
  try {
    if (!wsPath || typeof wsPath !== "string" || !fs.existsSync(wsPath)) return "untracked";
    const vcs = findVcsRoot(wsPath);
    if (!vcs || (vcs.system !== "svn" && vcs.system !== "git")) return "untracked";
    const root = vcs.root;
    const spawnOpts = { cwd: root, encoding: "utf8", timeout: 15000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 };
    const statusRes = vcs.system === "svn"
      ? spawnSync("svn", ["status"], spawnOpts)
      : spawnSync("git", ["status", "--porcelain"], spawnOpts);
    const stderrText = String(statusRes.stderr || "");
    if (statusRes.error || statusRes.status !== 0 || /\b(?:W155007|E155007)\b|is not a working copy|not a git repository/i.test(stderrText)) {
      return "untracked";
    }
    const rawStatus = String(statusRes.stdout || "");
    const entries = rawStatus
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => {
        if (!l) return false;
        if (/(?:^|[\\\/])(?:scratch|temp|_tmp_|__mock_|\.system_generated|\.gemini)[\\\/]/i.test(l)) return false;
        if (/^(?:\?|\?\?)\s+/.test(l)) {
          const rel = l.replace(/^(?:\?|\?\?)\s+/, "").trim().replace(/\\/g, "/");
          const isCodebaseDir = /^(?:mcps|tools|tests|rfcs|docs|scripts|bundle)\//i.test(rel);
          return isCodebaseDir && /\.(?:js|py|ts|cs|sql|json|md)$/i.test(rel);
        }
        return !/^\?\s+/.test(l);
      })
      .sort();
    const enriched = entries.map(e => {
      const rel = e.replace(/^[A-Z?!~+\s]+/, "").trim();
      const full = path.resolve(root, rel);
      try {
        if (fs.existsSync(full)) {
          const st = fs.statSync(full);
          if (st.isFile() && st.size <= 10 * 1024 * 1024) {
            const contentDigest = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex").slice(0, 16);
            return `${e}:${st.size}:${contentDigest}`;
          }
          return `${e}:${st.size}:${Math.floor(st.mtimeMs)}`;
        }
      } catch (_) {}
      return e;
    }).join("\n");
    return crypto.createHash("sha256").update(enriched).digest("hex").slice(0, 16);
  } catch (_) {
    return "untracked";
  }
}

let cachedSessionDatabaseSync = undefined;
function getSessionSqliteDatabaseSync() {
  if (cachedSessionDatabaseSync !== undefined) return cachedSessionDatabaseSync;
  try {
    const mod = require("node:sqlite");
    cachedSessionDatabaseSync = (mod && typeof mod.DatabaseSync === "function") ? mod.DatabaseSync : null;
  } catch (_) {
    cachedSessionDatabaseSync = null;
  }
  return cachedSessionDatabaseSync;
}

function resolvePlansDbPath(opts = {}) {
  const override = opts.plansDbPath || opts.dbPath || process.env.PLANNING_GUARD_PLANS_DB;
  if (override && String(override).trim()) {
    return path.resolve(String(override).trim());
  }
  if (process.env.PLANNING_GUARD_HOME_DIR && String(process.env.PLANNING_GUARD_HOME_DIR).trim()) {
    return path.join(path.resolve(String(process.env.PLANNING_GUARD_HOME_DIR).trim()), "plans.db");
  }
  return USER_HOME ? path.join(USER_HOME, ".gemini", "antigravity", "planning-guard", "plans.db") : "";
}

function resolvePlanningGuardActiveStatusFile(opts = {}) {
  if (opts.activeStatusPath && String(opts.activeStatusPath).trim()) {
    return path.resolve(String(opts.activeStatusPath).trim());
  }
  if (process.env.PLANNING_GUARD_HOME_DIR && String(process.env.PLANNING_GUARD_HOME_DIR).trim()) {
    return path.join(path.resolve(String(process.env.PLANNING_GUARD_HOME_DIR).trim()), "active_status.json");
  }
  const explicitDb = opts.plansDbPath || opts.dbPath || process.env.PLANNING_GUARD_PLANS_DB;
  if (explicitDb && String(explicitDb).trim()) {
    return path.join(path.dirname(path.resolve(String(explicitDb).trim())), "active_status.json");
  }
  return USER_HOME ? path.join(USER_HOME, ".gemini", "antigravity", "planning-guard", "active_status.json") : "";
}

function resolvePlanningGuardWorkspaceJsonCandidates(wsPath, partitionKey, opts = {}) {
  const candidates = [];
  if (!partitionKey) return candidates;
  const seen = new Set();
  const addHome = (homeDir) => {
    if (!homeDir || !String(homeDir).trim()) return;
    const fp = path.join(path.resolve(String(homeDir).trim()), "workspaces", `workspace-${partitionKey}.json`);
    const key = path.resolve(fp).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(fp);
    }
  };
  if (opts.planningGuardHomeDir) addHome(opts.planningGuardHomeDir);
  if (process.env.PLANNING_GUARD_HOME_DIR) addHome(process.env.PLANNING_GUARD_HOME_DIR);
  const explicitDb = opts.plansDbPath || opts.dbPath || process.env.PLANNING_GUARD_PLANS_DB;
  if (explicitDb && String(explicitDb).trim()) {
    addHome(path.dirname(path.resolve(String(explicitDb).trim())));
  }
  if (USER_HOME) {
    addHome(path.join(USER_HOME, ".gemini", "antigravity", "planning-guard"));
  }
  return candidates;
}

function resolveConversationLaneFromPlansDb(wsPath, conversationId, opts = {}) {
  const convId = String(conversationId || "").trim();
  if (!convId) return null;
  const plansDbPath = resolvePlansDbPath(opts);
  if (!plansDbPath || !fs.existsSync(plansDbPath)) return null;
  const DatabaseSync = getSessionSqliteDatabaseSync();
  if (!DatabaseSync) return null;
  const wsHash = wsPath ? hashWorkspacePath(wsPath) : null;
  let db = null;
  try {
    db = openPlansDbReadOnly(plansDbPath);
    if (!db) return null;
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_lanes'").get();
    if (!tbl) return null;
    const row = wsHash
      ? db.prepare("SELECT lane_id FROM conversation_lanes WHERE conversation_id = ? AND workspace_hash = ? LIMIT 1").get(convId, wsHash)
      : db.prepare("SELECT lane_id FROM conversation_lanes WHERE conversation_id = ? LIMIT 1").get(convId);
    if (row && row.lane_id) {
      return normalizeLaneId(row.lane_id);
    }
    return null;
  } catch (_) {
    return null;
  } finally {
    if (db) {
      try { db.close(); } catch (err) { void err; }
    }
  }
}

function resolveEffectiveLaneId(wsPath, opts = {}) {
  const safeOpts = (opts && typeof opts === "object") ? opts : {};
  const wsHash = wsPath ? hashWorkspacePath(wsPath) : null;
  const explicit = safeOpts.laneId || safeOpts.lane_id || safeOpts.lane || safeOpts.channel_name;
  if (explicit && String(explicit).trim()) {
    return normalizeLaneId(stripWorkspaceHashLanePrefix(explicit, wsHash));
  }
  const convId = safeOpts.conversationId || safeOpts.conversation_id;
  if (convId && String(convId).trim()) {
    const bound = resolveConversationLaneFromPlansDb(wsPath, convId, safeOpts);
    if (bound) return bound;
  }
  return "default";
}

function bindConversationLaneInPlansDb(conversationId, wsPath, laneId, opts = {}) {
  const convId = String(conversationId || "").trim();
  if (!convId || convId === "active-successor-session" || !wsPath) return false;
  const plansDbPath = resolvePlansDbPath(opts);
  if (!plansDbPath || !fs.existsSync(plansDbPath)) return false;
  const DatabaseSync = getSessionSqliteDatabaseSync();
  if (!DatabaseSync) return false;
  const wsHash = hashWorkspacePath(wsPath);
  if (!wsHash) return false;
  const safeLane = normalizeLaneId(laneId);
  let db = null;
  try {
    db = new DatabaseSync(plansDbPath);
    db.exec("PRAGMA busy_timeout = 1000;");
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_lanes'").get();
    if (!tbl) return false;
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT INTO conversation_lanes (conversation_id, workspace_hash, lane_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        workspace_hash = excluded.workspace_hash,
        lane_id = excluded.lane_id,
        updated_at = excluded.updated_at
    `).run(convId, wsHash, safeLane, nowIso);
    return true;
  } catch (_) {
    return false;
  } finally {
    if (db) {
      try { db.close(); } catch (err) { void err; }
    }
  }
}

function readPlanningGuardWorkspaceLanes(wsPath, opts = {}) {
  if (!wsPath || typeof wsPath !== "string") return [];
  const wsHash = hashWorkspacePath(wsPath);
  if (!wsHash) return [];
  const nowMs = Number.isFinite(Number(opts && opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const pendingHandoffs = listPendingWorkspaceHandoffs(wsPath);
  const pendingLaneSet = new Set(pendingHandoffs.map(h => normalizeLaneId(h.lane_id)));

  let rawLanes = [];
  let hasWorkspaceLanesTable = false;
  const convsByLane = new Map();

  const plansDbPath = resolvePlansDbPath(opts);
  if (plansDbPath && fs.existsSync(plansDbPath)) {
    const DatabaseSync = getSessionSqliteDatabaseSync();
    if (DatabaseSync) {
      let db = null;
      try {
        db = openPlansDbReadOnly(plansDbPath);
        if (db) {
          const tblRows = db.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('workspace_lanes', 'conversation_lanes')"
          ).all();
          const tblSet = new Set(tblRows.map(r => String(r && r.name)));
          if (tblSet.has("conversation_lanes")) {
            const convRows = db.prepare(
              "SELECT conversation_id, lane_id FROM conversation_lanes WHERE workspace_hash = ? ORDER BY updated_at DESC"
            ).all(wsHash);
            for (const cr of convRows) {
              if (!cr || !cr.conversation_id) continue;
              const lid = normalizeLaneId(cr.lane_id);
              const list = convsByLane.get(lid) || [];
              list.push(String(cr.conversation_id));
              convsByLane.set(lid, list);
            }
          }
          if (tblSet.has("workspace_lanes")) {
            hasWorkspaceLanesTable = true;
            const rows = db.prepare(`
              SELECT workspace_hash, lane_id, partition_key, workspace_root, feature, stage, workflow_phase,
                     owner_conversation_id, origin_conversation_id, plan_path, leased_files_json, status,
                     last_activity_at, created_at, updated_at
              FROM workspace_lanes
              WHERE workspace_hash = ? AND status = 'ACTIVE'
              ORDER BY CASE WHEN lane_id = 'default' THEN 0 ELSE 1 END, last_activity_at DESC, lane_id ASC
            `).all(wsHash);
            rawLanes = rows.map(r => {
              let leasedFiles = [];
              if (r.leased_files_json) {
                try {
                  const parsed = JSON.parse(r.leased_files_json);
                  if (Array.isArray(parsed)) leasedFiles = parsed;
                } catch (err) { void err; }
              }
              return {
                workspace_hash: r.workspace_hash,
                lane_id: normalizeLaneId(r.lane_id),
                partition_key: r.partition_key || computeLanePartitionKey(wsPath, r.lane_id),
                workspace_root: r.workspace_root || wsPath,
                feature: r.feature || null,
                stage: r.stage || "STAGE_1_DISCUSSION",
                workflow_phase: r.workflow_phase || "DISCUSSION",
                owner_conversation_id: r.owner_conversation_id || null,
                origin_conversation_id: r.origin_conversation_id || null,
                plan_path: r.plan_path || null,
                leased_files: leasedFiles,
                status: r.status || "ACTIVE",
                last_activity_at: r.last_activity_at || r.updated_at || "",
                created_at: r.created_at || "",
                updated_at: r.updated_at || ""
              };
            });
          }
        }
      } catch (err) { void err;
      } finally {
        if (db) {
          try { db.close(); } catch (err) { void err; }
        }
      }
    }
  }

  if (!hasWorkspaceLanesTable) {
    const activeStatusFile = resolvePlanningGuardActiveStatusFile(opts);
    if (activeStatusFile && fs.existsSync(activeStatusFile)) {
      try {
        const snap = JSON.parse(fs.readFileSync(activeStatusFile, "utf8"));
        if (snap && snap.workspaceHash === wsHash && snap.lanes && typeof snap.lanes === "object") {
          for (const [k, v] of Object.entries(snap.lanes)) {
            if (!v || typeof v !== "object") continue;
            const st = String(v.status || "ACTIVE").toUpperCase();
            if (st !== "ACTIVE") continue;
            const lid = normalizeLaneId(v.lane_id || k);
            rawLanes.push({
              workspace_hash: wsHash,
              lane_id: lid,
              partition_key: v.partition_key || computeLanePartitionKey(wsPath, lid),
              workspace_root: v.workspace_root || snap.workspaceRoot || wsPath,
              feature: v.feature || null,
              stage: v.stage || "STAGE_1_DISCUSSION",
              workflow_phase: v.workflow_phase || "DISCUSSION",
              owner_conversation_id: v.owner_conversation_id || null,
              origin_conversation_id: v.origin_conversation_id || null,
              plan_path: v.plan_path || null,
              leased_files: Array.isArray(v.leased_files) ? v.leased_files : [],
              status: st,
              last_activity_at: v.last_activity_at || v.updated_at || "",
              created_at: v.created_at || "",
              updated_at: v.updated_at || ""
            });
          }
        }
      } catch (err) { void err; }
    }
  }

  return rawLanes.map(lane => {
    const actMs = Date.parse(lane.last_activity_at || lane.updated_at || "");
    const idleMs = Number.isFinite(actMs) ? Math.max(0, nowMs - actMs) : 0;
    const isStale = idleMs > STALE_LANE_IDLE_MS;
    const leasedFiles = Array.isArray(lane.leased_files) ? lane.leased_files : [];
    const boundConvs = convsByLane.get(lane.lane_id) || [];
    return {
      ...lane,
      leased_files: leasedFiles,
      leased_files_count: leasedFiles.length,
      bound_conversations: boundConvs,
      idle_ms: idleMs,
      stale: isStale,
      is_stale: isStale,
      pending_resumption: pendingLaneSet.has(lane.lane_id)
    };
  });
}

const plansDbHudSchemaCache = new Map();

function openPlansDbReadOnly(plansDbPath) {
  const DatabaseSync = getSessionSqliteDatabaseSync();
  if (!DatabaseSync || !plansDbPath || !fs.existsSync(plansDbPath)) return null;
  const db = new DatabaseSync(plansDbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;');
  } catch (err) {
    void err;
  }
  return db;
}

function getPlansDbHudSchemaMeta(db, plansDbPath) {
  const resolved = path.resolve(plansDbPath);
  const statSig = getPlansDbStatSignature({ plansDbPath: resolved });
  const cached = plansDbHudSchemaCache.get(resolved);
  if (cached && cached.statSig === statSig) {
    return cached.meta;
  }
  const tblRows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('workspace_state', 'programs', 'waves')"
  ).all();
  const tblSet = new Set(tblRows.map(r => String(r && r.name)));
  const hasWaveTables = tblSet.has("programs") && tblSet.has("waves");
  if (!tblSet.has("workspace_state")) {
    const meta = { hasTable: false, hasHudCols: false, hasStepCountCols: false, hasWaveTables };
    plansDbHudSchemaCache.set(resolved, { statSig, meta });
    return meta;
  }
  const cols = db.prepare("PRAGMA table_xinfo(workspace_state)").all();
  const colNames = new Set(cols.map(c => String(c && c.name).toLowerCase()));
  const hasHudCols = ["stage", "workflow_phase", "active_feature", "plan_nonce", "next_step"]
    .every(c => colNames.has(c));
  const hasStepCountCols = colNames.has("total_steps") && colNames.has("completed_steps_count");
  const meta = { hasTable: true, hasHudCols, hasStepCountCols, hasWaveTables };
  plansDbHudSchemaCache.set(resolved, { statSig, meta });
  return meta;
}

function readPlanningStateFromSqlite(wsPath, opts = {}) {
  try {
    if (!wsPath || typeof wsPath !== "string") return null;
    const plansDbPath = resolvePlansDbPath(opts);
    if (!plansDbPath || !fs.existsSync(plansDbPath)) return null;

    const normLower = path.resolve(wsPath).toLowerCase().replace(/\\/g, "/");
    const laneId = resolveEffectiveLaneId(wsPath, opts);
    const partitionKey = opts.partitionKey || computeLanePartitionKey(wsPath, laneId);
    let db = null;
    try {
      db = openPlansDbReadOnly(plansDbPath);
      if (!db) return null;
      const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state'").get();
      if (!tbl) return null;
      let row = db.prepare(`
        SELECT workspace_hash, workspace_root, state_json, updated_at
        FROM workspace_state
        WHERE workspace_hash = ?
        LIMIT 1
      `).get(partitionKey);
      if (!row && laneId === "default") {
        row = db.prepare(`
          SELECT workspace_hash, workspace_root, state_json, updated_at
          FROM workspace_state
          WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          LIMIT 1
        `).get(normLower);
      }
      if (!row || !row.state_json) return null;
      const parsed = JSON.parse(row.state_json);
      if (!parsed || typeof parsed !== "object") return null;
      if (parsed.allowed_steps === null && parsed.execution_mode === "BATCH_EXECUTION") {
        parsed.allowed_steps = Infinity;
      }
      const updatedAt = row.updated_at || parsed.updated_at || "";
      const updatedAtMs = updatedAt ? (Date.parse(updatedAt) || 0) : 0;
      return { state: parsed, updatedAt, updatedAtMs };
    } finally {
      if (db) {
        try { db.close(); } catch (_) {}
      }
    }
  } catch (_) {
    return null;
  }
}

function readPlanningHudFromSqlite(wsPath, opts = {}) {
  try {
    if (!wsPath || typeof wsPath !== "string") return null;
    const plansDbPath = resolvePlansDbPath(opts);
    if (!plansDbPath || !fs.existsSync(plansDbPath)) return null;

    const normLower = path.resolve(wsPath).toLowerCase().replace(/\\/g, "/");
    const laneId = resolveEffectiveLaneId(wsPath, opts);
    const partitionKey = opts.partitionKey || computeLanePartitionKey(wsPath, laneId);
    let db = null;
    try {
      db = openPlansDbReadOnly(plansDbPath);
      if (!db) return null;
      const schemaMeta = getPlansDbHudSchemaMeta(db, plansDbPath);
      if (!schemaMeta.hasTable) return null;

      if (!schemaMeta.hasHudCols) {
        if (db) {
          try { db.close(); } catch (_) {}
          db = null;
        }
        const fb = readPlanningStateFromSqlite(wsPath, { ...opts, laneId, partitionKey });
        return fb ? { ...fb, source: "pre_v5_fallback" } : null;
      }

      const stepCountSelect = schemaMeta.hasStepCountCols ? ", total_steps, completed_steps_count" : "";
      const selectSql = `
        SELECT workspace_hash, workspace_root, stage, workflow_phase, active_feature,
               plan_nonce, next_step, next_step_model, execution_mode, working_tree_hash, updated_at${stepCountSelect}
        FROM workspace_state
      `;
      let row = db.prepare(`${selectSql} WHERE workspace_hash = ? LIMIT 1`).get(partitionKey);
      if (!row && laneId === "default") {
        row = db.prepare(`${selectSql} WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? LIMIT 1`).get(normLower);
      }
      if (!row) return null;

      const updatedAt = row.updated_at || "";
      const updatedAtMs = updatedAt ? (Date.parse(updatedAt) || 0) : 0;
      const hudState = {
        lane_id: laneId,
        stage: row.stage || "STAGE_1_DISCUSSION",
        workflow_phase: row.workflow_phase || "DISCUSSION",
        active_feature: row.active_feature || null,
        plan_nonce: row.plan_nonce || null,
        next_step: row.next_step != null ? Number(row.next_step) : null,
        next_step_model: row.next_step_model || null,
        execution_mode: row.execution_mode || null,
        working_tree_hash: row.working_tree_hash || null,
        updated_at: updatedAt
      };
      if (schemaMeta.hasStepCountCols) {
        hudState.total_steps = row.total_steps != null ? Number(row.total_steps) : 0;
        hudState.completed_steps_count = row.completed_steps_count != null ? Number(row.completed_steps_count) : 0;
      }
      if (schemaMeta.hasWaveTables) {
        try {
          let progRow = db.prepare(
            "SELECT program_id, active_wave FROM programs WHERE workspace_hash = ? LIMIT 1"
          ).get(partitionKey);
          if (!progRow && laneId === "default") {
            progRow = db.prepare(
              "SELECT program_id, active_wave FROM programs WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? LIMIT 1"
            ).get(normLower);
          }
          if (progRow && progRow.program_id) {
            const waveRows = db.prepare(
              "SELECT wave_num, label, status, remediation_pass_count FROM waves WHERE program_id = ? ORDER BY wave_num ASC"
            ).all(progRow.program_id);
            if (Array.isArray(waveRows) && waveRows.length > 0) {
              hudState.wave_program = {
                active_wave: Number(progRow.active_wave) || 1,
                waves: waveRows.map(w => ({
                  wave_num: Number(w.wave_num) || 1,
                  label: w.label || `Wave ${Number(w.wave_num) || 1}`,
                  status: w.status || "PENDING",
                  remediation_pass_count: Number(w.remediation_pass_count) || 0
                }))
              };
            }
          }
        } catch (_) {
          // Non-fatal: partial/older wave schema
        }
      }
      return {
        state: hudState,
        updatedAt,
        updatedAtMs,
        source: "sqlite_hud"
      };
    } finally {
      if (db) {
        try { db.close(); } catch (_) {}
      }
    }
  } catch (_) {
    return null;
  }
}

function getPlansDbStatSignature(opts = {}) {
  try {
    const plansDbPath = resolvePlansDbPath(opts);
    if (!plansDbPath) return "no_db_path";
    let dbPart = "missing";
    if (fs.existsSync(plansDbPath)) {
      const st = fs.statSync(plansDbPath);
      dbPart = `${st.mtimeMs}:${st.size}`;
    }
    const walPath = `${plansDbPath}-wal`;
    let walPart = "no_wal";
    if (fs.existsSync(walPath)) {
      const wst = fs.statSync(walPath);
      walPart = `${wst.mtimeMs}:${wst.size}`;
    }
    return `${dbPart}|${walPart}`;
  } catch (_) {
    return "stat_error";
  }
}

function buildEmptyPlansAndArchives() {
  return {
    available: false,
    activePlan: null,
    waves: [],
    openDefects: [],
    archives: {
      totalCount: 0,
      pinnedCount: 0,
      rollingCount: 0,
      expiringSoonCount: 0,
      collections: [],
      rawBytesTotal: 0,
      storedBytesTotal: 0,
      savingsPct: 0,
      rows: []
    },
    jobMetrics: {
      totalJobs: 0,
      avgFirstPassRatePct: 0,
      totalRetries: 0,
      totalDefectsCaught: 0,
      totalDefectsResolved: 0,
      recent: []
    },
    hotspots: [],
    invariantsCount: 0,
    baselinesCount: 0
  };
}

function readCockpitPlansAndArchivesFromSqlite(wsPath, opts = {}) {
  const out = buildEmptyPlansAndArchives();
  try {
    if (!wsPath || typeof wsPath !== "string") return out;
    const plansDbPath = resolvePlansDbPath(opts);
    if (!plansDbPath || !fs.existsSync(plansDbPath)) return out;
    const DatabaseSync = getSessionSqliteDatabaseSync();
    if (!DatabaseSync) return out;

    const normLower = path.resolve(wsPath).toLowerCase().replace(/\\/g, "/");
    const wsHash = hashWorkspacePath(wsPath);
    if (!wsHash) return out;

    let db = null;
    try {
      db = openPlansDbReadOnly(plansDbPath);
      if (!db) return out;
      const tblRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      const tables = new Set(tblRows.map(r => r && r.name).filter(Boolean));
      if (tables.size === 0) return out;
      out.available = true;

      let prog = null;
      if (tables.has("programs")) {
        const laneId = resolveEffectiveLaneId(wsPath, opts);
        const partitionKey = opts.partitionKey || computeLanePartitionKey(wsPath, laneId);
        if (partitionKey) {
          prog = db.prepare(`
            SELECT program_id, workspace_hash, workspace_root, feature, plan_path, plan_nonce,
                   plan_version, executor_profile, working_tree_hash, workflow_phase, active_wave, updated_at
            FROM programs
            WHERE workspace_hash = ?
            ORDER BY updated_at DESC
            LIMIT 1
          `).get(partitionKey);
        }
        if (!prog) {
          prog = db.prepare(`
            SELECT program_id, workspace_hash, workspace_root, feature, plan_path, plan_nonce,
                   plan_version, executor_profile, working_tree_hash, workflow_phase, active_wave, updated_at
            FROM programs
            WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
            ORDER BY updated_at DESC
            LIMIT 1
          `).get(wsHash, normLower);
        }
      }

      if (prog) {
        const activeWave = Number(prog.active_wave || 1);
        let stepRows = [];
        if (tables.has("steps") && tables.has("waves")) {
          stepRows = db.prepare(`
            SELECT s.step_num, s.title, s.model_tier, s.status, s.completed_at
            FROM steps s
            JOIN waves w ON w.wave_id = s.wave_id
            WHERE s.program_id = ? AND w.wave_num = ?
            ORDER BY s.step_num ASC
          `).all(prog.program_id, activeWave);
        }
        out.activePlan = {
          programId: prog.program_id,
          feature: prog.feature || "",
          workflowPhase: prog.workflow_phase || "DISCUSSION",
          executorProfile: prog.executor_profile || "hydrogen",
          activeWave,
          planVersion: prog.plan_version || "4.2",
          planNonce: prog.plan_nonce || "",
          workingTreeHash: prog.working_tree_hash || "",
          planPath: prog.plan_path || "",
          updatedAt: prog.updated_at || "",
          stepsTotal: stepRows.length,
          stepsCompleted: stepRows.filter(s => s && s.status === "COMPLETED").length,
          steps: stepRows.map(s => ({
            stepNum: Number(s.step_num || 0),
            title: String(s.title || ""),
            modelTier: String(s.model_tier || ""),
            status: String(s.status || "PENDING")
          }))
        };

        if (tables.has("waves")) {
          const waveRows = db.prepare(`
            SELECT wave_num, label, status, remediation_pass_count, plan_nonce, updated_at
            FROM waves
            WHERE program_id = ?
            ORDER BY wave_num ASC
          `).all(prog.program_id);
          out.waves = waveRows.map(w => ({
            waveNum: Number(w.wave_num || 1),
            label: String(w.label || ""),
            status: String(w.status || "PENDING"),
            passCount: Number(w.remediation_pass_count || 0),
            updatedAt: w.updated_at || ""
          }));
        }
      }

      if (tables.has("defects")) {
        const defectRows = tables.has("programs")
          ? db.prepare(`
              SELECT d.defect_id, d.severity, d.status, d.wave_num, d.step_num, d.target_file, d.summary, d.source, d.created_at
              FROM defects d
              LEFT JOIN programs p ON p.program_id = d.program_id
              WHERE d.status = 'OPEN'
                AND (d.workspace_hash = ? OR LOWER(REPLACE(p.workspace_root, '\\', '/')) = ?)
              ORDER BY d.severity ASC, d.created_at DESC
              LIMIT 25
            `).all(wsHash, normLower)
          : db.prepare(`
              SELECT defect_id, severity, status, wave_num, step_num, target_file, summary, source, created_at
              FROM defects
              WHERE status = 'OPEN' AND workspace_hash = ?
              ORDER BY severity ASC, created_at DESC
              LIMIT 25
            `).all(wsHash);
        out.openDefects = defectRows.map(d => ({
          id: d.defect_id,
          severity: d.severity || "P1",
          status: d.status || "OPEN",
          waveNum: d.wave_num != null ? Number(d.wave_num) : null,
          stepNum: d.step_num != null ? Number(d.step_num) : null,
          targetFile: d.target_file || "",
          summary: d.summary || "",
          source: d.source || "",
          createdAt: d.created_at || ""
        }));
      }

      if (tables.has("plan_archives")) {
        const archRows = db.prepare(`
          SELECT archive_id, collection_name, feature, wave_num, total_waves, status,
                 retention_mode, ttl_days, expires_at, executor_profile,
                 steps_total, steps_completed, defects_caught, defects_resolved,
                 compression_codec, raw_bytes, stored_bytes, archived_at
          FROM plan_archives
          WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          ORDER BY archived_at DESC
        `).all(wsHash, normLower);

        let pinnedCount = 0;
        let rollingCount = 0;
        let expiringSoonCount = 0;
        let rawBytesTotal = 0;
        let storedBytesTotal = 0;
        const collSet = new Set();
        const soonCutoffMs = Date.now() + (7 * 86400000);
        for (const r of archRows) {
          if (!r) continue;
          rawBytesTotal += Number(r.raw_bytes || 0);
          storedBytesTotal += Number(r.stored_bytes || 0);
          if (r.collection_name && String(r.collection_name).trim()) {
            collSet.add(String(r.collection_name).trim());
          }
          if (r.retention_mode === "permanent") {
            pinnedCount++;
          } else {
            rollingCount++;
            if (r.expires_at) {
              const expMs = Date.parse(r.expires_at);
              if (Number.isFinite(expMs) && expMs <= soonCutoffMs) {
                expiringSoonCount++;
              }
            }
          }
        }
        const savingsPct = rawBytesTotal > 0
          ? Math.max(0, Math.round(((rawBytesTotal - storedBytesTotal) / rawBytesTotal) * 100))
          : 0;
        out.archives = {
          totalCount: archRows.length,
          pinnedCount,
          rollingCount,
          expiringSoonCount,
          collections: Array.from(collSet).sort(),
          rawBytesTotal,
          storedBytesTotal,
          savingsPct,
          rows: archRows.slice(0, 15).map(r => ({
            archiveId: r.archive_id,
            collectionName: r.collection_name || "",
            feature: r.feature || "",
            waveNum: Number(r.wave_num || 1),
            totalWaves: Number(r.total_waves || 1),
            status: r.status || "",
            retentionMode: r.retention_mode || "rolling",
            ttlDays: r.ttl_days != null ? Number(r.ttl_days) : null,
            expiresAt: r.expires_at || null,
            stepsTotal: Number(r.steps_total || 0),
            stepsCompleted: Number(r.steps_completed || 0),
            defectsCaught: Number(r.defects_caught || 0),
            defectsResolved: Number(r.defects_resolved || 0),
            codec: r.compression_codec || "raw",
            rawBytes: Number(r.raw_bytes || 0),
            storedBytes: Number(r.stored_bytes || 0),
            archivedAt: r.archived_at || ""
          }))
        };
      }

      if (tables.has("job_metrics")) {
        const agg = db.prepare(`
          SELECT COUNT(*) AS total_jobs,
                 COALESCE(SUM(steps_total), 0) AS steps_sum,
                 COALESCE(SUM(first_pass_steps), 0) AS fp_sum,
                 COALESCE(SUM(retry_count), 0) AS retries_sum,
                 COALESCE(SUM(defects_caught), 0) AS caught_sum,
                 COALESCE(SUM(defects_resolved), 0) AS resolved_sum
          FROM job_metrics
          WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
        `).get(wsHash, normLower);
        const recentRows = db.prepare(`
          SELECT metric_id, feature, wave_num, executor_profile, steps_total, first_pass_steps,
                 retry_count, amendments_count, remediation_passes, defects_caught, defects_resolved,
                 slice_cache_hits, duration_ms, completed_at
          FROM job_metrics
          WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          ORDER BY completed_at DESC
          LIMIT 10
        `).all(wsHash, normLower);
        const stepsSum = Number((agg && agg.steps_sum) || 0);
        const fpSum = Number((agg && agg.fp_sum) || 0);
        out.jobMetrics = {
          totalJobs: Number((agg && agg.total_jobs) || 0),
          avgFirstPassRatePct: stepsSum > 0 ? Math.round((fpSum / stepsSum) * 100) : 0,
          totalRetries: Number((agg && agg.retries_sum) || 0),
          totalDefectsCaught: Number((agg && agg.caught_sum) || 0),
          totalDefectsResolved: Number((agg && agg.resolved_sum) || 0),
          recent: recentRows.map(m => ({
            metricId: m.metric_id,
            feature: m.feature || "",
            waveNum: Number(m.wave_num || 1),
            executorProfile: m.executor_profile || "hydrogen",
            stepsTotal: Number(m.steps_total || 0),
            firstPassSteps: Number(m.first_pass_steps || 0),
            retryCount: Number(m.retry_count || 0),
            amendmentsCount: Number(m.amendments_count || 0),
            remediationPasses: Number(m.remediation_passes || 0),
            defectsCaught: Number(m.defects_caught || 0),
            defectsResolved: Number(m.defects_resolved || 0),
            sliceCacheHits: Number(m.slice_cache_hits || 0),
            durationMs: Number(m.duration_ms || 0),
            completedAt: m.completed_at || ""
          }))
        };
      }

      if (tables.has("file_risk_stats")) {
        const hsFilteredRows = db.prepare(`
          SELECT target_file, touch_count, retry_count, rollback_count, defect_count, last_defect_severity, last_event_at
          FROM file_risk_stats
          WHERE workspace_hash = ?
            AND LOWER(REPLACE(target_file, '\\', '/')) != 'checksums.json'
            AND LOWER(REPLACE(target_file, '\\', '/')) NOT LIKE '%/checksums.json'
            AND LOWER(REPLACE(target_file, '\\', '/')) NOT LIKE '%.min.%'
            AND LOWER(REPLACE(target_file, '\\', '/')) NOT LIKE '%-mini.%'
          ORDER BY defect_count DESC, rollback_count DESC, retry_count DESC, touch_count DESC
          LIMIT 5
        `).all(wsHash);
        out.hotspots = hsFilteredRows.map(h => ({
          targetFile: h.target_file || "",
          touchCount: Number(h.touch_count || 0),
          retryCount: Number(h.retry_count || 0),
          rollbackCount: Number(h.rollback_count || 0),
          defectCount: Number(h.defect_count || 0),
          lastDefectSeverity: h.last_defect_severity || null,
          lastEventAt: h.last_event_at || ""
        }));
      }

      if (tables.has("module_invariants")) {
        const invRow = db.prepare(`
          SELECT COUNT(*) AS cnt
          FROM module_invariants
          WHERE (workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?) AND active = 1
        `).get(wsHash, normLower);
        out.invariantsCount = Number((invRow && invRow.cnt) || 0);
      }

      if (tables.has("ui_baselines")) {
        const baseRow = db.prepare(`
          SELECT COUNT(*) AS cnt
          FROM ui_baselines
          WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
        `).get(wsHash, normLower);
        out.baselinesCount = Number((baseRow && baseRow.cnt) || 0);
      }

      return out;
    } finally {
      if (db) {
        try { db.close(); } catch (_) {}
      }
    }
  } catch (_) {
    return out;
  }
}

function readArchiveSummaryFromSqlite(wsPath, opts = {}) {
  try {
    if (!wsPath || typeof wsPath !== "string") return null;
    const plansDbPath = resolvePlansDbPath(opts);
    if (!plansDbPath || !fs.existsSync(plansDbPath)) return null;
    const DatabaseSync = getSessionSqliteDatabaseSync();
    if (!DatabaseSync) return null;

    const normLower = path.resolve(wsPath).toLowerCase().replace(/\\/g, "/");
    const wsHash = hashWorkspacePath(wsPath);
    let db = null;
    try {
      db = openPlansDbReadOnly(plansDbPath);
      if (!db) return null;
      const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plan_archives'").get();
      if (!tbl) return null;
      const rows = db.prepare(`
        SELECT collection_name, retention_mode, expires_at
        FROM plan_archives
        WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
      `).all(wsHash, normLower);
      if (!Array.isArray(rows) || rows.length === 0) return null;

      let pinnedCount = 0;
      let rollingCount = 0;
      let expiringSoonCount = 0;
      const collSet = new Set();
      const soonCutoffMs = Date.now() + (7 * 86400000);
      for (const r of rows) {
        if (r && r.retention_mode === "permanent") {
          pinnedCount++;
          if (r.collection_name && String(r.collection_name).trim()) {
            collSet.add(String(r.collection_name).trim());
          }
        } else {
          rollingCount++;
          if (r && r.expires_at) {
            const expMs = Date.parse(r.expires_at);
            if (Number.isFinite(expMs) && expMs <= soonCutoffMs) {
              expiringSoonCount++;
            }
          }
        }
      }
      return {
        totalCount: rows.length,
        pinnedCount,
        rollingCount,
        collections: Array.from(collSet).sort(),
        expiringSoonCount
      };
    } finally {
      if (db) {
        try { db.close(); } catch (_) {}
      }
    }
  } catch (_) {
    return null;
  }
}

function loadPlanningGuardWorkspaceState(wsPath, opts = {}) {
  const safeOpts = (opts && typeof opts === "object") ? opts : {};
  const laneId = resolveEffectiveLaneId(wsPath, safeOpts);
  const partitionKey = safeOpts.partitionKey || computeLanePartitionKey(wsPath, laneId);
  const scopedOpts = { ...safeOpts, laneId, partitionKey };
  const useHudReader = Boolean(scopedOpts.hudOnly === true || scopedOpts.preferHud === true);
  if (useHudReader) {
    const hudRes = readPlanningHudFromSqlite(wsPath, scopedOpts);
    if (hudRes && hudRes.state) {
      return hudRes.state;
    }
  }

  let jsonState = null;
  let jsonUpdatedMs = 0;
  let jsonMtimeMs = 0;
  try {
    const jsonCandidates = resolvePlanningGuardWorkspaceJsonCandidates(wsPath, partitionKey, scopedOpts);
    for (const pgFile of jsonCandidates) {
      if (!pgFile || !fs.existsSync(pgFile)) continue;
      const st = fs.statSync(pgFile);
      jsonMtimeMs = Number(st.mtimeMs) || 0;
      const parsed = JSON.parse(fs.readFileSync(pgFile, "utf8"));
      if (parsed && typeof parsed === "object") {
        jsonState = parsed;
        jsonUpdatedMs = parsed.updated_at ? (Date.parse(parsed.updated_at) || 0) : jsonMtimeMs;
        break;
      }
    }
  } catch (_) {
    jsonState = null;
  }

  // Initial HUD lookup already ran above when useHudReader is true; fall back directly to full SQLite state.
  const sqlRes = readPlanningStateFromSqlite(wsPath, scopedOpts);
  if (sqlRes && sqlRes.state) {
    if (!jsonState) return sqlRes.state;
    const sqlTs = sqlRes.updatedAtMs || 0;
    const jsonRefTs = Math.max(jsonUpdatedMs, jsonMtimeMs > sqlTs + 100 ? jsonMtimeMs : 0);
    if (sqlTs >= jsonRefTs) {
      return sqlRes.state;
    }
  }
  return jsonState;
}

function buildSprintReadyTag(sr) {
  if (!sr || typeof sr !== "object") return "";
  const feat = sanitizeAnirToken(sr.active_feature || "SPRINT", 6);
  return `[SPRINT_READY: FEATURE := ${feat} | STAGE := ${sr.stage || "STAGE_2_EXECUTION"} | STEP := ${sr.next_step}/${sr.total_steps} | MODEL := ${sr.recommended_dropdown || "Gemini 4 Hydrogen (XHigh)"} | PLAN := ${sr.plan_path || "NONE"} | TREE := ${sr.working_tree_hash || "untracked"} | NONCE := ${sr.plan_nonce || "none"} | READY_CMD := sprint]`;
}

function compileToAnirTuples(packet) {
  const mod = sanitizeAnirToken(packet.module_name || "GENERAL", 4);
  const parentId = packet.parent_conversation_id ? packet.parent_conversation_id.slice(0, 8) : "NONE";
  const vcsSys = (packet.vcs_status?.system || "NONE").toUpperCase();
  const modFiles = Number.isFinite(Number(packet.vcs_status?.modified_count))
    ? Number(packet.vcs_status.modified_count)
    : (packet.vcs_status?.files_under_test?.length || 0);
  const unvFiles = Number.isFinite(Number(packet.vcs_status?.unversioned_count))
    ? Number(packet.vcs_status.unversioned_count)
    : (packet.vcs_status?.unversioned_files?.length || 0);
  const hasConflicts = Boolean(
    packet.vcs_status?.has_conflicts ||
    Number(packet.vcs_status?.conflicted_count || 0) > 0 ||
    (packet.vcs_status?.conflicted_files?.length || 0) > 0
  );
  const hasVcsError = Boolean(packet.vcs_status?.vcs_error);
  const vcsState = hasConflicts
    ? "CONFLICTS_DETECTED"
    : (hasVcsError
      ? "VCS_ERROR"
      : (modFiles > 0 ? "DIRTY" : (unvFiles > 0 ? `DIRTY(UNVERSIONED:${unvFiles})` : "CLEAN")));

  const milestones = (packet.completed_milestones || []).map(m => {
    const str = String(m || "");
    const tagMatch = str.match(/^(\[UNVERIFIED_CLAIM:\s*RECEIPT_IS_[A-Z_]+\])\s*(.*)$/i);
    if (tagMatch) {
      return `${tagMatch[1]} ${sanitizeAnirToken(tagMatch[2], 4)}`;
    }
    return sanitizeAnirToken(str, 4);
  });
  const milestoneTuple = milestones.length > 0 ? milestones.join(" + ") : "NONE";

  const pending = (packet.pending_tasks || []).map((t, idx) => `${idx + 1}.${sanitizeAnirToken(t, 4)}`);
  const pendingTuple = pending.length > 0 ? pending.join(" -> ") : "QUEUE_EMPTY";

  const constraints = (packet.active_constraints && packet.active_constraints.length > 0)
    ? packet.active_constraints.map(c => c.startsWith("!") ? c : `!${sanitizeAnirToken(c, 3)}`).join(" + ")
    : "!EM_DASH + !GIT_COMMANDS + !PROPRIETARY_TOKENS";

  const recState = packet.execution_receipt_attestation
    ? `${packet.execution_receipt_attestation.status}|tree:${packet.execution_receipt_attestation.working_tree_hash || "none"}|sig:${packet.execution_receipt_attestation.receipt_sig || "v1"}`
    : "NO_RECEIPT";
  const lines = [
    `# --- ANIR SESSION STATE (v${SERVER_VERSION}) ---`,
    `[STATE: MODULE := ${mod} | STATUS := ${packet.status || "PENDING_RESUMPTION"} | PARENT := ${parentId}]`,
    `[VCS: SYSTEM := ${vcsSys} | FILES_UNDER_TEST := ${modFiles} | ${vcsState}]`,
    `[RECEIPT_STATE: ${recState}]`,
    `[MILESTONES: ${milestoneTuple}]`,
    `[CONSTRAINTS: ${constraints}]`,
    `[PENDING_QUEUE: ${pendingTuple}]`
  ];
  const routingSource = packet.model_routing || (packet.active_tier ? { active_tier: packet.active_tier, next_dropdown: resolveNextDropdownGuidance(packet.pending_tasks) } : null);
  if (routingSource) {
    const activeTier = String(routingSource.active_tier || "UNK").toUpperCase();
    const nextDropdown = String(routingSource.next_dropdown || resolveNextDropdownGuidance(packet.pending_tasks));
    lines.push(`[MODEL_ROUTING: ACTIVE := ${activeTier} | NEXT_DROPDOWN := ${nextDropdown}]`);
  }
  if (packet.sprint_ready) {
    lines.push(buildSprintReadyTag(packet.sprint_ready));
  }
  const waveQueueTuple = formatWaveQueueTag(packet.wave_program);
  if (waveQueueTuple) {
    lines.push(waveQueueTuple);
  }
  if (packet.unclosed_step_warning) {
    lines.push(`[UNCLOSED_STEP_WARNING: ${String(packet.unclosed_step_warning)}]`);
  }
  if (packet.eof_escape && Number(packet.eof_escape.count || 0) >= 2) {
    lines.push(`[EOF_ESCAPE: COUNT=${Number(packet.eof_escape.count)} | Prefer Hydrogen (High) or <=2 edit_file/turn on resume]`);
  }
  lines.push(`# ---`);
  return lines.join("\n");
}

function parseAnirTuples(anirText) {
  if (!anirText || typeof anirText !== "string") return null;
  const result = {
    module_name: "",
    status: "",
    parent_conversation_id: "",
    vcs_system: "",
    files_under_test: 0,
    vcs_state: "CLEAN",
    is_dirty: false,
    has_conflicts: false,
    completed_milestones: [],
    active_constraints: [],
    pending_tasks: [],
    model_routing: null,
    sprint_ready: null
  };

  const stateMatch = anirText.match(/\[STATE:\s*MODULE\s*:=\s*([^|]+)\|\s*STATUS\s*:=\s*([^|]+)\|\s*PARENT\s*:=\s*([^\]]+)\]/i);
  if (stateMatch) {
    result.module_name = stateMatch[1].trim();
    result.status = stateMatch[2].trim();
    result.parent_conversation_id = stateMatch[3].trim();
  }

  const vcsMatch = anirText.match(/\[VCS:\s*SYSTEM\s*:=\s*([^|]+)\|\s*FILES_UNDER_TEST\s*:=\s*(\d+)\s*\|\s*([^\]]+)\]/i);
  if (vcsMatch) {
    result.vcs_system = vcsMatch[1].trim();
    result.files_under_test = parseInt(vcsMatch[2].trim(), 10) || 0;
    const rawVcsState = vcsMatch[3].trim();
    result.vcs_state = rawVcsState;
    result.has_conflicts = rawVcsState.includes("CONFLICTS_DETECTED");
    result.is_dirty = rawVcsState.startsWith("DIRTY") || result.has_conflicts || result.files_under_test > 0;
  }

  const milestoneMatch = anirText.match(/\[MILESTONES:\s*([^\]]+)\]/i);
  if (milestoneMatch) {
    const raw = milestoneMatch[1].trim();
    if (raw !== "NONE") {
      result.completed_milestones = raw.split(/\s*\+\s*/).map(m => m.trim()).filter(Boolean);
    }
  }

  const constraintMatch = anirText.match(/\[CONSTRAINTS:\s*([^\]]+)\]/i);
  if (constraintMatch) {
    const raw = constraintMatch[1].trim();
    result.active_constraints = raw.split(/\s*\+\s*/).map(c => c.trim()).filter(Boolean);
  }

  const queueMatch = anirText.match(/\[PENDING_QUEUE:\s*([^\]]+)\]/i);
  if (queueMatch) {
    const raw = queueMatch[1].trim();
    if (raw !== "QUEUE_EMPTY") {
      result.pending_tasks = raw.split(/\s*->\s*/).map(t => t.replace(/^\d+\./, "").trim()).filter(Boolean);
    }
  }

  const routingMatch = anirText.match(/\[MODEL_ROUTING:\s*ACTIVE\s*:=\s*([^|]+)\|\s*NEXT_DROPDOWN\s*:=\s*([^\]]+)\]/i);
  if (routingMatch) {
    result.model_routing = {
      active_tier: routingMatch[1].trim(),
      next_dropdown: routingMatch[2].trim()
    };
  }

  const sprintMatch = anirText.match(/\[SPRINT_READY:\s*([^\]]+)\]/i);
  if (sprintMatch) {
    const fields = {};
    for (const part of sprintMatch[1].split(/\s*\|\s*/)) {
      const kv = part.match(/^([A-Z_]+)\s*:=\s*(.+)$/i);
      if (kv) fields[kv[1].toUpperCase()] = kv[2].trim();
    }
    const stepParts = (fields.STEP || "1/1").split("/");
    result.sprint_ready = {
      active_feature: fields.FEATURE || "",
      stage: fields.STAGE || "",
      next_step: parseInt(stepParts[0], 10) || 1,
      total_steps: parseInt(stepParts[1], 10) || 1,
      recommended_dropdown: fields.MODEL || "",
      plan_path: fields.PLAN === "NONE" ? "" : (fields.PLAN || ""),
      working_tree_hash: fields.TREE || "untracked",
      plan_nonce: fields.NONCE === "none" ? null : (fields.NONCE || null)
    };
  }

  return result;
}

// Read planning-guard open defects from plans.db (readOnly WAL mode) merged with defect_ledger.jsonl fallback
function readOpenPlanningDefects(wsPath, opts = {}) {
  const safeOpts = (opts && typeof opts === "object") ? opts : {};
  const explicitLedgerOpt = (safeOpts.ledgerPath && String(safeOpts.ledgerPath).trim())
    ? String(safeOpts.ledgerPath).trim()
    : "";
  const envLedgerOverride = (process.env.SESSION_GUARD_DEFECT_LEDGER && String(process.env.SESSION_GUARD_DEFECT_LEDGER).trim())
    ? String(process.env.SESSION_GUARD_DEFECT_LEDGER).trim()
    : "";
  const explicitDbOpt = (safeOpts.plansDbPath && String(safeOpts.plansDbPath).trim())
    ? String(safeOpts.plansDbPath).trim()
    : ((safeOpts.dbPath && String(safeOpts.dbPath).trim()) ? String(safeOpts.dbPath).trim() : "");
  const envDbOverride = (process.env.PLANNING_GUARD_PLANS_DB && String(process.env.PLANNING_GUARD_PLANS_DB).trim())
    ? String(process.env.PLANNING_GUARD_PLANS_DB).trim()
    : "";
  const hasIsolatedDbOverride = Boolean(explicitDbOpt || envDbOverride);
  // Explicit opts.plansDbPath/opts.dbPath takes precedence over ambient process.env.SESSION_GUARD_DEFECT_LEDGER;
  // isolated plans.db overrides never fall back to workstation defect_ledger.jsonl unless opts.ledgerPath is supplied.
  const ledgerOverride = explicitLedgerOpt || (!explicitDbOpt ? envLedgerOverride : "");
  const ledgerPath = ledgerOverride
    ? path.resolve(ledgerOverride)
    : (!hasIsolatedDbOverride && USER_HOME
      ? path.join(USER_HOME, ".gemini", "antigravity", "planning-guard", "defect_ledger.jsonl")
      : "");

  const byId = new Map();
  const sqliteAuthoritativeIds = new Set();
  const sgWsHash = wsPath ? hashWorkspacePath(wsPath) : null;
  const pgWsHash = wsPath
    ? crypto.createHash("sha256").update(path.resolve(String(wsPath)).toLowerCase()).digest("hex").slice(0, 12)
    : null;
  const normWsRoot = wsPath ? path.resolve(String(wsPath)).toLowerCase().replace(/\\/g, "/") : null;
  const laneId = wsPath ? resolveEffectiveLaneId(wsPath, safeOpts) : "default";
  const partitionKey = wsPath ? (safeOpts.partitionKey || computeLanePartitionKey(wsPath, laneId)) : null;

  const shouldQuerySqlite = Boolean(explicitDbOpt || !ledgerOverride);
  if (shouldQuerySqlite) {
    const plansDbPath = resolvePlansDbPath(safeOpts);
    if (plansDbPath && fs.existsSync(plansDbPath)) {
      const DatabaseSync = getSessionSqliteDatabaseSync();
      if (DatabaseSync) {
        let db = null;
        try {
          db = openPlansDbReadOnly(plansDbPath);
          const tbl = db ? db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'defects'").get() : null;
          if (tbl) {
            const sqlRows = (laneId !== "default" && partitionKey)
              ? db.prepare(`
                  SELECT d.defect_id AS id, d.severity, d.status, d.wave_num, d.step_num AS step,
                         d.target_file AS file, d.summary, d.source, d.workspace_hash,
                         p.workspace_root, d.created_at
                  FROM defects d
                  LEFT JOIN programs p ON p.program_id = d.program_id
                  WHERE d.workspace_hash = ?
                  ORDER BY d.severity ASC, d.defect_id ASC
                `).all(partitionKey)
              : db.prepare(`
                  SELECT d.defect_id AS id, d.severity, d.status, d.wave_num, d.step_num AS step,
                         d.target_file AS file, d.summary, d.source, d.workspace_hash,
                         p.workspace_root, d.created_at
                  FROM defects d
                  LEFT JOIN programs p ON p.program_id = d.program_id
                  WHERE (? IS NULL OR d.workspace_hash = ? OR (LOWER(REPLACE(p.workspace_root, '\\', '/')) = ? AND (d.workspace_hash IS NULL OR d.workspace_hash NOT LIKE '%--%')))
                  ORDER BY d.severity ASC, d.defect_id ASC
                `).all(normWsRoot, sgWsHash, normWsRoot);
            for (const row of sqlRows) {
              if (!row || !row.id) continue;
              byId.set(row.id, {
                id: row.id,
                severity: row.severity || "P1",
                status: String(row.status || "OPEN").toUpperCase(),
                wave_num: row.wave_num,
                step: row.step,
                file: row.file,
                summary: row.summary || "",
                source: row.source || "planning-guard",
                workspace_hash: row.workspace_hash,
                workspace_root: row.workspace_root,
                created_at: row.created_at
              });
              sqliteAuthoritativeIds.add(row.id);
            }
          }
        } catch (_) {
          // Graceful fallback to JSONL below
        } finally {
          if (db) {
            try { db.close(); } catch (_) {}
          }
        }
      }
    }
  }

  let raw = "";
  if (ledgerPath && fs.existsSync(ledgerPath)) {
    try {
      const MAX_TAIL_BYTES = 256 * 1024;
      const st = fs.statSync(ledgerPath);
      if (st.size <= MAX_TAIL_BYTES) {
        raw = fs.readFileSync(ledgerPath, "utf8");
      } else {
        const fd = fs.openSync(ledgerPath, "r");
        try {
          const buf = Buffer.alloc(MAX_TAIL_BYTES);
          const bytesRead = fs.readSync(fd, buf, 0, MAX_TAIL_BYTES, st.size - MAX_TAIL_BYTES);
          raw = buf.toString("utf8", 0, bytesRead);
          const firstNl = raw.indexOf("\n");
          if (firstNl >= 0) raw = raw.slice(firstNl + 1);
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch (_) {
      raw = "";
    }
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (!rec || !rec.id) continue;
      if (rec.status === "RESOLVED") {
        const prev = byId.get(rec.id) || { id: rec.id };
        byId.set(rec.id, { ...prev, status: "RESOLVED" });
      } else if (!sqliteAuthoritativeIds.has(rec.id)) {
        byId.set(rec.id, { ...rec, status: rec.status || "OPEN" });
      }
    } catch (_) {}
  }

  const open = [];
  for (const rec of byId.values()) {
    if (rec.status !== "OPEN") continue;
    if (wsPath) {
      const hasWsTag = Boolean(rec.workspace_hash || rec.workspace_root);
      if (hasWsTag) {
        const recRootNorm = rec.workspace_root
          ? path.resolve(String(rec.workspace_root)).toLowerCase().replace(/\\/g, "/")
          : null;
        const hashMatches = (rec.workspace_hash === pgWsHash) || (rec.workspace_hash === sgWsHash);
        const rootMatches = Boolean(recRootNorm && normWsRoot && recRootNorm === normWsRoot);
        if (!hashMatches && !rootMatches) continue;
      }
    }
    open.push(rec);
    if (open.length >= 20) break;
  }
  return open;
}

// Tool 2: session_export_state
function handleExportState(args, callback) {
  const start = Date.now();
  const safeArgs = (args && typeof args === "object") ? args : {};
  const missingFields = [];
  if (!safeArgs.conversation_id || typeof safeArgs.conversation_id !== "string" || !safeArgs.conversation_id.trim()) {
    missingFields.push("conversation_id");
  }
  if (!safeArgs.workspace_path || typeof safeArgs.workspace_path !== "string" || !safeArgs.workspace_path.trim()) {
    missingFields.push("workspace_path");
  }
  if (!safeArgs.module_name || typeof safeArgs.module_name !== "string" || !safeArgs.module_name.trim()) {
    missingFields.push("module_name");
  }
  if (!Array.isArray(safeArgs.completed_milestones)) {
    missingFields.push("completed_milestones");
  }
  if (!Array.isArray(safeArgs.pending_tasks)) {
    missingFields.push("pending_tasks");
  }
  if (missingFields.length > 0) {
    return callback({
      isError: true,
      content: [{
        type: "text",
        text: `session_export_state validation error: missing or invalid required field(s): ${missingFields.join(", ")}.`
      }]
    });
  }
  const wsPath = safeArgs.workspace_path;
  const format = (safeArgs.format || "anir").toLowerCase();

  detectVcs(wsPath, (vcsResult) => {
    const wsHash = hashWorkspacePath(wsPath);
    let receiptAttestation = null;
    try {
      const receiptsPath = path.join(USER_HOME, ".gemini", "antigravity", "spine", "execution_receipts.json");
      if (wsPath && USER_HOME && fs.existsSync(receiptsPath)) {
        const rStore = JSON.parse(fs.readFileSync(receiptsPath, "utf8")) || {};
        const normKey = path.resolve(wsPath).toLowerCase().replace(/\\/g, "/");
        let rec = rStore[normKey];
        if (!rec && !/__mock/i.test(wsPath)) {
          let curr = path.resolve(wsPath);
          while (curr && path.dirname(curr) !== curr) {
            if (fs.existsSync(path.join(curr, ".svn")) || fs.existsSync(path.join(curr, ".git"))) {
              const k = curr.toLowerCase().replace(/\\/g, "/");
              if (rStore[k]) { rec = rStore[k]; break; }
            }
            curr = path.dirname(curr);
          }
        }
        if (rec) {
          receiptAttestation = { status: rec.status, working_tree_hash: rec.working_tree_hash, receipt_sig: rec.receipt_sig || null, falsification_flags: rec.falsification_flags || [] };
        }
      }
    } catch (_) {}
    const rawMilestones = Array.isArray(args.completed_milestones) ? args.completed_milestones : [];
    const auditedMilestones = rawMilestones.map(m => {
      if (receiptAttestation && (receiptAttestation.status === "VERIFIED_FAIL" || receiptAttestation.status === "PARTIAL") && /\b(?:all\s+(?:[a-z0-9_&-]+\s+){0,3}(?:tests?|gates?|suites?)\s+pass(?:ed)?|\d+\s*\/\s*\d+(?:\s+[a-z0-9_&-]+){0,4}\s+(?:gates?|tests?|checks?|assertions?)\s+pass(?:ed)?|verified_pass)\b/i.test(String(m))) {
        return `[UNVERIFIED_CLAIM: RECEIPT_IS_${receiptAttestation.status}] ${m}`;
      }
      return m;
    });
    const resolvedLaneId = resolveEffectiveLaneId(wsPath, {
      lane: safeArgs.lane,
      channel_name: safeArgs.channel_name,
      conversationId: safeArgs.conversation_id
    });
    const basePendingTasks = Array.isArray(args.pending_tasks) ? [...args.pending_tasks] : [];
    const openDefects = readOpenPlanningDefects(wsPath, { laneId: resolvedLaneId });
    const prependedDefects = [];
    if (openDefects.length > 0) {
      const existingLower = basePendingTasks.map(t => String(t || "").toLowerCase());
      for (const d of openDefects) {
        const summary = String(d.summary || "").trim();
        if (!summary) continue;
        const idLower = String(d.id || "").toLowerCase();
        const sumLower = summary.toLowerCase();
        const alreadyPresent = existingLower.some(t => (idLower && t.includes(idLower)) || t.includes(sumLower));
        if (alreadyPresent) continue;
        const entryText = `[DEFECT:${d.id}|${String(d.severity || "P1").toUpperCase()}] ${summary}`;
        prependedDefects.push(entryText);
        existingLower.push(entryText.toLowerCase());
      }
    }
    const pendingTasksList = [...prependedDefects, ...basePendingTasks];
    const activeTier = resolveExportModelTier(args.conversation_id, wsPath);

    // Inspect active Stage 2 planning-guard blueprint to embed compact [SPRINT_READY] fast-path (BS-07)
    const pgState = loadPlanningGuardWorkspaceState(wsPath, {
      laneId: resolvedLaneId,
      conversationId: safeArgs.conversation_id
    });
    let sprintReady = null;
    if (pgState && (pgState.stage === "AWAITING_APPROVAL" || pgState.stage === "STAGE_2_EXECUTION") &&
        pgState.plan && Array.isArray(pgState.plan.steps) && pgState.plan.steps.length > 0) {
      const doneCount = Array.isArray(pgState.completed_steps)
        ? pgState.completed_steps.filter(s => s && s.status !== "FAILED").length
        : 0;
      const totalSteps = pgState.plan.steps.length;
      if (doneCount < totalSteps) {
        const nextStep = Math.min(totalSteps, doneCount + 1);
        const phaseModel = resolveUnifiedNextDropdown(pendingTasksList, { pgState });
        const liveTree = computeSanitisedWorkingTreeHash(wsPath);
        const effectiveTree = (liveTree && liveTree !== "untracked")
          ? liveTree
          : (pgState.working_tree_hash || (receiptAttestation && receiptAttestation.working_tree_hash) || "untracked");
        sprintReady = {
          active_feature: redactBeforeTruncate(String(pgState.active_feature || args.module_name || ""), 120),
          stage: pgState.stage,
          next_step: nextStep,
          total_steps: totalSteps,
          recommended_dropdown: phaseModel,
          plan_path: pgState.plan.plan_path || "",
          working_tree_hash: effectiveTree,
          plan_nonce: pgState.plan_nonce || (pgState.plan && pgState.plan.plan_nonce) || null
        };
      }
    }

    const nextDropdown = resolveUnifiedNextDropdown(pendingTasksList, { pgState });
    if (sprintReady) {
      sprintReady.recommended_dropdown = nextDropdown;
    }
    let waveProgramSummary = null;
    if (pgState && pgState.wave_program && Array.isArray(pgState.wave_program.waves) && pgState.wave_program.waves.length > 0) {
      waveProgramSummary = {
        active_wave: Number(pgState.wave_program.active_wave) || 1,
        waves: pgState.wave_program.waves.slice(0, 8).map(w => ({
          wave_num: Number(w && w.wave_num) || 1,
          status: String((w && w.status) || "PENDING"),
          label: redactBeforeTruncate(String((w && w.label) || `Wave ${(w && w.wave_num) || 1}`), 40),
          ...(Number(w && w.remediation_pass_count) > 0 ? { remediation_pass_count: Number(w.remediation_pass_count) } : {})
        }))
      };
    }
    const unclosedStepWarning = detectUnclosedStepWarning(pgState);
    let exportEofCount = 0;
    try {
      const snapEntry = args.conversation_id ? latestHealthSnapshotByConv.get(args.conversation_id) : null;
      if (snapEntry && snapEntry.snapshot && Number(snapEntry.snapshot.eofErrorCount || 0) > 0) {
        exportEofCount = Number(snapEntry.snapshot.eofErrorCount);
      } else {
        const tInfo = findTranscriptPath(args.conversation_id);
        if (tInfo && tInfo.path && fs.existsSync(tInfo.path)) {
          const cachedT = transcriptCache.get(tInfo.path);
          if (cachedT && Number(cachedT.eofErrorCount || 0) > 0) {
            exportEofCount = Number(cachedT.eofErrorCount);
          } else {
            const st = fs.statSync(tInfo.path);
            const tailMax = 128 * 1024;
            const startPos = Math.max(0, st.size - tailMax);
            const readLen = st.size - startPos;
            if (readLen > 0) {
              const fd = fs.openSync(tInfo.path, "r");
              try {
                const buf = Buffer.alloc(readLen);
                const bytesRead = fs.readSync(fd, buf, 0, readLen, startPos);
                let tailStr = buf.toString("utf8", 0, bytesRead);
                if (startPos > 0) {
                  const nl = tailStr.indexOf("\n");
                  if (nl >= 0) tailStr = tailStr.slice(nl + 1);
                }
                for (const line of tailStr.split(/\r?\n/)) {
                  if (!line.trim()) continue;
                  scanLineTokens(line, (_t, _tr, _c, _tb, _pc, _si, _pt, _lb, _tu, _ms, eofSig) => {
                    if (eofSig) exportEofCount++;
                  });
                }
              } finally {
                fs.closeSync(fd);
              }
            }
          }
        }
      }
    } catch (_) {}
    const safeMilestones = (auditedMilestones || []).map(m => redactBeforeTruncate(String(m), 220));
    const safePending = (pendingTasksList || []).map(t => redactBeforeTruncate(String(t), 220));
    const safeConstraints = (args.active_constraints || ["!EM_DASH", "!GIT_COMMANDS", "!PROPRIETARY_TOKENS"]).map(c => redactBeforeTruncate(String(c), 160));
    const packet = {
      version: SERVER_VERSION,
      timestamp: new Date().toISOString(),
      parent_conversation_id: args.conversation_id,
      deep_link: `conversation://${args.conversation_id}`,
      workspace_path: args.workspace_path,
      workspace_hash: wsHash,
      lane_id: resolvedLaneId,
      module_name: redactBeforeTruncate(String(args.module_name || ""), 120),
      ledger_path: args.ledger_path || "",
      index_path: args.index_path || "",
      completed_milestones: safeMilestones,
      execution_receipt_attestation: receiptAttestation,
      active_constraints: safeConstraints,
      pending_tasks: safePending,
      model_routing: {
        active_tier: activeTier,
        next_dropdown: nextDropdown
      },
      sprint_ready: sprintReady,
      ...(waveProgramSummary ? { wave_program: waveProgramSummary } : {}),
      ...(unclosedStepWarning ? { unclosed_step_warning: unclosedStepWarning } : {}),
      ...(exportEofCount >= 2 ? { eof_escape: { count: exportEofCount } } : {}),
      vcs_status: vcsResult,
      status: "PENDING_RESUMPTION"
    };

    packet.anir_state = compileToAnirTuples(packet);

    // Enforce < 6 KB (6144 byte) deterministic hand-off ceiling
    const MAX_HANDOFF_BYTES = 6144;
    let serialized = JSON.stringify(packet, null, 2);
    if (Buffer.byteLength(serialized, "utf8") > MAX_HANDOFF_BYTES) {
      if (packet.vcs_status) {
        const modCount = Number.isFinite(Number(packet.vcs_status.modified_count))
          ? Number(packet.vcs_status.modified_count)
          : (packet.vcs_status.files_under_test || []).length;
        const unvCount = Number.isFinite(Number(packet.vcs_status.unversioned_count))
          ? Number(packet.vcs_status.unversioned_count)
          : (packet.vcs_status.unversioned_files || []).length;
        const confCount = Number.isFinite(Number(packet.vcs_status.conflicted_count))
          ? Number(packet.vcs_status.conflicted_count)
          : (packet.vcs_status.conflicted_files || []).length;
        const isDirty = packet.vcs_status.is_dirty !== undefined
          ? Boolean(packet.vcs_status.is_dirty)
          : Boolean(modCount > 0 || unvCount > 0 || confCount > 0 || packet.vcs_status.has_conflicts);
        packet.vcs_status = {
          system: packet.vcs_status.system || "none",
          has_conflicts: Boolean(packet.vcs_status.has_conflicts),
          modified_count: modCount,
          unversioned_count: unvCount,
          conflicted_count: confCount,
          is_dirty: isDirty,
          ...(packet.vcs_status.vcs_error ? { vcs_error: packet.vcs_status.vcs_error } : {}),
          conflicted_files: (packet.vcs_status.conflicted_files || []).slice(0, 5),
          files_under_test: (packet.vcs_status.files_under_test || []).slice(0, 8),
          unversioned_files: []
        };
      }
      packet.completed_milestones = (packet.completed_milestones || []).slice(-6).map(m => redactBeforeTruncate(String(m), 140));
      packet.pending_tasks = (packet.pending_tasks || []).slice(0, 8).map(t => redactBeforeTruncate(String(t), 160));
      packet.active_constraints = (packet.active_constraints || []).slice(0, 10).map(c => redactBeforeTruncate(String(c), 120));
      if (packet.wave_program && Array.isArray(packet.wave_program.waves)) {
        packet.wave_program.waves = packet.wave_program.waves.slice(0, 6).map(w => ({
          ...w,
          label: redactBeforeTruncate(String(w.label || ""), 18)
        }));
      }
      if (packet.unclosed_step_warning) {
        packet.unclosed_step_warning = redactBeforeTruncate(String(packet.unclosed_step_warning), 120);
      }
      packet.anir_state = compileToAnirTuples(packet);
      serialized = JSON.stringify(packet, null, 2);
    }
    if (Buffer.byteLength(serialized, "utf8") > MAX_HANDOFF_BYTES) {
      serialized = JSON.stringify(packet);
    }
    if (Buffer.byteLength(serialized, "utf8") > MAX_HANDOFF_BYTES) {
      packet.completed_milestones = (packet.completed_milestones || []).slice(-3).map(m => redactBeforeTruncate(String(m), 80));
      packet.pending_tasks = (packet.pending_tasks || []).slice(0, 4).map(t => redactBeforeTruncate(String(t), 96));
      if (packet.wave_program && Array.isArray(packet.wave_program.waves)) {
        packet.wave_program.waves = packet.wave_program.waves.slice(0, 4).map(w => ({
          wave_num: w.wave_num,
          status: w.status,
          label: String(w.label || "").slice(0, 10)
        }));
      }
      if (packet.unclosed_step_warning) {
        packet.unclosed_step_warning = String(packet.unclosed_step_warning).slice(0, 88);
      }
      if (packet.vcs_status) {
        if (!Number.isFinite(Number(packet.vcs_status.modified_count))) {
          packet.vcs_status.modified_count = (packet.vcs_status.files_under_test || []).length;
        }
        if (!Number.isFinite(Number(packet.vcs_status.unversioned_count))) {
          packet.vcs_status.unversioned_count = (packet.vcs_status.unversioned_files || []).length;
        }
        if (!Number.isFinite(Number(packet.vcs_status.conflicted_count))) {
          packet.vcs_status.conflicted_count = (packet.vcs_status.conflicted_files || []).length;
        }
        if (packet.vcs_status.is_dirty === undefined) {
          packet.vcs_status.is_dirty = Boolean(
            packet.vcs_status.modified_count > 0 ||
            packet.vcs_status.unversioned_count > 0 ||
            packet.vcs_status.conflicted_count > 0 ||
            packet.vcs_status.has_conflicts
          );
        }
        packet.vcs_status.files_under_test = [];
      }
      packet.anir_state = compileToAnirTuples(packet);
      serialized = JSON.stringify(packet);
    }

    const channelsDir = getChannelsDir();
    const workspacesDir = getWorkspacesDir();
    const latestStateFile = getLatestStateFile();
    const laneChannelFile = wsHash
      ? path.join(channelsDir, `${wsHash}--${resolvedLaneId}.json`)
      : null;
    const explicitChannelFile = safeArgs.channel_name
      ? path.join(channelsDir, `${path.basename(String(safeArgs.channel_name))}.json`)
      : null;
    const wsFile = wsHash ? path.join(workspacesDir, `${wsHash}.json`) : null;
    const existingPending = wsPath ? listPendingWorkspaceHandoffs(wsPath) : [];
    const otherLanePending = existingPending.some(h => h.lane_id !== resolvedLaneId);
    const shouldMirrorPrimary = resolvedLaneId === "default" || !otherLanePending;
    const targetFile = explicitChannelFile || laneChannelFile || wsFile || latestStateFile;
    const mirrorTargets = Array.from(new Set([
      laneChannelFile,
      explicitChannelFile,
      shouldMirrorPrimary ? wsFile : null,
      shouldMirrorPrimary ? latestStateFile : null
    ].filter(Boolean)));

    try {
      for (const dst of mirrorTargets) {
        atomicWriteFileSync(dst, serialized);
      }
      cockpitRevisionCache.clear();

      const workspaceLanes = wsPath ? readPlanningGuardWorkspaceLanes(wsPath) : [];
      const laneRegistered = workspaceLanes.some(l => l.lane_id === resolvedLaneId);
      const activeLanesCount = workspaceLanes.length > 0
        ? (laneRegistered ? workspaceLanes.length : workspaceLanes.length + 1)
        : 1;
      const laneTag = `[LANE: ${resolvedLaneId} | ACTIVE_LANES: ${activeLanesCount}/${MAX_ACTIVE_LANES_PER_WORKSPACE}]`;

      appendLineageRecord({
        event: "EXPORT",
        timestamp: packet.timestamp,
        conversation_id: args.conversation_id,
        workspace_path: args.workspace_path,
        workspace_hash: wsHash,
        lane_id: resolvedLaneId,
        module_name: args.module_name,
        milestones_count: (args.completed_milestones || []).length,
        pending_count: (args.pending_tasks || []).length,
        has_conflicts: vcsResult.has_conflicts
      });

      // Step 2: Invalidate 5s discoveryCache (BS-09) & passive WAL telemetry observer
      discoveryCache = { result: null, expiresAt: 0 };
      compactRetiredConversationAsync(args.conversation_id);

      const elapsed = Date.now() - start;

      const conflictWarning = vcsResult.has_conflicts
        ? `\n\u26A0\uFE0F CAUTION: Unresolved merge conflicts detected in ${vcsResult.conflicted_files.length} file(s)!\n  Conflicted: ${vcsResult.conflicted_files.join(", ")}`
        : "";
      const sprintLine = packet.sprint_ready ? `\n${buildSprintReadyTag(packet.sprint_ready)}` : "";
      const unclosedLine = unclosedStepWarning ? `\n[UNCLOSED_STEP_WARNING: ${unclosedStepWarning}]` : "";

      let actionCard;
      if (format === "json") {
        actionCard = [
          `================================================================================`,
          `                 SESSION HAND-OFF PACKET EXPORTED SUCCESSFULLY (v${SERVER_VERSION})         `,
          `================================================================================`,
          `Packet Stored: ${targetFile}`,
          `Workspace Partition: ${wsHash ? `workspaces/${wsHash}.json` : "global"} | ${laneTag}`,
          `Payload Size: ${Buffer.byteLength(serialized)} bytes (${elapsed}ms execution)`,
          `Parent Conversation: ${args.conversation_id}`,
          `Module: ${args.module_name}`,
          `Pending Tasks Queued: ${packet.pending_tasks.length}`,
          `Recommended Next Dropdown: ${nextDropdown} (Exported from: ${activeTier})`,
          `VCS Under Test: ${vcsResult.system} (${vcsResult.files_under_test.length} modified, ${vcsResult.unversioned_files.length} unversioned, ${vcsResult.conflicted_files.length} conflicted)${conflictWarning}${sprintLine}${unclosedLine}`,
          `State: PENDING_RESUMPTION`,
          ``,
          `--- NEXT STEPS FOR DEVELOPER ---`,
          `1. Open a fresh Antigravity conversation tab.`,
          `2. Select '${nextDropdown}' in Model Selection.`,
          `3. Command: /resume (or activate session-guard).`,
          `4. Turn 1 will rehydrate instantly with zero token waste!`,
          `================================================================================`
        ].join("\n");
      } else {
        actionCard = [
          `SESSION HAND-OFF PACKET EXPORTED (v${SERVER_VERSION} ANIR)`,
          `Stored: ${targetFile} (${Buffer.byteLength(serialized)}B | ${elapsed}ms | ${wsHash ? `workspaces/${wsHash}.json` : "global"})`,
          `${laneTag}`,
          `Next Dropdown: ${nextDropdown} | State: PENDING_RESUMPTION${conflictWarning}`,
          `${packet.anir_state}`,
          `Next: New tab -> Select '${nextDropdown}' -> /resume`
        ].join("\n");
      }

      callback({ content: [{ type: "text", text: actionCard }] });
    } catch (err) {
      callback({ content: [{ type: "text", text: `Failed to write state packet: ${err.message}` }], isError: true });
    }
  });
}

// Tool 3: session_resume_state (3-way lockstep + BS-11 cross-workspace guard)
function readHandoffCandidate(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const pkt = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!pkt || typeof pkt !== "object") return null;
    const tsMs = Date.parse(pkt.timestamp || 0) || fs.statSync(filePath).mtimeMs || 0;
    return {
      path: filePath,
      packet: pkt,
      tsMs,
      consumed: pkt.status === "CONSUMED"
    };
  } catch (_) {
    return null;
  }
}

function handleResumeState(args, callback) {
  const start = Date.now();
  const safeArgs = (args && typeof args === "object") ? args : {};
  const explicitLane = (safeArgs.lane && String(safeArgs.lane).trim()) ? String(safeArgs.lane).trim() : "";
  const explicitChannel = (safeArgs.channel_name && String(safeArgs.channel_name).trim()) ? String(safeArgs.channel_name).trim() : "";

  if (!explicitLane && !explicitChannel && safeArgs.workspace_path) {
    const pendingHandoffs = listPendingWorkspaceHandoffs(safeArgs.workspace_path);
    if (pendingHandoffs.length >= 2) {
      const disambigLines = [
        `[RESUME_DISAMBIGUATION_REQUIRED: COUNT=${pendingHandoffs.length} | WORKSPACE=${safeArgs.workspace_path}]`,
        `Multiple unconsumed session hand-off packets are PENDING_RESUMPTION. Re-run /resume specifying lane: "<lane_id>" (or channel_name):`,
        ...pendingHandoffs.map(h =>
          `  - lane_id: ${h.lane_id} | module_name: ${h.module_name || "GENERAL"} | parent_conversation_id: ${h.parent_conversation_id || "NONE"} | timestamp: ${h.timestamp || "unknown"}`
        )
      ].join("\n");
      callback({ content: [{ type: "text", text: disambigLines }] });
      return;
    }
  }

  const targetFile = resolveResumeCandidateFile(safeArgs);

  if (!fs.existsSync(targetFile)) {
    callback({
      content: [{ type: "text", text: `No unconsumed session hand-off packet found at: ${targetFile}` }],
      isError: true
    });
    return;
  }

  try {
    const raw = fs.readFileSync(targetFile, "utf8");
    const packet = JSON.parse(raw);

    const isAlreadyConsumed = packet.status === "CONSUMED";
    const resumedSessionId = safeArgs.resuming_conversation_id || "active-successor-session";
    const evalWsPath = safeArgs.workspace_path || packet.workspace_path;
    const pktWsHash = packet.workspace_hash || hashWorkspacePath(packet.workspace_path || evalWsPath);
    const pktLaneId = explicitLane
      ? normalizeLaneId(stripWorkspaceHashLanePrefix(explicitLane, pktWsHash))
      : derivePacketLaneId(targetFile, packet, pktWsHash);

    if (!isAlreadyConsumed) {
      packet.status = "CONSUMED";
      packet.consumed_at = new Date().toISOString();
      packet.resumed_in_conversation = resumedSessionId;
      const updated = JSON.stringify(packet, null, 2);
      atomicWriteFileSync(targetFile, updated);

      // 3-way lockstep CONSUMED sync across latest.json, workspaces/<hash>.json, and matching channels/*.json strictly for matching (parent_conversation_id, lane_id)
      const channelsDir = getChannelsDir();
      const workspacesDir = getWorkspacesDir();
      const syncCandidates = [getLatestStateFile()];
      if (pktWsHash) syncCandidates.push(path.join(workspacesDir, `${pktWsHash}.json`));
      if (fs.existsSync(channelsDir)) {
        try {
          for (const f of fs.readdirSync(channelsDir)) {
            if (f.endsWith(".json")) syncCandidates.push(path.join(channelsDir, f));
          }
        } catch (_) {}
      }
      for (const peerFile of syncCandidates) {
        if (!peerFile || peerFile === targetFile || !fs.existsSync(peerFile)) continue;
        try {
          const peerPkt = JSON.parse(fs.readFileSync(peerFile, "utf8"));
          const peerLaneId = derivePacketLaneId(peerFile, peerPkt, pktWsHash);
          if (
            peerPkt &&
            peerPkt.parent_conversation_id === packet.parent_conversation_id &&
            peerLaneId === pktLaneId &&
            peerPkt.status !== "CONSUMED"
          ) {
            atomicWriteFileSync(peerFile, updated);
          }
        } catch (_) {}
      }
      cockpitRevisionCache.clear();

      appendLineageRecord({
        event: "RESUME",
        timestamp: packet.consumed_at,
        parent_conversation_id: packet.parent_conversation_id,
        resuming_conversation_id: resumedSessionId,
        workspace_path: packet.workspace_path,
        workspace_hash: pktWsHash,
        lane_id: pktLaneId,
        module_name: packet.module_name
      });
    }

    if (evalWsPath && resumedSessionId && resumedSessionId !== "active-successor-session") {
      bindConversationLaneInPlansDb(resumedSessionId, evalWsPath, pktLaneId);
    }

    const elapsed = Date.now() - start;
    const format = (safeArgs.format || "anir").toLowerCase();
    const pendingTasks = Array.isArray(packet.pending_tasks) ? packet.pending_tasks : (Array.isArray(packet.pending_roadmap) ? packet.pending_roadmap : []);
    const completedMilestones = Array.isArray(packet.completed_milestones) ? packet.completed_milestones : [];
    const pgState = evalWsPath
      ? loadPlanningGuardWorkspaceState(evalWsPath, {
          preferHud: Boolean(packet && packet.sprint_ready),
          laneId: pktLaneId,
          conversationId: resumedSessionId
        })
      : null;
    const nextDropdown = resolveUnifiedNextDropdown(pendingTasks, { pgState, packet });
    const roadmapLines = pendingTasks.map((t, idx) => `  ${idx + 1}. [ ] ${t}`).join("\n");
    const milestoneLines = completedMilestones.map((m, idx) => `  \u2022 ${m}`).join("\n");
    const rawAnirBlock = packet.anir_state || compileToAnirTuples(packet);
    const strippedAnirLines = rawAnirBlock
      .split(/\r?\n/)
      .filter(line => !/^\[(WAVE_QUEUE|UNCLOSED_STEP_WARNING|SPRINT_READY|MODEL_ROUTING):/.test(line.trim()));
    const routingActiveTier = String(
      (args.active_tier && String(args.active_tier).toUpperCase() !== "UNK" ? args.active_tier : null) ||
      (packet.model_routing && packet.model_routing.active_tier) ||
      packet.active_tier ||
      args.active_tier ||
      "UNK"
    ).toUpperCase();
    const liveRoutingLine = `[MODEL_ROUTING: ACTIVE := ${routingActiveTier} | NEXT_DROPDOWN := ${nextDropdown}]`;
    const anirLinesWithRouting = [];
    let insertedRouting = false;
    for (const ln of strippedAnirLines) {
      if (!insertedRouting && ln.trim() === "# ---") {
        anirLinesWithRouting.push(liveRoutingLine);
        insertedRouting = true;
      }
      anirLinesWithRouting.push(ln);
    }
    if (!insertedRouting) {
      anirLinesWithRouting.push(liveRoutingLine);
    }
    const anirBlock = anirLinesWithRouting.join("\n");

    const conflictNotice = packet.vcs_status && packet.vcs_status.has_conflicts
      ? `\n\u26A0\uFE0F WARNING: Predecessor session reported merge conflicts! Run 'svn status' or 'git status' before writing code.`
      : "";

    // BS-07 + v2.4.3 embedded [PG_GATE] verification against current planning-guard state & working tree
    const pgGateTag = buildPgGateTag(pgState, nextDropdown);
    let sprintNotice = `\n${pgGateTag}`;
    const liveWorkflowPhase = (pgState && pgState.workflow_phase) ? String(pgState.workflow_phase).toUpperCase() : "";
    const isSprintClosedByLivePhase = liveWorkflowPhase === "AWAITING_XPLAN" || liveWorkflowPhase === "XPLAN_PASSED";
    const rawSprint = packet.sprint_ready || (pgState && pgState.stage === "STAGE_2_EXECUTION" && pgState.plan ? {
      active_feature: pgState.active_feature || packet.module_name || "",
      stage: pgState.stage,
      next_step: Math.min((pgState.plan.steps || []).length, ((pgState.completed_steps || []).filter(s => s && s.status !== "FAILED").length) + 1),
      total_steps: (pgState.plan.steps || []).length,
      recommended_dropdown: nextDropdown,
      plan_path: pgState.plan.plan_path || "",
      working_tree_hash: pgState.working_tree_hash || "untracked",
      plan_nonce: pgState.plan_nonce || null
    } : null);
    const activeSprint = isSprintClosedByLivePhase
      ? null
      : (rawSprint ? { ...rawSprint, recommended_dropdown: nextDropdown } : null);

    if (activeSprint) {
      const tag = buildSprintReadyTag(activeSprint);
      const driftReasons = [];
      if (evalWsPath && activeSprint.working_tree_hash && activeSprint.working_tree_hash !== "untracked") {
        const liveTree = computeSanitisedWorkingTreeHash(evalWsPath);
        if (liveTree !== "untracked" && liveTree !== activeSprint.working_tree_hash) {
          driftReasons.push(`TREE_DRIFT (${activeSprint.working_tree_hash} != ${liveTree})`);
        }
      }
      if (activeSprint.plan_nonce && pgState && pgState.plan_nonce && pgState.plan_nonce !== activeSprint.plan_nonce) {
        driftReasons.push(`PLAN_NONCE_DRIFT (${activeSprint.plan_nonce} != ${pgState.plan_nonce})`);
      }
      if (pgState && pgState.stage === "STAGE_1_DISCUSSION") {
        driftReasons.push(`PLANNING_STAGE_RESET (STAGE_1_DISCUSSION)`);
      }
      const driftTag = driftReasons.length > 0
        ? `\n\u26A0\uFE0F [BS07_DRIFT_WARNING: ${driftReasons.join(" | ")} - verify workspace state before resuming execution!]`
        : "";
      sprintNotice += `\n${tag}${driftTag}`;
    }
    const liveWaveTag = formatWaveQueueTag(pgState) || formatWaveQueueTag(packet.wave_program);
    if (liveWaveTag) {
      sprintNotice += `\n${liveWaveTag}`;
    }
    const liveUnclosed = pgState
      ? detectUnclosedStepWarning(pgState)
      : (typeof packet.unclosed_step_warning === "string" ? packet.unclosed_step_warning : "");
    if (liveUnclosed) {
      sprintNotice += `\n[UNCLOSED_STEP_WARNING: ${liveUnclosed}]`;
    }
    const archiveSummary = evalWsPath ? readArchiveSummaryFromSqlite(evalWsPath) : null;
    if (archiveSummary && archiveSummary.totalCount > 0) {
      const collPart = archiveSummary.collections.length > 0
        ? ` (${archiveSummary.collections.slice(0, 4).join(",")})`
        : "";
      const expPart = archiveSummary.expiringSoonCount > 0
        ? ` | EXPIRING_SOON=${archiveSummary.expiringSoonCount}`
        : "";
      sprintNotice += `\n[ARCHIVE_HINT: TOTAL=${archiveSummary.totalCount} | PINNED=${archiveSummary.pinnedCount}${collPart} | ROLLING=${archiveSummary.rollingCount}${expPart}]`;
    }

    let resumeCard;
    if (format === "json") {
      resumeCard = [
        `================================================================================`,
        `                    TURN 1 CONTEXT REHYDRATION COMPLETE (v${SERVER_VERSION})                `,
        `================================================================================`,
        `Predecessor Chat: [${packet.parent_conversation_id}](${packet.deep_link})`,
        `Module Domain: ${packet.module_name}`,
        `Workspace: ${packet.workspace_path}`,
        `Recommended Model Dropdown: ${nextDropdown}`,
        `Rehydration Latency: ${elapsed}ms`,
        `Packet Status: ${isAlreadyConsumed ? `CONSUMED (Already hydrated at ${packet.consumed_at})` : "CONSUMED (State locked)"}${conflictNotice}${sprintNotice}`,
        ``,
        `--- RECENTLY COMPLETED MILESTONES ---`,
        milestoneLines || "  (None recorded)",
        ``,
        `--- IMMEDIATE SPRINT ROADMAP (READY FOR WORK) ---`,
        roadmapLines || "  (No pending tasks queued)",
        `================================================================================`
      ].join("\n");
    } else {
      resumeCard = [
        `TURN 1 CONTEXT REHYDRATION: ANIR HIGH-DENSITY (v${SERVER_VERSION})`,
        `Parent: [${packet.parent_conversation_id}](${packet.deep_link}) | Workspace: ${packet.workspace_path}`,
        `Status: ${isAlreadyConsumed ? `CONSUMED (Already hydrated at ${packet.consumed_at})` : "CONSUMED (State locked)"} | Model: ${nextDropdown} | Latency: ${elapsed}ms${conflictNotice}${sprintNotice}`,
        `${anirBlock}`,
        `IMMEDIATE SPRINT ROADMAP:`,
        roadmapLines || "  (No pending tasks queued)"
      ].join("\n");
    }

    const modelCompat = evaluateResumeModelCompatibility(args.active_tier || "UNK", nextDropdown);
    const haltBanner = modelCompat && !modelCompat.compatible
      ? `[BLOCKED] **TURN0_WRONG_MODEL_HALT**: Active model tier (${modelCompat.actual}) is incompatible with required ${modelCompat.expected}.\n` +
        `[ACTION_REQUIRED]: Switch the IDE Model Selection dropdown to ${modelCompat.expected} and re-run /resume (do NOT read repository files or continue execution on this model).`
      : "";
    const finalResumeText = haltBanner ? `${haltBanner}\n${resumeCard}` : resumeCard;

    callback({ content: [{ type: "text", text: finalResumeText }] });
  } catch (err) {
    callback({ content: [{ type: "text", text: `Resumption failed: ${err.message}` }], isError: true });
  }
}

// Tool 4: session_inspect_lineage
function handleInspectLineage(args, callback) {
  try {
    const start = Date.now();
    const parsedMax = parseInt(args && args.max_entries, 10);
    const maxEntries = Number.isFinite(parsedMax) ? Math.max(1, parsedMax) : 10;

    let ledgerRecords = [];
    const ledgerFile = getLineageLedgerFile();
    if (fs.existsSync(ledgerFile)) {
      try {
        const rawLedger = fs.readFileSync(ledgerFile, "utf8");
        ledgerRecords = rawLedger.trim().split(/\r?\n/)
          .filter(Boolean)
          .map(l => {
            try { return JSON.parse(l); } catch (e) { return null; }
          })
          .filter(Boolean);
      } catch (e) {}
    }

    let output = "";
    if (ledgerRecords.length > 0) {
      output = `=== CONVERSATION LINEAGE DAG LEDGER (${Date.now() - start}ms) ===\n`;
      output += `Total Recorded Lifecycle Transitions: ${ledgerRecords.length}\n\n`;

      const recent = ledgerRecords.slice(-maxEntries);
      recent.forEach((rec, idx) => {
        const prefix = idx === recent.length - 1 ? "\u25B6 [ACTIVE / RECENT] " : "  \u251C\u2500\u2500 ";
        const convId = String(rec.conversation_id || "unknown").slice(0, 8);
        const parentId = String(rec.parent_conversation_id || "unknown").slice(0, 8);
        const resumeId = String(rec.resuming_conversation_id || "unknown").slice(0, 8);
        if (rec.event === "EXPORT") {
          output += `${prefix}EXPORT [${rec.timestamp}] Session: ${convId}... (Module: ${rec.module_name || "GENERAL"}, Tasks: ${rec.pending_count ?? 0})\n`;
        } else if (rec.event === "RESUME") {
          output += `${prefix}RESUME [${rec.timestamp}] ${parentId}... \u2500\u2500> ${resumeId}... (Module: ${rec.module_name || "GENERAL"})\n`;
        }
      });
    } else {
      const nodes = [];
      if (fs.existsSync(BRAIN_DIR)) {
        const dirs = fs.readdirSync(BRAIN_DIR, { withFileTypes: true })
          .filter(d => d.isDirectory() && d.name.length > 20);

        for (const d of dirs) {
          const transcriptPath = path.join(BRAIN_DIR, d.name, ".system_generated", "logs", "transcript.jsonl");
          if (fs.existsSync(transcriptPath)) {
            const stat = fs.statSync(transcriptPath);
            nodes.push({ id: d.name, mtime: stat.mtimeMs, size: stat.size });
          }
        }
      }

      nodes.sort((a, b) => b.mtime - a.mtime);
      const recent = nodes.slice(0, maxEntries);

      output = `=== CONVERSATION LINEAGE DAG (${Date.now() - start}ms) ===\nTotal Historical Sessions Found: ${nodes.length}\n\n`;
      recent.forEach((n, idx) => {
        const prefix = idx === 0 ? "\u25B6 [ACTIVE / RECENT] " : "  \u251C\u2500\u2500 ";
        output += `${prefix}Session: ${n.id} (${(n.size / 1024).toFixed(1)} KB transcript)\n`;
      });
    }

    callback({ content: [{ type: "text", text: output }] });
  } catch (err) {
    callback({ content: [{ type: "text", text: `Lineage scan failed: ${err.message}` }], isError: true });
  }
}

// JSON-RPC stdio message loop
function send(msg) {
  const str = JSON.stringify(msg);
  logDebug(`SEND: ${str}`);
  process.stdout.write(str + "\n");
}

// Synchronous Parent-Death language_server.log Exit-Tail Preserver (v2.4.2 / BS-04 / BS-05 / BS-13)
function readTailUtf8Sync(filePath, maxBytes) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    if (!size || size <= 0) return "";
    const readLen = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(readLen);
    const n = fs.readSync(fd, buf, 0, readLen, size - readLen);
    return buf.subarray(0, n).toString("utf8");
  } catch (_) {
    return "";
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function extractLatestFatalContext(logText) {
  if (!logText || typeof logText !== "string") return null;
  const lines = logText.split(/\r?\n/);
  let hitIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (/^(?:ERROR:\s*logging before google\.Init:\s*)?F\d{4}\s+/i.test(line) || /^(?:panic|fatal error):\s*/i.test(line)) {
      hitIdx = i;
      break;
    }
  }
  if (hitIdx === -1) return null;
  const fatalLine = lines[hitIdx].trim().slice(0, 500);
  const blockLines = lines.slice(hitIdx, Math.min(lines.length, hitIdx + 6)).map(l => l.trimEnd());
  return {
    fatalLine,
    fatalBlock: blockLines.join("\n").slice(0, 2048),
    isNearStartOfTail: hitIdx <= 8
  };
}

function captureLsExitTailSync(options = {}) {
  const parentPid = Number.isInteger(options.parentPid) ? options.parentPid : PARENT_PID_AT_BOOT;
  if (!Number.isInteger(parentPid) || parentPid <= 0) {
    return { captured: false, reason: "INVALID_PARENT_PID" };
  }
  const isAliveFn = typeof options.isPidAliveFn === "function" ? options.isPidAliveFn : defaultIsPidAlive;
  if (isAliveFn(parentPid)) {
    return { captured: false, reason: "PARENT_ALIVE" };
  }

  const homeDir = options.homeDir || USER_HOME;
  const appDataDir = options.appDataDir || process.env.APPDATA || (homeDir ? path.join(homeDir, "AppData", "Roaming") : "");
  const mainLogPath = options.mainLogPath || (appDataDir ? path.join(appDataDir, "Antigravity", "logs", "main.log") : "");
  const lsLogPath = options.lsLogPath || (appDataDir ? path.join(appDataDir, "Antigravity", "logs", "language_server.log") : "");
  const outPath = options.outPath || (homeDir ? path.join(homeDir, ".gemini", "antigravity", "session-guard", "last_ls_exit_tail.log") : "");
  const maxTailBytes = Number.isFinite(options.maxTailBytes) ? options.maxTailBytes : 65536;

  const mainTail = readTailUtf8Sync(mainLogPath, 1024);
  if (mainTail) {
    const tailLines = mainTail.trim().split(/\r?\n/).filter(Boolean).slice(-5);
    const lastShutdownIdx = tailLines.reduce((acc, l, idx) => (l.includes("Shutting down language server") ? idx : acc), -1);
    const lastRestartOrCrashIdx = tailLines.reduce((acc, l, idx) => ((l.includes("Starting app") || l.includes("Language server crashed")) ? idx : acc), -1);
    if (lastShutdownIdx !== -1 && lastShutdownIdx > lastRestartOrCrashIdx) {
      return { captured: false, reason: "INTENTIONAL_SHUTDOWN" };
    }
  }

  const lsTail = readTailUtf8Sync(lsLogPath, maxTailBytes);
  if (!lsTail || !lsTail.trim()) {
    return { captured: false, reason: "EMPTY_LS_LOG" };
  }

  // Scan up to 512 KB lookback for glog F-fatal / Go panic header even when goroutine stack exceeds maxTailBytes
  const lookbackBytes = Math.max(maxTailBytes, 524288);
  const fatalScanBuf = lookbackBytes > maxTailBytes ? readTailUtf8Sync(lsLogPath, lookbackBytes) : lsTail;
  const fatalInTail = extractLatestFatalContext(lsTail);
  const fatalInLookback = fatalInTail || extractLatestFatalContext(fatalScanBuf);
  const fatalTag = fatalInLookback ? ` | FATAL: ${fatalInLookback.fatalLine}` : "";
  const extraFatalPrefix = (!fatalInTail && fatalInLookback && fatalInLookback.fatalBlock)
    ? `[F_FATAL_HEADER]\n${fatalInLookback.fatalBlock}\n[...GOROUTINE_TAIL_CONTINUES...]\n`
    : "";

  try {
    const tailBytes = Buffer.byteLength(lsTail, "utf8");
    const header = `[CAPTURED_AT: ${new Date().toISOString()} | PARENT_PID: ${parentPid} | BYTES: ${tailBytes}${fatalTag}]\n`;
    atomicWriteFileSync(outPath, header + extraFatalPrefix + lsTail);
    return {
      captured: true,
      outPath,
      bytes: tailBytes,
      fatalHeader: fatalInLookback ? fatalInLookback.fatalLine : null
    };
  } catch (err) {
    return { captured: false, reason: err.message };
  }
}

// -----------------------------------------------------------------------------
// SEP-1865 Zero-Token Session Cockpit (Resources + App-Only Tools)
// -----------------------------------------------------------------------------
const COCKPIT_RESOURCE_URI = "ui://session-guard/cockpit.html";
const COCKPIT_MIME_TYPE = "text/html;profile=mcp-app";
const RESOURCES = [
  {
    uri: COCKPIT_RESOURCE_URI,
    name: "Session Cockpit",
    description: "Self-contained SEP-1865 Session Cockpit UI (Dual Cap, TopLevelTokenGroup, Prompt Cache & Quick Actions).",
    mimeType: COCKPIT_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false
      }
    }
  }
];

let cockpitHtmlCache = { filePath: "", mtimeMs: 0, size: 0, html: "" };
let recentConversationsCache = { expiresAt: 0, limit: 0, items: [] };
const cockpitTelemetryCache = new Map();
const cockpitRevisionCache = new Map();
const COCKPIT_TELEMETRY_TTL_MS = 30000;
const RECENT_CONVS_TTL_MS = 2000;

function readCockpitHtml() {
  const targetPath = (process.env.SESSION_GUARD_APP_HTML && String(process.env.SESSION_GUARD_APP_HTML).trim())
    ? path.resolve(String(process.env.SESSION_GUARD_APP_HTML).trim())
    : path.join(__dirname, "cockpit.html");
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Session Cockpit UI resource not found at ${targetPath}`);
  }
  const st = fs.statSync(targetPath);
  if (
    cockpitHtmlCache.html &&
    cockpitHtmlCache.filePath === targetPath &&
    cockpitHtmlCache.mtimeMs === st.mtimeMs &&
    cockpitHtmlCache.size === st.size
  ) {
    return cockpitHtmlCache.html;
  }
  const html = fs.readFileSync(targetPath, "utf8");
  cockpitHtmlCache = { filePath: targetPath, mtimeMs: st.mtimeMs, size: st.size, html };
  return html;
}

function listRecentConversations(limit = 8) {
  const maxItems = Math.max(1, Math.min(32, Number(limit) || 8));
  const now = Date.now();
  if (recentConversationsCache.expiresAt > now && recentConversationsCache.limit >= maxItems) {
    return recentConversationsCache.items.slice(0, maxItems);
  }
  const items = [];
  try {
    if (fs.existsSync(BRAIN_DIR)) {
      const dirs = fs.readdirSync(BRAIN_DIR, { withFileTypes: true });
      for (const d of dirs) {
        if (!d.isDirectory() || d.name.startsWith(".")) continue;
        const tp = path.join(BRAIN_DIR, d.name, ".system_generated", "logs", "transcript.jsonl");
        if (!fs.existsSync(tp)) continue;
        try {
          const st = fs.statSync(tp);
          items.push({
            id: d.name,
            shortId: d.name.slice(0, 8),
            mtimeMs: st.mtimeMs,
            mtimeIso: new Date(st.mtimeMs).toISOString(),
            sizeKb: Math.max(1, Math.round(st.size / 1024)),
            active: false
          });
        } catch (_) {}
      }
    }
  } catch (_) {}
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (items.length > 0) items[0].active = true;
  const trimmed = items.slice(0, Math.max(maxItems, 8)).map(it => ({
    id: it.id,
    shortId: it.shortId,
    mtimeIso: it.mtimeIso,
    sizeKb: it.sizeKb,
    active: it.active
  }));
  recentConversationsCache = { expiresAt: now + RECENT_CONVS_TTL_MS, limit: Math.max(maxItems, 8), items: trimmed };
  return trimmed.slice(0, maxItems);
}

function getCachedContextTelemetry(preferredModelTier, workspacePath) {
  const tierKey = String(preferredModelTier || "UNK");
  const wsKey = String(workspacePath || process.cwd());
  const cacheKey = `${tierKey}|${wsKey}`;
  const now = Date.now();
  const cached = cockpitTelemetryCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  let baseline = { available: false, reason: "telemetry_unavailable", activeWalSkipped: 0, scannedClosedCount: 0, groups: [] };
  let diet = { totalEstimatedFixedTokens: 0, skillsCount: 0, mcpServersCount: 0, mcpToolsCount: 0, lazyVsEagerSavedTokens: 0, recommendations: [] };
  try {
    const ct = require(path.join(__dirname, "context_telemetry.js"));
    if (ct && typeof ct.decodeClosedDbContextBaseline === "function") {
      baseline = ct.decodeClosedDbContextBaseline({ preferredModelTier: tierKey }) || baseline;
    }
    if (ct && typeof ct.auditConfigTokenDiet === "function") {
      diet = ct.auditConfigTokenDiet({ homeDir: USER_HOME, workspacePath: wsKey }) || diet;
    }
  } catch (err) {
    baseline = { available: false, reason: err && err.message ? err.message : "load_failed", activeWalSkipped: 0, scannedClosedCount: 0, groups: [] };
  }
  const value = { baseline, diet, fetchedAtMs: now };
  cockpitTelemetryCache.set(cacheKey, { expiresAt: now + COCKPIT_TELEMETRY_TTL_MS, value });
  if (cockpitTelemetryCache.size > 16) {
    const oldest = cockpitTelemetryCache.keys().next().value;
    cockpitTelemetryCache.delete(oldest);
  }
  return value;
}

function resolveCockpitQuickFiles(workspacePath) {
  const files = [];
  const seen = new Set();
  const addIfExists = (label, filePath) => {
    if (!filePath || typeof filePath !== "string") return;
    const trimmed = filePath.trim();
    if (!trimmed || /^sqlite:\/\//i.test(trimmed)) return;
    const abs = path.resolve(trimmed);
    if (seen.has(abs) || !fs.existsSync(abs)) return;
    seen.add(abs);
    try {
      files.push({ label, uri: pathToFileURL(abs).href });
    } catch (_) {}
  };
  try {
    const ws = workspacePath || process.cwd();
    const pg = loadPlanningGuardWorkspaceState(ws);
    if (pg && pg.plan && pg.plan.plan_path) {
      const rawPlanPath = String(pg.plan.plan_path).trim();
      if (/^sqlite:\/\//i.test(rawPlanPath)) {
        const beforeCount = files.length;
        if (pg.plan.plan_view_path) {
          addIfExists("Active Plan View", pg.plan.plan_view_path);
        }
        if (files.length === beforeCount) {
          const plansDbPath = resolvePlansDbPath();
          if (plansDbPath) addIfExists("Active Plan (plans.db)", plansDbPath);
        }
      } else {
        addIfExists("Active Plan", rawPlanPath);
      }
    }
    addIfExists("Workspace Rules (AGENTS.md)", path.join(ws, "AGENTS.md"));
  } catch (_) {}
  if (USER_HOME) {
    addIfExists("Global Rules (GEMINI.md)", path.join(USER_HOME, ".gemini", "GEMINI.md"));
  }
  return files;
}

function buildCockpitSnapshot(args = {}) {
  const reqArgs = args && typeof args === "object" ? args : {};
  const wsPath = reqArgs.workspace_path || process.cwd();
  const lastRevision = typeof reqArgs.last_revision === "string" ? reqArgs.last_revision.trim() : "";

  const resolvedInfo = findTranscriptPath(reqArgs.conversation_id || "");
  if (resolvedInfo && resolvedInfo.invalid) {
    throw new Error(`Invalid conversation_id: ${reqArgs.conversation_id}`);
  }
  const targetConvId = (resolvedInfo && resolvedInfo.conversationId) || String(reqArgs.conversation_id || "");
  const transcriptPath = (resolvedInfo && resolvedInfo.path) || "";
  let statSig = "missing";
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      const st = fs.statSync(transcriptPath);
      statSig = `${st.mtimeMs}:${st.size}`;
    } catch (_) {}
  }
  const plansDbStatSig = getPlansDbStatSignature(reqArgs);
  const activeStatusFile = resolvePlanningGuardActiveStatusFile(reqArgs);
  let activeStatusSig = "no_status";
  if (activeStatusFile && fs.existsSync(activeStatusFile)) {
    try {
      const ast = fs.statSync(activeStatusFile);
      activeStatusSig = `${ast.mtimeMs}:${ast.size}`;
    } catch (err) { void err; }
  }
  const wsHashForSig = hashWorkspacePath(wsPath);
  let handoffSig = "no_handoffs";
  if (wsHashForSig) {
    const parts = [];
    const primaryHandoff = path.join(getWorkspacesDir(), `${wsHashForSig}.json`);
    if (fs.existsSync(primaryHandoff)) {
      try {
        const pst = fs.statSync(primaryHandoff);
        parts.push(`p:${pst.mtimeMs}:${pst.size}`);
      } catch (err) { void err; }
    }
    const cDir = getChannelsDir();
    if (fs.existsSync(cDir)) {
      try {
        const lanePref = `${wsHashForSig}--`.toLowerCase();
        for (const f of fs.readdirSync(cDir).sort()) {
          if (f.endsWith(".json") && f.toLowerCase().startsWith(lanePref)) {
            const fst = fs.statSync(path.join(cDir, f));
            parts.push(`${f}:${fst.mtimeMs}:${fst.size}`);
          }
        }
      } catch (err) { void err; }
    }
    if (parts.length > 0) handoffSig = parts.join(",");
  }
  const combinedStatSig = `${statSig}|${plansDbStatSig}|${activeStatusSig}|${handoffSig}`;

  const revCacheKey = `${targetConvId || "auto"}|${wsPath}`;
  if (lastRevision) {
    const fastHit = cockpitRevisionCache.get(revCacheKey);
    if (fastHit && fastHit.revision === lastRevision && fastHit.statSig === combinedStatSig && (Date.now() - fastHit.cachedAtMs) < COCKPIT_TELEMETRY_TTL_MS) {
      return {
        revision: fastHit.revision,
        unchanged: true,
        conversation: { id: fastHit.conversationId }
      };
    }
  }

  let healthText = "";
  handleGetHealth(
    {
      conversation_id: targetConvId || undefined,
      workspace_path: wsPath,
      format: "anir"
    },
    (res) => {
      healthText = (res && res.content && res.content[0] && res.content[0].text) || "";
    }
  );

  const memEntry = latestHealthSnapshotByConv.get(targetConvId) ||
    Array.from(latestHealthSnapshotByConv.values()).pop() || null;
  const hSnap = (memEntry && memEntry.snapshot) || {};
  const econ = hSnap.economic || {};
  const activeConvId = hSnap.conversationId || targetConvId || "unknown";
  const modelTierCode = econ.modelTier || "UNK";
  const modelDisplayName = econ.modelLabel || modelTierCode;

  const { baseline, diet, fetchedAtMs } = getCachedContextTelemetry(modelTierCode, wsPath);
  const recentConversations = listRecentConversations(8);
  const quickFiles = resolveCockpitQuickFiles(wsPath);
  const plansAndArchives = readCockpitPlansAndArchivesFromSqlite(wsPath, {
    ...reqArgs,
    conversationId: activeConvId
  });
  const workspaceLanes = readPlanningGuardWorkspaceLanes(wsPath, reqArgs);

  const livePromptTokens = Number(hSnap.livePromptTokens || econ.livePromptTokens || 0);
  const econCeil = Number((hSnap.dualCap && hSnap.dualCap.economicCeilingTokens) || econ.ceilTokens || 180000);
  const econWarn = Number((hSnap.dualCap && hSnap.dualCap.economicWarnTokens) || econ.warnTokens || 140000);
  const hostCompLimit = Number(
    (baseline && baseline.available && baseline.checkpointerLimitTokens) ||
    (hSnap.dualCap && hSnap.dualCap.hostCheckpointerLimitTokens) ||
    0
  );
  const econPct = econCeil > 0 ? Math.min(100, Math.round((livePromptTokens / econCeil) * 100)) : 0;
  const compPct = hostCompLimit > 0 ? Math.min(100, Math.round((livePromptTokens / hostCompLimit) * 100)) : 0;
  const fixedOverheadTokens = Number((baseline && baseline.available && baseline.fixedOverheadTokens) || 0);
  const dynamicDeltaTokens = Math.max(0, livePromptTokens - fixedOverheadTokens);

  const memObj = (memEntry && memEntry.memory) || getHostProcessMemory();
  const totalRssMb = Math.round((Number(memObj.totalBytes || 0)) / (1024 * 1024));
  const agRssMb = Math.round((Number(memObj.ideBytes || 0)) / (1024 * 1024));
  const lsRssMb = Math.round((Number(memObj.lspBytes || 0)) / (1024 * 1024));
  const ramState = memObj.isTier2 ? "CRIT" : (memObj.isTier1 ? "WARN" : "RAM");
  const activeWalCount = Number((baseline && baseline.activeWalSkipped) || 0);
  const closedDbCount = Number((baseline && baseline.scannedClosedCount) || 0);
  const walStatus = activeWalCount > 0 ? "ACTIVE_WAL_SKIPPED" : (closedDbCount > 0 ? "SAFE" : "NO_DB");

  const sgSt = (memEntry && memEntry.sgSt) || (hSnap.status === "HEALTHY" ? "OK" : "WARN");
  const sgAct = (memEntry && memEntry.sgAct) || "OK";
  const sg2Line = (memEntry && memEntry.sg2Line) || econ.sg2 || healthText.split("\n")[0] || "[SG2|UNKNOWN]";

  const lanesDigest = workspaceLanes
    .map(l => `${l.lane_id}:${l.stage}:${l.workflow_phase}:${l.status}:${l.stale ? 1 : 0}:${l.pending_resumption ? 1 : 0}:${l.leased_files_count}:${l.updated_at || ""}`)
    .join(",");

  const revSeed = [
    activeConvId,
    combinedStatSig,
    plansDbStatSig,
    lanesDigest,
    (memEntry && memEntry.functionalDigest) || sg2Line,
    fixedOverheadTokens,
    hostCompLimit,
    Number((diet && diet.totalEstimatedFixedTokens) || 0),
    recentConversations.map(c => `${c.id}:${c.sizeKb}`).join(","),
    fetchedAtMs
  ].join("|");
  const revision = crypto.createHash("sha256").update(revSeed).digest("hex").slice(0, 16);

  cockpitRevisionCache.set(revCacheKey, {
    revision,
    statSig: combinedStatSig,
    conversationId: activeConvId,
    cachedAtMs: Date.now()
  });
  if (cockpitRevisionCache.size > 32) {
    const oldest = cockpitRevisionCache.keys().next().value;
    cockpitRevisionCache.delete(oldest);
  }

  if (lastRevision && lastRevision === revision) {
    return {
      revision,
      unchanged: true,
      conversation: { id: activeConvId }
    };
  }

  const tokenGroups = Array.isArray(baseline && baseline.groups)
    ? baseline.groups.map(g => ({
      name: String(g.name || "Other"),
      enumId: Number(g.enumId || 10),
      isFixedOverhead: Boolean(g.isFixedOverhead),
      tokens: Number(g.tokens || 0),
      children: Array.isArray(g.children)
        ? g.children.slice(0, 15).map(ch => ({ name: String(ch.name || "item"), tokens: Number(ch.tokens || 0) }))
        : []
    }))
    : [];

  const anonymisedDiagnostic = {
    schema: "session-guard-diag-v1",
    serverVersion: SERVER_VERSION,
    modelTier: String(modelTierCode),
    status: String(sgSt),
    action: String(sgAct),
    turns: Number(hSnap.userTurns || 0),
    turnLimit: Number(econ.turnCeil || 0),
    etrTurns: Number(econ.etr || 0),
    livePromptTokens,
    economicCeilingTokens: econCeil,
    hostCompactionLimitTokens: hostCompLimit,
    fixedOverheadTokens,
    baselineTierMatched: Boolean(baseline && baseline.baselineTierMatched),
    cacheHitRatePct: Number(hSnap.cacheHitRatePct ?? 100),
    cacheAttribution: String(hSnap.cacheAttribution || "healthy"),
    lowCacheStreak: Number(hSnap.lowCacheStreak || 0),
    brokenCacheAlarm: Boolean(hSnap.brokenCacheAlarm),
    hostRamState: ramState,
    hostRssMb: totalRssMb,
    walStatus,
    tokenDietSkillsCount: Number((diet && diet.skillsCount) || 0),
    tokenDietMcpCount: Number((diet && diet.mcpServersCount) || 0),
    tokenDietLazySavingsTokens: Number((diet && diet.lazyVsEagerSavedTokens) || 0),
    plansDbAvailable: Boolean(plansAndArchives && plansAndArchives.available),
    openDefectsCount: Array.isArray(plansAndArchives && plansAndArchives.openDefects) ? plansAndArchives.openDefects.length : 0,
    pinnedArchivesCount: Number((plansAndArchives && plansAndArchives.archives && plansAndArchives.archives.pinnedCount) || 0),
    rollingArchivesCount: Number((plansAndArchives && plansAndArchives.archives && plansAndArchives.archives.rollingCount) || 0),
    totalJobsMetrics: Number((plansAndArchives && plansAndArchives.jobMetrics && plansAndArchives.jobMetrics.totalJobs) || 0)
  };

  return {
    revision,
    unchanged: false,
    generatedAt: new Date().toISOString(),
    serverVersion: SERVER_VERSION,
    conversation: {
      id: activeConvId,
      shortId: String(activeConvId).slice(0, 8),
      modelTierCode,
      modelDisplayName,
      status: sgSt,
      action: sgAct,
      sg2Line,
      turns: Number(hSnap.userTurns || 0),
      turnLimit: Number(econ.turnCeil || 0),
      etrTurns: Number(econ.etr || 0),
      medianBurnTokensPerTurn: Number(hSnap.medianBurnTokensPerTurn || 0),
      medianTokensPerStep: Number(hSnap.medianTokensPerStep || 0),
      livePromptTokens,
      activeKb: Number(econ.activeKb || 0),
      ceilKb: Number(econ.ceilKb || 0),
      estCostUsd: Number(hSnap.estCostUsd || 0)
    },
    dualCap: {
      livePromptTokens,
      economicCeilingTokens: econCeil,
      economicWarnTokens: econWarn,
      economicPct: econPct,
      hostCompactionLimitTokens: hostCompLimit,
      hostCompactionPct: compPct,
      baselineAvailable: Boolean(baseline && baseline.available),
      baselineTierMatched: Boolean(baseline && baseline.baselineTierMatched),
      baselineTierSlug: String((baseline && baseline.baselineTierSlug) || ""),
      fixedOverheadTokens,
      dynamicDeltaTokens
    },
    cache: {
      hitRatePct: Number(hSnap.cacheHitRatePct ?? 100),
      attribution: String(hSnap.cacheAttribution || "healthy"),
      kvCollapse: Boolean(hSnap.kvCollapse),
      kvTtlPause: Boolean(hSnap.kvTtlPause),
      lowCacheStreak: Number(hSnap.lowCacheStreak || 0),
      brokenCacheAlarm: Boolean(hSnap.brokenCacheAlarm),
      cacheReadTokens: Number(hSnap.totalCacheReadTokens || 0),
      cacheCreateTokens: Number(hSnap.totalInputTokens || 0)
    },
    host: {
      rssMb: totalRssMb,
      agRssMb,
      lsRssMb,
      ramState,
      walStatus,
      activeWalDbCount: activeWalCount,
      closedDbCount
    },
    tokenGroups,
    tokenDiet: {
      available: Boolean(diet),
      totalEstimatedFixedTokens: Number((diet && diet.totalEstimatedFixedTokens) || 0),
      skillsCount: Number((diet && diet.skillsCount) || 0),
      mcpServersCount: Number((diet && diet.mcpServersCount) || 0),
      lazySavingsTokens: Number((diet && diet.lazyVsEagerSavedTokens) || 0),
      recommendations: Array.isArray(diet && diet.recommendations) ? diet.recommendations.slice(0, 8) : []
    },
    quickFiles,
    recentConversations,
    plansAndArchives,
    workspace_lanes: workspaceLanes,
    anonymisedDiagnostic
  };
}

function resolveCockpitTranscriptOrError(args = {}) {
  const reqArgs = args && typeof args === "object" ? args : {};
  const resolvedInfo = findTranscriptPath(reqArgs.conversation_id || "");
  if (resolvedInfo && resolvedInfo.invalid) {
    return `Error: Invalid conversation_id '${reqArgs.conversation_id}'`;
  }
  const transcriptPath = (resolvedInfo && resolvedInfo.path) || "";
  if (!resolvedInfo || !transcriptPath || !fs.existsSync(transcriptPath)) {
    return `Error: Unable to locate transcript.jsonl for conversation '${reqArgs.conversation_id || "active"}'`;
  }
  return null;
}

function handleOpenCockpit(args, callback) {
  try {
    const transcriptErr = resolveCockpitTranscriptOrError(args || {});
    if (transcriptErr) {
      return callback({
        content: [{ type: "text", text: transcriptErr }],
        isError: true
      });
    }
    const snap = buildCockpitSnapshot(args || {});
    const summary = snap.conversation && snap.conversation.sg2Line
      ? `Session Cockpit opened (${snap.conversation.shortId}): ${snap.conversation.sg2Line}`
      : `Session Cockpit opened (revision ${snap.revision})`;
    callback({
      content: [{ type: "text", text: summary }],
      structuredContent: snap
    });
  } catch (err) {
    callback({
      content: [{ type: "text", text: `Session Cockpit open failed: ${err.message}` }],
      isError: true
    });
  }
}

function handleRefreshCockpit(args, callback) {
  try {
    const transcriptErr = resolveCockpitTranscriptOrError(args || {});
    if (transcriptErr) {
      return callback({
        content: [{ type: "text", text: transcriptErr }],
        isError: true
      });
    }
    const snap = buildCockpitSnapshot(args || {});
    const summary = snap.unchanged
      ? `Session Cockpit unchanged (${snap.revision})`
      : `Session Cockpit refreshed (${snap.conversation.shortId}): ${snap.conversation.sg2Line}`;
    callback({
      content: [{ type: "text", text: summary }],
      structuredContent: snap
    });
  } catch (err) {
    callback({
      content: [{ type: "text", text: `Session Cockpit refresh failed: ${err.message}` }],
      isError: true
    });
  }
}

let rl = null;
if (require.main === module) {
  cleanupStaleTmpFilesSync(HEALTH_STATUS_DIR);
  cleanupStaleTmpFilesSync(getConfigDir());
  let activeModule = {
    SERVER_VERSION,
    TOOLS,
    RESOURCES,
    readCockpitHtml,
    handleGetHealth,
    handleExportState,
    handleResumeState,
    handleInspectLineage,
    handleReanchorConstraints,
    handleOpenCockpit,
    handleRefreshCockpit,
    captureLsExitTailSync
  };
  const hotWatchFiles = [__filename, path.join(__dirname, "context_telemetry.js")];
  function getHotWatchedMtimeMs() {
    let maxMtime = 0;
    for (const watchedPath of hotWatchFiles) {
      try {
        const mtime = fs.statSync(watchedPath).mtimeMs;
        if (mtime > maxMtime) maxMtime = mtime;
      } catch (err) {
        void err;
      }
    }
    return maxMtime;
  }
  let lastLoadedMtimeMs = getHotWatchedMtimeMs();

  function getHotModule() {
    try {
      const currentMtime = getHotWatchedMtimeMs();
      if (currentMtime > lastLoadedMtimeMs) {
        try {
          const ctResolved = require.resolve(path.join(__dirname, "context_telemetry.js"));
          delete require.cache[ctResolved];
        } catch (err) {
          void err;
        }
        delete require.cache[require.resolve(__filename)];
        const reloaded = require(__filename);
        if (reloaded && typeof reloaded.handleGetHealth === "function") {
          activeModule = reloaded;
          lastLoadedMtimeMs = currentMtime;
          try {
            send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
            send({ jsonrpc: "2.0", method: "notifications/resources/list_changed" });
          } catch (err) {
            void err;
          }
        }
      }
    } catch (err) {
      void err;
    }
    return activeModule;
  }

  rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });

  // 50ms Windows NT PspExitThread->EPROCESS & Electron stderr-flush settle window (~1,950ms before 2s overwrite)
  rl.on("close", () => {
    setTimeout(() => {
      try {
        const mod = getHotModule();
        const captureFn = (mod && mod.captureLsExitTailSync) || captureLsExitTailSync;
        captureFn();
      } catch (_) {} finally {
        process.exit(0);
      }
    }, 50);
  });

  rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  logDebug(`RECV: ${trimmed}`);

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    logDebug(`JSON parse error: ${err.message}`);
    return;
  }

  const { id, method, params } = req;

  // Notifications (no id)
  if (id === undefined || id === null) {
    if (method === "notifications/initialized") {
      logDebug("Client initialized successfully.");
    }
    return;
  }

  if (method === "ping") { send({ jsonrpc: "2.0", id, result: {} }); return; }
  const mod = getHotModule();
  const getHealthFn = (mod && mod.handleGetHealth) || handleGetHealth;
  const exportStateFn = (mod && mod.handleExportState) || handleExportState;
  const resumeStateFn = (mod && mod.handleResumeState) || handleResumeState;
  const inspectLineageFn = (mod && mod.handleInspectLineage) || handleInspectLineage;
  const reanchorFn = (mod && mod.handleReanchorConstraints) || handleReanchorConstraints;
  const openCockpitFn = (mod && mod.handleOpenCockpit) || handleOpenCockpit;
  const refreshCockpitFn = (mod && mod.handleRefreshCockpit) || handleRefreshCockpit;
  const readCockpitHtmlFn = (mod && mod.readCockpitHtml) || readCockpitHtml;
  const toolsManifest = (mod && mod.TOOLS) || TOOLS;
  const resourcesManifest = (mod && mod.RESOURCES) || RESOURCES;

  // Requests
  switch (method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          serverInfo: { name: "session-guard", version: (mod && mod.SERVER_VERSION) || SERVER_VERSION },
          capabilities: {
            tools: { listChanged: true },
            resources: { listChanged: true }
          }
        }
      });
      break;

    case "tools/list":
      send({ jsonrpc: "2.0", id, result: { tools: toolsManifest } });
      break;

    case "resources/list":
      send({ jsonrpc: "2.0", id, result: { resources: resourcesManifest } });
      break;

    case "resources/read": {
      const uri = params && params.uri;
      if (uri === COCKPIT_RESOURCE_URI) {
        try {
          const html = readCockpitHtmlFn();
          send({
            jsonrpc: "2.0",
            id,
            result: {
              contents: [
                {
                  uri: COCKPIT_RESOURCE_URI,
                  mimeType: COCKPIT_MIME_TYPE,
                  text: html,
                  _meta: { ui: { prefersBorder: false } }
                }
              ]
            }
          });
        } catch (err) {
          send({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32603,
              message: `Failed to read Cockpit resource: ${err.message}`
            }
          });
        }
      } else {
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32002,
            message: `Resource not found: ${uri}`
          }
        });
      }
      break;
    }

    case "tools/call": {
      const name = params?.name;
      const args = params?.arguments || {};
      const respond = (result) => {
        send({ jsonrpc: "2.0", id, result });
      };

      try {
        if (name === "session_get_health") getHealthFn(args, respond);
        else if (name === "session_export_state") exportStateFn(args, respond);
        else if (name === "session_resume_state") resumeStateFn(args, respond);
        else if (name === "session_inspect_lineage") inspectLineageFn(args, respond);
        else if (name === "session_reanchor_constraints") reanchorFn(args, respond);
        else if (name === "session_open_cockpit") openCockpitFn(args, respond);
        else if (name === "session_refresh_cockpit") refreshCockpitFn(args, respond);
        else respond({ content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true });
      } catch (err) {
        logDebug(`Tool execution error for ${name}: ${err.stack || err.message}`);
        respond({ content: [{ type: "text", text: `Tool internal error: ${err.message}` }], isError: true });
      }
      break;
    }

    case "ping":
      send({ jsonrpc: "2.0", id, result: {} });
      break;

    default:
      send({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Method not found: ${method}`
        }
      });
      break;
  }
});
}

// Pre-warm process memory telemetry asynchronously on startup
try {
  if (require.main === module) setTimeout(() => { try { refreshHostProcessMemoryAsync(); } catch (_) {} }, 60).unref();
} catch (e) {}

module.exports = {
  SERVER_VERSION,
  PARENT_PID_AT_BOOT,
  HEAVY_CONTEXT_MIGRATE_BYTES,
  HEAVY_HYDROGEN_UPSHIFT_BYTES,
  COCKPIT_RESOURCE_URI,
  COCKPIT_MIME_TYPE,
  RESOURCES,
  resolveUnifiedNextDropdown,
  evaluateResumeModelCompatibility,
  resolveNextDropdownGuidance,
  resolveStageAwarePhaseDropdown,
  mapStepModelTierToDropdown,
  getModelEconomicLimits,
  getModelPricingRates,
  classifyModelSelectionLabel,
  scanModelTierInText,
  detectTranscriptModelTier,
  sanitizeAnirToken,
  redactBeforeTruncate,
  compileToAnirTuples,
  parseAnirTuples,
  detectVcs,
  TOOLS,
  WIN32_IDE_IMAGES,
  WIN32_LSP_IMAGES,
  parseTasklistCsvMemory,
  refreshHostProcessMemoryAsync,
  getHostProcessMemory,
  harvestWorkspaceConstraints,
  handleReanchorConstraints,
  handleGetHealth,
  handleExportState,
  handleInspectLineage,
  handleResumeState,
  readCockpitHtml,
  listRecentConversations,
  buildCockpitSnapshot,
  handleOpenCockpit,
  handleRefreshCockpit,
  loadReanchorWatermarks,
  persistReanchorWatermarks,
  reanchorStateMap,
  REANCHOR_WATERMARKS_FILE,
  scanLineTokens,
  modelTierCursorCache,
  computeSanitisedWorkingTreeHash,
  compactRetiredConversationAsync,
  passiveCheckpointWalAsync,
  reapOrphanedSidecarsAsync,
  scanPluginJsonBomFiles,
  captureLsExitTailSync,
  findTranscriptPath,
  getConfigDir,
  atomicWriteFileSync,
  cleanupStaleTmpFilesSync,
  buildPgGateTag,
  formatWaveQueueTag,
  detectUnclosedStepWarning,
  MAX_ACTIVE_LANES_PER_WORKSPACE,
  STALE_LANE_IDLE_MS,
  normalizeLaneId,
  computeLanePartitionKey,
  listPendingWorkspaceHandoffs,
  readPlanningGuardWorkspaceLanes,
  resolveResumeCandidateFile,
  readPlanningStateFromSqlite,
  readPlanningHudFromSqlite,
  getPlansDbStatSignature,
  readCockpitPlansAndArchivesFromSqlite,
  readArchiveSummaryFromSqlite,
  loadPlanningGuardWorkspaceState,
  readOpenPlanningDefects,
  checkMcpProcessStaleness,
  resetDiscoveryCache: () => { discoveryCache = { result: null, expiresAt: 0 }; }
};
