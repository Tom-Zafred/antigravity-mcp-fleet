/**
 * planning-guard v7.0.1 - L1a Host Memory, WAL Observer & Sidecar Reaper (pg_sg_host.js)
 * Architecture: Acyclic L1a module (Node builtins + ./pg_sg_config, <=320L)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');
const {
  HOST_MEMORY_TTL_MS,
  getSessionConfigPaths,
  formatBytes,
  defaultIsPidAlive
} = require('./pg_sg_config');

const WIN32_IDE_IMAGES = ['Antigravity.exe', 'Antigravity IDE.exe'];
const WIN32_LSP_IMAGES = ['language_server.exe', 'language_server_windows_x64.exe'];

function createDefaultMemorySnapshot() {
  return {
    ideBytes: 0, ideFormatted: '0 B', ideCount: 0, ideStatus: 'Healthy',
    lspBytes: 0, lspFormatted: '0 B', lspCount: 0, lspStatus: 'Healthy',
    totalBytes: 0, totalFormatted: '0 B', rssBytes: 0, rssFormatted: '0 B',
    status: 'Healthy', combinedStatus: 'Healthy',
    isTier1: false, isTier2: false, timestamp: 0
  };
}

let cachedProcessMemory = createDefaultMemorySnapshot();
let memoryRefreshInProgress = false;
let lastPassiveCheckpointTime = 0;
let lastSidecarReapTime = 0;
let sidecarReapInProgress = false;

function parseTasklistCsvMemory(csvStdout, imageName) {
  if (!csvStdout) return { count: 0, bytes: 0 };
  const targets = Array.isArray(imageName)
    ? imageName.map((n) => String(n || '').toLowerCase()).filter(Boolean)
    : (imageName ? [String(imageName).toLowerCase()] : []);
  let totalBytes = 0;
  let count = 0;
  for (const line of String(csvStdout).trim().split(/\r?\n/)) {
    if (!line) continue;
    const lowLine = line.toLowerCase();
    if (targets.length > 0 && !targets.some((t) => lowLine.includes(t))) continue;
    const parts = line.split('","');
    if (parts.length >= 5) {
      const kb = parseInt(parts[4].replace(/[^\d]/g, ''), 10);
      if (!Number.isNaN(kb)) {
        totalBytes += kb * 1024;
        count++;
      }
    }
  }
  return { count, bytes: totalBytes };
}

function parsePosixPsMemory(psStdout) {
  let ideBytes = 0;
  let ideCount = 0;
  let lspBytes = 0;
  let lspCount = 0;
  for (const line of String(psStdout || '').trim().split(/\r?\n/).filter(Boolean)) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const kb = parseInt(match[1], 10);
    if (Number.isNaN(kb)) continue;
    const comm = match[2].toLowerCase();
    if (comm.includes('antigravity') || comm.includes('electron')) {
      ideBytes += kb * 1024;
      ideCount++;
    } else if (comm.includes('language_server')) {
      lspBytes += kb * 1024;
      lspCount++;
    }
  }
  return { ideBytes, ideCount, lspBytes, lspCount };
}

function buildHostMemorySnapshot(ideBytes, ideCount, lspBytes, lspCount, nowTs = Date.now()) {
  const totalBytes = ideBytes + lspBytes;
  const lspStatus = lspBytes >= 2.5 * 1024 * 1024 * 1024
    ? 'CRITICAL_HEAP'
    : (lspBytes >= 1.5 * 1024 * 1024 * 1024 ? 'WARN_ELEVATED' : 'Healthy');
  const ideStatus = ideBytes >= 3.0 * 1024 * 1024 * 1024
    ? 'CRITICAL_HEAP'
    : (ideBytes >= 2.0 * 1024 * 1024 * 1024 ? 'WARN_ELEVATED' : 'Healthy');
  const combinedStatus = (totalBytes >= 3.5 * 1024 * 1024 * 1024 || lspStatus === 'CRITICAL_HEAP' || ideStatus === 'CRITICAL_HEAP')
    ? 'CRITICAL_HEAP'
    : ((totalBytes >= 2.5 * 1024 * 1024 * 1024 || lspStatus === 'WARN_ELEVATED' || ideStatus === 'WARN_ELEVATED') ? 'WARN_ELEVATED' : 'Healthy');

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
    isTier1: combinedStatus === 'WARN_ELEVATED',
    isTier2: combinedStatus === 'CRITICAL_HEAP',
    timestamp: nowTs
  };
}

function refreshHostProcessMemorySync() {
  try {
    if (process.platform === 'win32') {
      const res = spawnSync('tasklist', ['/FI', 'SESSIONNAME ne Services', '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true
      });
      if (!res.error && res.stdout) {
        const ideParsed = parseTasklistCsvMemory(res.stdout, WIN32_IDE_IMAGES);
        const lspParsed = parseTasklistCsvMemory(res.stdout, WIN32_LSP_IMAGES);
        cachedProcessMemory = buildHostMemorySnapshot(ideParsed.bytes, ideParsed.count, lspParsed.bytes, lspParsed.count);
        return cachedProcessMemory;
      }
    } else {
      const res = spawnSync('ps', ['-A', '-o', 'rss,comm'], { encoding: 'utf8', timeout: 2500 });
      if (!res.error && res.stdout) {
        const parsed = parsePosixPsMemory(res.stdout);
        cachedProcessMemory = buildHostMemorySnapshot(parsed.ideBytes, parsed.ideCount, parsed.lspBytes, parsed.lspCount);
        return cachedProcessMemory;
      }
    }
  } catch (memErr) {
    void memErr;
  }
  cachedProcessMemory.timestamp = Date.now();
  return cachedProcessMemory;
}

function defaultQueryWin32ProcessesAsync() {
  return new Promise((resolve) => {
    const psCmd = [
      'Get-CimInstance Win32_Process -Filter "Name=\'Antigravity.exe\' OR Name=\'Antigravity IDE.exe\' OR Name=\'language_server.exe\' OR Name=\'language_server_windows_x64.exe\' OR Name=\'node.exe\'"',
      '| Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{N=\'CreatedMs\';E={[int64]([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}}',
      '| ConvertTo-Json -Compress'
    ].join(' ');
    const runShell = (exe) => {
      execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', psCmd], { timeout: 5000, windowsHide: true }, (err, stdout) => {
        if (err && err.code === 'ENOENT' && exe === 'pwsh') {
          return runShell('powershell.exe');
        }
        if (err || !stdout || !stdout.trim()) return resolve([]);
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve(Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []));
        } catch (parseErr) {
          void parseErr;
          resolve([]);
        }
      });
    };
    runShell('pwsh');
  });
}

function pruneDeadHubFiles(daemonDir, isAliveFn) {
  const prunedHubFiles = [];
  if (!daemonDir || !fs.existsSync(daemonDir)) return prunedHubFiles;
  try {
    for (const fname of fs.readdirSync(daemonDir)) {
      if (!/^hub_.*\.json$/i.test(fname)) continue;
      const full = path.join(daemonDir, fname);
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        const hubPid = Number(parsed && parsed.pid);
        if (Number.isInteger(hubPid) && hubPid > 0 && hubPid !== process.pid && !isAliveFn(hubPid)) {
          fs.unlinkSync(full);
          prunedHubFiles.push(full);
        }
      } catch (hubErr) {
        void hubErr;
      }
    }
  } catch (dirErr) {
    void dirErr;
  }
  return prunedHubFiles;
}

async function reapOrphanedSidecarsAsync(options = {}) {
  const customQuery = typeof options.processListFn === 'function';
  if (process.platform !== 'win32' && !customQuery && !options.force) {
    return { skipped: true, reason: 'NON_WIN32', reapedPids: [], reapedSidecarPids: [], reapedMcpPids: [], prunedHubFiles: [] };
  }
  const now = Date.now();
  if (!options.force && !customQuery && (sidecarReapInProgress || (now - lastSidecarReapTime < 60000))) {
    return { skipped: true, reason: 'THROTTLED', reapedPids: [], reapedSidecarPids: [], reapedMcpPids: [], prunedHubFiles: [] };
  }
  sidecarReapInProgress = true;
  if (!options.force && !customQuery) lastSidecarReapTime = now;

  try {
    const procRows = customQuery ? await options.processListFn() : await defaultQueryWin32ProcessesAsync();
    const rows = Array.isArray(procRows) ? procRows : [];
    const lsRows = rows.filter((r) => {
      const nameLow = String((r && r.Name) || '').toLowerCase();
      return nameLow.includes('language_server') && Number.isFinite(Number(r.CreatedMs)) && Number(r.CreatedMs) > 0;
    });
    if (lsRows.length === 0) {
      return { skipped: true, reason: 'NO_ACTIVE_LANGUAGE_SERVER', reapedPids: [], reapedSidecarPids: [], reapedMcpPids: [], prunedHubFiles: [] };
    }
    const activeLsCreatedMs = Math.max(...lsRows.map((r) => Number(r.CreatedMs)));
    const liveLsPidSet = new Set(lsRows.map((r) => Number(r && r.ProcessId)).filter((p) => Number.isInteger(p) && p > 0));
    const killFn = typeof options.killFn === 'function' ? options.killFn : ((pid) => process.kill(pid));
    const isAliveFn = typeof options.isPidAliveFn === 'function' ? options.isPidAliveFn : defaultIsPidAlive;
    const reapedSidecarPids = [];
    const reapedMcpPids = [];

    for (const proc of rows) {
      const pid = Number(proc && proc.ProcessId);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
      const nameLow = String((proc && proc.Name) || '').toLowerCase();
      const cmdNorm = String((proc && proc.CommandLine) || '').replace(/\\/g, '/').toLowerCase();
      if (nameLow.includes('antigravity')) {
        if (!cmdNorm.includes('sidecar_sdk/register_loader.js')) continue;
        const createdMs = Number(proc && proc.CreatedMs);
        if (!Number.isFinite(createdMs) || createdMs <= 0) continue;
        if (createdMs < (activeLsCreatedMs - 5000)) {
          try { await killFn(pid); reapedSidecarPids.push(pid); } catch (kErr) { void kErr; }
        }
      } else if (nameLow === 'node.exe' || nameLow === 'node') {
        if (!/\.gemini\/mcp-servers\/[^"'\s]+\/server\.js(?:\s|$|["'])/.test(cmdNorm)) continue;
        if (/(?:--version|-v|--status|verify\.js|install\.js|uninstall\.js)/.test(cmdNorm)) continue;
        const ppid = Number(proc && proc.ParentProcessId);
        if (!Number.isInteger(ppid) || ppid <= 0 || ppid === process.pid) continue;
        if (liveLsPidSet.has(ppid) || isAliveFn(ppid)) continue;
        try { await killFn(pid); reapedMcpPids.push(pid); } catch (kErr) { void kErr; }
      }
    }

    const { daemonDir } = getSessionConfigPaths(options);
    const prunedHubFiles = pruneDeadHubFiles(daemonDir, isAliveFn);

    return {
      skipped: false,
      activeLsCreatedMs,
      reapedPids: [...reapedSidecarPids, ...reapedMcpPids],
      reapedSidecarPids,
      reapedMcpPids,
      prunedHubFiles
    };
  } finally {
    sidecarReapInProgress = false;
  }
}

function refreshHostProcessMemoryAsync() {
  const now = Date.now();
  if (memoryRefreshInProgress || (now - cachedProcessMemory.timestamp < HOST_MEMORY_TTL_MS)) return;
  memoryRefreshInProgress = true;

  if (process.platform === 'win32') {
    const queryWin = (imageName) => new Promise((resolve) => {
      execFile('tasklist', ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH'], { timeout: 3000, windowsHide: true }, (err, stdout) => {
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
      reapOrphanedSidecarsAsync().catch((rErr) => { void rErr; });
    }).catch((mErr) => {
      void mErr;
      memoryRefreshInProgress = false;
      cachedProcessMemory.timestamp = Date.now();
    });
  } else {
    execFile('ps', ['-A', '-o', 'rss,comm'], { timeout: 3000 }, (err, stdout) => {
      memoryRefreshInProgress = false;
      if (!err && stdout) {
        try {
          const parsed = parsePosixPsMemory(stdout);
          cachedProcessMemory = buildHostMemorySnapshot(parsed.ideBytes, parsed.ideCount, parsed.lspBytes, parsed.lspCount);
          return;
        } catch (psErr) {
          void psErr;
        }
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

function readWalBytesReadOnly(conversationId, options = {}) {
  if (!conversationId || typeof conversationId !== 'string') return 0;
  const safeId = path.basename(conversationId.trim());
  if (!safeId) return 0;
  const { conversationsDir } = getSessionConfigPaths(options);
  const walPath = path.join(conversationsDir, `${safeId}.db-wal`);
  try {
    return fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
  } catch (stErr) {
    void stErr;
    return 0;
  }
}

function compactRetiredConversationAsync(conversationId, options = {}) {
  return { observerOnly: true, lockedExternalSqlite: false, walBytes: readWalBytesReadOnly(conversationId, options) };
}

function passiveCheckpointWalAsync(conversationId, options = {}) {
  const now = Date.now();
  if (!options.force && (now - lastPassiveCheckpointTime < 30000)) {
    return { observerOnly: true, throttled: true, lockedExternalSqlite: false, walBytes: 0 };
  }
  lastPassiveCheckpointTime = now;
  return { observerOnly: true, lockedExternalSqlite: false, walBytes: readWalBytesReadOnly(conversationId, options) };
}

function resetHostMemoryCache() {
  cachedProcessMemory = createDefaultMemorySnapshot();
  memoryRefreshInProgress = false;
  lastPassiveCheckpointTime = 0;
  lastSidecarReapTime = 0;
  sidecarReapInProgress = false;
}

module.exports = {
  WIN32_IDE_IMAGES,
  WIN32_LSP_IMAGES,
  parseTasklistCsvMemory,
  parsePosixPsMemory,
  buildHostMemorySnapshot,
  getHostProcessMemory,
  refreshHostProcessMemoryAsync,
  refreshHostProcessMemorySync,
  resetHostMemoryCache,
  reapOrphanedSidecarsAsync,
  passiveCheckpointWalAsync,
  compactRetiredConversationAsync
};
