/**
 * planning-guard v5.1.0 - L1 Telemetry, Model Routing & Operator Intent Layer (pg_telemetry.js)
 * Architecture: Flat 8-File Acyclic DAG (L1: imports strictly from ./pg_state)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execSync } = require('node:child_process');
const {
  BLOAT_THRESHOLD_BYTES,
  DB_ERROR_SIGNATURE_REGEX,
  EXPLICIT_NEON_PROFILE_REGEX,
  HEAVY_HYDROGEN_UPSHIFT_BYTES,
  MODEL_TIER_DROPDOWN_MAP,
  NEON_SNIPER_TURN_LIMIT,
  QUICK_FIX_COMMIT_ACTION_REGEX,
  QUICK_FIX_DESTRUCTIVE_REGEX,
  QUICK_FIX_EXPLICIT_FLAG_REGEX,
  QUICK_FIX_GIST_APPLY_REGEX,
  QUICK_FIX_LEADING_FLAG_REGEX,
  QUICK_FIX_MAX_SOURCE_FILES,
  QUICK_FIX_MINIFIED_FILE_REGEX,
  QUICK_FIX_NATURAL_FIX_REGEX,
  QUICK_FIX_PLAN_CMD_REGEX,
  QUICK_FIX_QUESTION_MARK_REGEX,
  QUICK_FIX_TRAILING_CLI_LINE_REGEX,
  QUICK_FIX_USER_COMMIT_INTENT_REGEX,
  QUICK_FIX_USER_SYNC_INTENT_REGEX,
  RESOLVED_BRAIN_DIR,
  SERVER_VERSION,
  STAGE1_READ_SENTRY_LIMIT,
  USER_HOME,
  findVcsRootUpwards,
  isSyntheticTestWorkspace,
  resolveActiveTranscriptPath,
  sleepMsNonSpinning
} = require('./pg_state');

const CROSS_MODEL_HANDOFF_BYTES = 96 * 1024;

function scanModelSelectionInChunk(chunkText) {
  let latestModel = null;
  const rx = /changed setting\s+\\?`?Model Selection\\?`?\s+from\s+[^\n\r`]+?\s+to\s+([^<\n\r`\\"]+?)(?:\.\s+No need|\.\s+If reporting|\.\s*"|\.\s*$|\r|\n|<|\\n|`|"|$)/gi;
  for (const line of String(chunkText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{')) {
      const head = trimmed.slice(0, 400);
      const isUserLine = /"source"\s*:\s*"USER_EXPLICIT"|"type"\s*:\s*"USER_INPUT"/i.test(head);
      if (isUserLine) {
        if (trimmed.indexOf('Model Selection') !== -1) {
          for (const m of trimmed.matchAll(rx)) {
            latestModel = m[1].trim();
          }
        }
        continue;
      }
      const isPlannerLine = /"type"\s*:\s*"PLANNER_RESPONSE"/.test(head) && !/"type"\s*:\s*"GENERIC"/.test(head);
      if (isPlannerLine) {
        let pm = head.match(/(?:^|[,{])\s*"model"\s*:\s*"([^"\\]{1,128})"/);
        if (!pm && trimmed.length > 400) {
          const tail = trimmed.slice(Math.max(400, trimmed.length - 256));
          if (tail.indexOf('"content"') === -1 && tail.indexOf('"thinking"') === -1) {
            pm = tail.match(/(?:^|[,{])\s*"model"\s*:\s*"([^"\\]{1,128})"/);
          }
        }
        const rawPm = pm && pm[1] ? pm[1].trim() : null;
        if (rawPm && buildModelTelemetryFromLabel(rawPm).modelFamily !== 'unknown') {
          latestModel = rawPm;
        }
      }
      continue;
    }
    for (const m of trimmed.matchAll(rx)) {
      latestModel = m[1].trim();
    }
  }
  return latestModel;
}

const MODEL_TELEMETRY_CACHE = new Map();

function buildModelTelemetryFromLabel(latestModel) {
  const empty = {
    rawLabel: null,
    modelFamily: 'unknown',
    effortTier: 'unknown',
    isNeon: false,
    isHydrogen: false,
    isCarbon: false,
    isArgon: false,
    isFlash: false,
    isClaudeSonnet: false,
    isClaudeOpus: false,
    isXHighEffort: false,
    isLowEffort: false,
    isRetiredModel: false
  };
  if (!latestModel || /^none$/i.test(latestModel)) return empty;

  let modelFamily = 'unknown';
  if (/\bneon\b/i.test(latestModel)) modelFamily = 'neon';
  else if (/\bhydrogen\b/i.test(latestModel)) modelFamily = 'hydrogen';
  else if (/\bcarbon\b/i.test(latestModel)) modelFamily = 'carbon';
  else if (/\b(?:argon|pro|ultra)\b/i.test(latestModel)) modelFamily = 'argon';
  else if (/\bflash\b/i.test(latestModel)) modelFamily = 'flash';
  else if (/\bsonnet\b/i.test(latestModel)) modelFamily = 'claude_sonnet';
  else if (/\bopus\b/i.test(latestModel)) modelFamily = 'claude_opus';

  let effortTier = 'unknown';
  if (/(?:^|[\s(-])(?:xhigh|extra[\s-]+high)(?:$|[\s)-])/i.test(latestModel)) effortTier = 'xhigh';
  else if (/(?:^|[\s(-])(?:high|thinking)(?:$|[\s)-])/i.test(latestModel)) effortTier = 'high';
  else if (/(?:^|[\s(-])(?:medium|med)(?:$|[\s)-])/i.test(latestModel)) effortTier = 'medium';
  else if (/(?:^|[\s(-])low(?:$|[\s)-])/i.test(latestModel)) effortTier = 'low';

  const isRetired =
    modelFamily === 'carbon' ||
    modelFamily === 'argon' ||
    modelFamily === 'flash' ||
    modelFamily === 'claude_opus' ||
    modelFamily === 'claude_sonnet';

  return {
    rawLabel: latestModel,
    modelFamily,
    effortTier,
    isNeon: modelFamily === 'neon',
    isHydrogen: modelFamily === 'hydrogen',
    isCarbon: modelFamily === 'carbon',
    isArgon: modelFamily === 'argon',
    isFlash: modelFamily === 'flash',
    isClaudeSonnet: modelFamily === 'claude_sonnet',
    isClaudeOpus: modelFamily === 'claude_opus',
    isXHighEffort: effortTier === 'xhigh',
    isLowEffort: effortTier === 'low',
    isRetiredModel: isRetired
  };
}

function detectModelTelemetryFromTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return buildModelTelemetryFromLabel(null);
  try {
    const stat = fs.statSync(transcriptPath);
    if (stat.size === 0) {
      MODEL_TELEMETRY_CACHE.delete(transcriptPath);
      return buildModelTelemetryFromLabel(null);
    }
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const headLen = Math.min(stat.size, 512);
      const headBuf = Buffer.allocUnsafe(headLen);
      fs.readSync(fd, headBuf, 0, headLen, 0);
      const headSig = headBuf.toString('latin1');

      let tailSig = '';
      if (stat.size > 512) {
        const tailLen = Math.min(stat.size, 512);
        const tailBuf = Buffer.allocUnsafe(tailLen);
        fs.readSync(fd, tailBuf, 0, tailLen, stat.size - tailLen);
        tailSig = tailBuf.toString('latin1');
      }

      const cached = MODEL_TELEMETRY_CACHE.get(transcriptPath);
      const sameTailOnSameSize = (stat.size !== (cached && cached.size)) || (tailSig === (cached && cached.tailSig));
      // BS-01: Reset byte-0 cursor on truncation/rotation, head overwrite, or exact-size tail rewrite
      const samePrefix = Boolean(cached && stat.size >= cached.offset && headSig === cached.headSig && sameTailOnSameSize);
      const sameSnapshot = Boolean(samePrefix && stat.size === cached.size && stat.mtimeMs === cached.mtimeMs && tailSig === cached.tailSig);
      if (sameSnapshot) {
        return cached.telemetry;
      }

      let offset = samePrefix ? cached.offset : 0;
      let committedModel = samePrefix ? cached.lastRawLabel : null;
      const deltaSize = stat.size - offset;
      let transientModel = null;

      if (deltaSize > 0) {
        const deltaBuf = Buffer.allocUnsafe(deltaSize);
        fs.readSync(fd, deltaBuf, 0, deltaSize, offset);
        const lastNlIdx = deltaBuf.lastIndexOf(0x0A);
        const completeLen = lastNlIdx >= 0 ? lastNlIdx + 1 : 0;
        if (completeLen > 0) {
          const completeFound = scanModelSelectionInChunk(deltaBuf.subarray(0, completeLen).toString('utf8'));
          if (completeFound !== null) committedModel = completeFound;
          offset += completeLen;
        }
        // BS-02: Never advance offset past partial tail; inspect trailing line only if complete JSON or plain text
        if (completeLen < deltaSize) {
          const tailTrimmed = deltaBuf.subarray(completeLen).toString('utf8').trim();
          if (tailTrimmed) {
            let tailComplete = false;
            if (tailTrimmed.startsWith('{')) {
              try { JSON.parse(tailTrimmed); tailComplete = true; } catch (_) { tailComplete = false; }
            } else {
              tailComplete = true;
            }
            if (tailComplete) {
              transientModel = scanModelSelectionInChunk(tailTrimmed);
            }
          }
        }
      }

      const effectiveModel = transientModel !== null ? transientModel : committedModel;
      const telemetry = buildModelTelemetryFromLabel(effectiveModel);
      if (MODEL_TELEMETRY_CACHE.size >= 128) {
        const firstKey = MODEL_TELEMETRY_CACHE.keys().next().value;
        if (firstKey !== undefined) MODEL_TELEMETRY_CACHE.delete(firstKey);
      }
      MODEL_TELEMETRY_CACHE.set(transcriptPath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        offset,
        headSig,
        tailSig,
        lastRawLabel: committedModel,
        telemetry
      });
      return telemetry;
    } finally {
      try { fs.closeSync(fd); } catch (_) {}
    }
  } catch (_) {
    return buildModelTelemetryFromLabel(null);
  }
}

function detectActiveModelFromTranscript(transcriptPath) {
  const tel = detectModelTelemetryFromTranscript(transcriptPath);
  if (!tel.rawLabel) return null;
  if (tel.isNeon) return 'neon';
  if (tel.isHydrogen) return 'hydrogen';
  if (tel.isCarbon || tel.isClaudeOpus) return 'carbon';
  if (tel.isFlash) return 'flash';
  if (tel.isArgon) return 'argon';
  if (tel.isClaudeSonnet) return 'claude_sonnet';
  return tel.rawLabel.toLowerCase();
}

function extractConversationIdFromBrainPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  const m = rawPath.match(/[\\\/]brain[\\\/]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[\\\/]|$)/i);
  return m ? m[1].toLowerCase() : null;
}

function resolveIncomingConversationId(args = {}, planPath = '', resolvedTranscriptPath = null) {
  const explicitConvId = args && args.conversation_id ? String(args.conversation_id).trim().toLowerCase() : null;
  if (explicitConvId) return explicitConvId;
  const explicitTranscriptConvId = args && args.transcript_path ? extractConversationIdFromBrainPath(args.transcript_path) : null;
  if (explicitTranscriptConvId) return explicitTranscriptConvId;
  const planConvId = extractConversationIdFromBrainPath(planPath);
  if (planConvId) return planConvId;
  return extractConversationIdFromBrainPath(resolvedTranscriptPath);
}

function isConversationLineageHandoff(ownerConvId, incomingConvId, workspaceRoot = '', options = {}) {
  const owner = String(ownerConvId || '').trim().toLowerCase();
  const incoming = String(incomingConvId || '').trim().toLowerCase();
  if (!owner || !incoming) return { ok: false, reason: 'missing_id' };
  if (owner === incoming) return { ok: true, reason: 'same_conversation' };

  const overrideDir = (options && options.sessionGuardDir) || String(process.env.SESSION_GUARD_CONFIG_DIR || '').trim();
  const sgDir = overrideDir
    ? path.resolve(overrideDir)
    : (USER_HOME ? path.join(USER_HOME, '.gemini', 'config', 'chat-migrate') : '');
  if (!sgDir || !fs.existsSync(sgDir)) return { ok: false, reason: 'no_session_guard_dir' };

  const normWsRaw = workspaceRoot ? path.resolve(workspaceRoot).toLowerCase().replace(/\\/g, '/') : '';
  const normWs = normWsRaw.replace(/\/+$/, '');
  const matchesWorkspace = (recWs) => {
    if (!normWs || !recWs) return true;
    const cleaned = path.resolve(String(recWs)).toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
    return cleaned === normWs;
  };
  const stateUpdatedMs = Number.isFinite(options && options.stateUpdatedMs) ? options.stateUpdatedMs : 0;

  let ownerExplicitResumed = false;
  const ledgerFile = path.join(sgDir, 'lineage_ledger.jsonl');
  if (fs.existsSync(ledgerFile)) {
    try {
      const stat = fs.statSync(ledgerFile);
      const maxReadBytes = 131072;
      const startOffset = stat.size > maxReadBytes ? stat.size - maxReadBytes : 0;
      const readLen = stat.size - startOffset;
      if (readLen > 0) {
        const fd = fs.openSync(ledgerFile, 'r');
        let rawChunk = '';
        try {
          const buf = Buffer.allocUnsafe(readLen);
          fs.readSync(fd, buf, 0, readLen, startOffset);
          rawChunk = buf.toString('utf8');
        } finally {
          try { fs.closeSync(fd); } catch (_) {}
        }
        const lines = rawChunk.split(/\r?\n/);
        if (startOffset > 0 && lines.length > 0) lines.shift();

        const parentByChild = new Map();
        let ownerExportedAfterPlan = false;
        let ownerGenericResumedAfterPlan = false;
        for (const ln of lines) {
          const trimmed = ln.trim();
          if (!trimmed || !trimmed.startsWith('{')) continue;
          let rec;
          try { rec = JSON.parse(trimmed); } catch (_) { continue; }
          if (!rec || !matchesWorkspace(rec.workspace_path)) continue;
          const ev = String(rec.event || '').toUpperCase();
          const recTsMs = rec.timestamp ? Date.parse(rec.timestamp) : 0;
          const isPostPlan = !stateUpdatedMs || (Number.isFinite(recTsMs) && recTsMs >= stateUpdatedMs - 5000);
          if (ev === 'RESUME') {
            const p = String(rec.parent_conversation_id || '').trim().toLowerCase();
            const c = String(rec.resuming_conversation_id || '').trim().toLowerCase();
            if (p && c && c !== 'active-successor-session') {
              parentByChild.set(c, p);
              if (p === owner && isPostPlan) ownerExplicitResumed = true;
            } else if (p === owner && c === 'active-successor-session' && isPostPlan) {
              ownerGenericResumedAfterPlan = true;
            }
          } else if (ev === 'EXPORT') {
            const eId = String(rec.conversation_id || rec.parent_conversation_id || '').trim().toLowerCase();
            if (eId === owner && isPostPlan) ownerExportedAfterPlan = true;
          }
        }

        let cursor = incoming;
        const visited = new Set([cursor]);
        for (let hop = 0; hop < 16; hop++) {
          const parent = parentByChild.get(cursor);
          if (!parent) break;
          if (parent === owner) return { ok: true, reason: 'resume_lineage_chain' };
          if (visited.has(parent)) break;
          visited.add(parent);
          cursor = parent;
        }
        if (!ownerExplicitResumed && ownerGenericResumedAfterPlan) return { ok: true, reason: 'resume_generic_successor' };
        if (!ownerExplicitResumed && ownerExportedAfterPlan) return { ok: true, reason: 'owner_migrated_export' };
      }
    } catch (_) {}
  }

  const wsHash = normWsRaw ? crypto.createHash('sha256').update(normWsRaw).digest('hex').slice(0, 16) : '';
  const packetCandidates = [
    wsHash ? path.join(sgDir, 'workspaces', `${wsHash}.json`) : null,
    path.join(sgDir, 'latest.json')
  ].filter(Boolean);
  for (const pktFile of packetCandidates) {
    if (!fs.existsSync(pktFile)) continue;
    try {
      const pkt = JSON.parse(fs.readFileSync(pktFile, 'utf8'));
      if (!pkt || !matchesWorkspace(pkt.workspace_path)) continue;
      const pktParent = String(pkt.parent_conversation_id || '').trim().toLowerCase();
      if (pktParent !== owner) continue;
      const pktResumed = String(pkt.resumed_in_conversation || '').trim().toLowerCase();
      if (pktResumed && pktResumed !== 'active-successor-session') {
        if (pktResumed === incoming) return { ok: true, reason: 'session_packet_handoff' };
        continue;
      }
      if (ownerExplicitResumed) continue;
      const pktTsMs = Date.parse(pkt.consumed_at || pkt.timestamp || '');
      if (!stateUpdatedMs || (Number.isFinite(pktTsMs) && pktTsMs >= stateUpdatedMs - 5000)) {
        return { ok: true, reason: 'session_packet_export' };
      }
    } catch (_) {}
  }

  return { ok: false, reason: 'no_lineage_match' };
}

function resolveCanonicalTranscriptCandidate(targetPath) {
  let cur = path.resolve(targetPath);
  const suffixParts = [];
  for (let depth = 0; depth < 32; depth++) {
    try {
      const real = fs.realpathSync(cur);
      return suffixParts.length > 0 ? path.join(real, ...suffixParts) : real;
    } catch (_) {
      try {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(cur);
          cur = path.resolve(path.dirname(cur), linkTarget);
          continue;
        }
      } catch (_) {}
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...suffixParts);
      suffixParts.unshift(path.basename(cur));
      cur = parent;
    }
  }
  return path.resolve(targetPath);
}

function isTrustedTranscriptPath(candidatePath) {
  const raw = String(candidatePath || '').trim();
  if (!raw || !RESOLVED_BRAIN_DIR) return false;
  const base = path.basename(raw);
  if (base !== 'transcript.jsonl' && base !== 'transcript_full.jsonl') return false;
  try {
    const resolvedRoot = path.resolve(RESOLVED_BRAIN_DIR);
    const canonRoot = resolveCanonicalTranscriptCandidate(resolvedRoot);
    const canonCand = resolveCanonicalTranscriptCandidate(raw);
    const canonBase = path.basename(canonCand);
    if (canonBase !== 'transcript.jsonl' && canonBase !== 'transcript_full.jsonl') return false;
    const cmpRoot = process.platform === 'win32' ? canonRoot.toLowerCase() : canonRoot;
    const cmpCand = process.platform === 'win32' ? canonCand.toLowerCase() : canonCand;
    const rel = path.relative(cmpRoot, cmpCand);
    return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !rel.startsWith('../') && !path.isAbsolute(rel);
  } catch (_) {
    return false;
  }
}

function resolveLiveOrExplicitTranscript(args = {}, wsRoot = '', fallbackPlanPath = '') {
  if (args && args.transcript_path) {
    if (
      global.__PLANNING_GUARD_STDIO_ACTIVE__ === true &&
      process.env.AGY_ALLOW_TEST_TRANSCRIPT_PATH !== '1' &&
      !isTrustedTranscriptPath(args.transcript_path)
    ) {
      return null;
    }
    return args.transcript_path;
  }
  if (args && args.conversation_id) return resolveActiveTranscriptPath(args.conversation_id);
  if (
    global.__PLANNING_GUARD_STDIO_ACTIVE__ === true &&
    !global.__PLANNING_GUARD_TEST_CLIENT__ &&
    !isSyntheticTestWorkspace(wsRoot)
  ) {
    const latestTp = resolveActiveTranscriptPath(null);
    const planConvId = extractConversationIdFromBrainPath(args && (args.plan_path || args.plan_file || args.artifact_path)) ||
      extractConversationIdFromBrainPath(fallbackPlanPath);
    if (planConvId) {
      const planTp = resolveActiveTranscriptPath(planConvId);
      if (planTp && !latestTp) return planTp;
      if (planTp && latestTp && planTp !== latestTp) {
        try {
          const planMtime = fs.statSync(planTp).mtimeMs;
          const latestMtime = fs.statSync(latestTp).mtimeMs;
          if (latestMtime - planMtime <= 5000) return planTp;
        } catch (_) {}
      }
    }
    return latestTp;
  }
  return null;
}

function scanTranscriptBloatTelemetry(transcriptPath) {
  const thresholdBytes = BLOAT_THRESHOLD_BYTES;
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return {
      exists: false,
      transcriptBytes: 0,
      fullTranscriptBytes: 0,
      effectiveBytes: 0,
      thresholdBytes,
      exceedsBloatThreshold: false,
      parentReadFileCalls: 0,
      plannerTurns: 0,
      eofErrorCount: 0,
      recentEofCount: 0,
      cleanTurnsSinceEof: 0
    };
  }
  try {
    const isFullPath = /transcript_full\.jsonl$/i.test(transcriptPath);
    const compactSibling = isFullPath ? path.join(path.dirname(transcriptPath), 'transcript.jsonl') : transcriptPath;
    const compactPath = fs.existsSync(compactSibling) ? compactSibling : transcriptPath;
    const stat = fs.statSync(compactPath);
    const transcriptBytes = stat.size;
    const fullSibling = isFullPath ? transcriptPath : path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
    let fullTranscriptBytes = 0;
    if (fs.existsSync(fullSibling)) {
      try { fullTranscriptBytes = fs.statSync(fullSibling).size; } catch (_) {}
    }
    // RFC-003 v3.7.0: Canonical 160 KB upshift & telemetry use compact transcript.jsonl bytes (prevents transcript_full.jsonl inflation)
    const effectiveBytes = transcriptBytes;
    let parentReadFileCalls = 0;
    let plannerTurns = 0;
    let eofErrorCount = 0;
    let recentEofCount = 0;
    let cleanTurnsSinceEof = 0;
    if (transcriptBytes > 0) {
      const scanSize = Math.min(transcriptBytes, 524288);
      const buf = Buffer.alloc(scanSize);
      const fd = fs.openSync(compactPath, 'r');
      try {
        fs.readSync(fd, buf, 0, scanSize, Math.max(0, transcriptBytes - scanSize));
      } finally {
        try { fs.closeSync(fd); } catch (_) {}
      }
      const text = buf.toString('utf8');
      const userTurnMatches = text.match(/"type"\s*:\s*"USER_INPUT"/g);
      if (userTurnMatches && userTurnMatches.length > 0) {
        plannerTurns = userTurnMatches.length;
      } else {
        const turnMatches = text.match(/"type"\s*:\s*"PLANNER_RESPONSE"/g);
        if (turnMatches) plannerTurns = turnMatches.length;
      }
      const readMatches = text.match(/"name"\s*:\s*"read_file"/g);
      if (readMatches) parentReadFileCalls = readMatches.length;
      const EOF_ERR_RE = /(?:streamGenerateContent[^\r\n]*EOF|stream reading error:\s*unexpected EOF|wsarecv[^\r\n]*forcibly closed|forcibly closed by the remote host)/i;
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.startsWith('{') || !line.endsWith('}')) continue;
        const head = line.substring(0, 400);
        const isErrMsg = head.indexOf('"type":"ERROR_MESSAGE"') !== -1 || head.indexOf('"type": "ERROR_MESSAGE"') !== -1;
        const isPlanner = head.indexOf('"type":"PLANNER_RESPONSE"') !== -1 || head.indexOf('"type": "PLANNER_RESPONSE"') !== -1;
        const isPlannerErr = isPlanner && (
          /"status"\s*:\s*"ERROR"/i.test(head) ||
          (line.length > 400 && /"status"\s*:\s*"ERROR"/i.test(line.substring(Math.max(0, line.length - 512))))
        );
        if (isErrMsg || isPlannerErr) {
          const slice = line.length > 8192 ? (line.substring(0, 4096) + line.substring(line.length - 4096)) : line;
          if (EOF_ERR_RE.test(slice)) {
            eofErrorCount++;
            recentEofCount++;
            cleanTurnsSinceEof = 0;
          }
        } else if (isPlanner) {
          if (eofErrorCount > 0) {
            cleanTurnsSinceEof++;
            if (cleanTurnsSinceEof >= 3) {
              recentEofCount = 0;
            }
          }
        }
      }
    }
    return {
      exists: true,
      transcriptBytes,
      fullTranscriptBytes,
      effectiveBytes,
      thresholdBytes,
      exceedsBloatThreshold: false,
      parentReadFileCalls,
      plannerTurns,
      eofErrorCount,
      recentEofCount,
      cleanTurnsSinceEof
    };
  } catch (_) {
    return {
      exists: false,
      transcriptBytes: 0,
      fullTranscriptBytes: 0,
      effectiveBytes: 0,
      thresholdBytes,
      exceedsBloatThreshold: false,
      parentReadFileCalls: 0,
      plannerTurns: 0,
      eofErrorCount: 0,
      recentEofCount: 0,
      cleanTurnsSinceEof: 0
    };
  }
}

function classifyStepModelTier(stepText, profile = 'hydrogen') {
  const s = String(stepText || '');
  const explicitM = s.match(/\[?\bMODEL:\s*(NEON_HIGH|NEON_XHIGH|NEON|HYDROGEN_XHIGH|HYDROGEN_HIGH|HYDROGEN|ARGON_HIGH|CARBON_MEDIUM|ARGON_MEDIUM|FLASH_HIGH|FLASH_MEDIUM)\b\]?/i);
  if (explicitM) {
    const tag = explicitM[1].toUpperCase();
    if (tag === 'NEON_HIGH' || tag === 'NEON_XHIGH' || tag === 'NEON') return 'NEON_HIGH';
    if (tag === 'HYDROGEN_XHIGH' || tag === 'ARGON_HIGH' || tag === 'CARBON_MEDIUM') return 'HYDROGEN_XHIGH';
    return 'HYDROGEN_HIGH';
  }
  if (String(profile || '').trim().toLowerCase() === 'neon_high') {
    return 'NEON_HIGH';
  }
  const sanitized = s.replace(/\b(?:security\.html?|schema\.org)\b/gi, '');
  if (/(?:\bserver\.js\b|\.cs\b|\.ashx\b|\.sql\b|\bzpl\b|\bcollation\b|\bobfuscat|\bencrypt|\bcrypto\b|\bhmac\b|\bcompiler\b|\bbytecode\b|\bplaywright\b|\be2e\b|\bdeploy|\bftp\b|\brollback\b|\bdeadlock\b|\bsecurity\b(?!\.(?:html?|css|md|txt|png|svg)\b)|\bschema\b(?!\.(?:org|html?|css|md|txt)\b)|\bmigration\b|\blicens|\bauth\b|\bstate[-_ ]?machine\b)/i.test(sanitized)) {
    return 'HYDROGEN_XHIGH';
  }
  return 'HYDROGEN_HIGH';
}

function buildModelPhases(steps, profile = 'hydrogen') {
  const phases = [];
  if (!Array.isArray(steps) || steps.length === 0) return phases;
  for (let i = 0; i < steps.length; i++) {
    const stepNum = i + 1;
    const tier = classifyStepModelTier(steps[i], profile);
    const meta = MODEL_TIER_DROPDOWN_MAP[tier] || MODEL_TIER_DROPDOWN_MAP.HYDROGEN_HIGH;
    const prev = phases[phases.length - 1];
    if (prev && prev.tier === tier) {
      prev.endStep = stepNum;
      prev.stepNums.push(stepNum);
    } else {
      phases.push({
        phaseIndex: phases.length + 1,
        tier,
        startStep: stepNum,
        endStep: stepNum,
        stepNums: [stepNum],
        primaryDropdown: meta.primaryDropdown,
        secondaryDropdown: meta.secondaryDropdown
      });
    }
  }
  return phases;
}

function analyzeModelPhaseTransitions(steps, profile = 'hydrogen') {
  const phases = buildModelPhases(steps, profile);
  const tierCounts = new Map();
  for (const ph of phases) {
    tierCounts.set(ph.tier, (tierCounts.get(ph.tier) || 0) + 1);
  }
  const repeatedTiers = [];
  for (const [tier, count] of tierCounts.entries()) {
    if (count > 1) repeatedTiers.push(tier);
  }
  return {
    phases,
    phaseTransitions: phases.length > 0 ? phases.length - 1 : 0,
    hasPingPong: repeatedTiers.length > 0,
    repeatedTiers
  };
}

function evaluatePlannerModelCompatibility(telemetry) {
  const tel = telemetry || { rawLabel: null, modelFamily: 'unknown', effortTier: 'unknown' };
  if (!tel || tel.modelFamily === 'unknown') {
    return { ok: true, bypassedUnknown: true, code: null, actualLabel: (tel && tel.rawLabel) || 'unknown' };
  }
  const ok = Boolean(tel.isNeon && (tel.effortTier === 'high' || tel.effortTier === 'xhigh' || tel.effortTier === 'unknown'));
  return {
    ok,
    code: ok ? null : 'BLOCKED_BY_PLANNER_MODEL_SENTRY',
    expectedPrimary: 'Gemini 4 Neon (High)',
    expectedSecondary: 'Gemini 4 Neon (XHigh)',
    actualLabel: tel.rawLabel || 'unknown'
  };
}

function evaluateStepModelCompatibility(requiredTier, telemetry, opts = {}) {
  let tier = String(requiredTier || 'HYDROGEN_HIGH').toUpperCase();
  if (tier === 'ARGON_HIGH' || tier === 'CARBON_MEDIUM') tier = 'HYDROGEN_XHIGH';
  else if (tier !== 'NEON_HIGH' && tier !== 'HYDROGEN_XHIGH') tier = 'HYDROGEN_HIGH';
  const meta = MODEL_TIER_DROPDOWN_MAP[tier] || MODEL_TIER_DROPDOWN_MAP.HYDROGEN_HIGH;
  const tel = telemetry || { rawLabel: null, modelFamily: 'unknown', effortTier: 'unknown' };
  if (!tel || tel.modelFamily === 'unknown') {
    return {
      ok: true,
      bypassedUnknown: true,
      code: null,
      eofEscapeHatch: false,
      requiredTier: tier,
      expectedPrimary: meta.primaryDropdown,
      expectedSecondary: meta.secondaryDropdown,
      actualLabel: (tel && tel.rawLabel) || 'unknown'
    };
  }
  let ok = false;
  let code = null;
  let eofEscapeHatch = false;
  if (tier === 'NEON_HIGH') {
    ok = Boolean(tel.isNeon && (tel.effortTier === 'high' || tel.effortTier === 'unknown'));
    if (!ok) {
      const recentEof = Number((opts && opts.recentEofCount) || 0);
      if (recentEof >= 2 && tel.isHydrogen && !tel.isRetiredModel && !tel.isLowEffort && (tel.effortTier === 'high' || tel.effortTier === 'xhigh' || tel.effortTier === 'unknown')) {
        ok = true;
        eofEscapeHatch = true;
      } else if (tel.isNeon && tel.effortTier === 'xhigh') {
        code = 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY';
      } else if (tel.isRetiredModel || tel.isLowEffort || tel.effortTier === 'medium') {
        code = 'BLOCKED_BY_RETIRED_OR_WEAK_MODEL';
      } else {
        code = 'BLOCKED_BY_STEP_MODEL_SENTRY';
      }
    }
  } else {
    // Pure-Google Hydrogen (High) and Hydrogen (XHigh) unlock and sprint continuously across HYDROGEN_* steps
    ok = Boolean(tel.isHydrogen && (tel.effortTier === 'high' || tel.effortTier === 'xhigh' || tel.effortTier === 'unknown'));
    if (!ok) {
      if (tel.isNeon) code = 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY';
      else if (tel.isRetiredModel || tel.isLowEffort || tel.effortTier === 'medium') code = 'BLOCKED_BY_RETIRED_OR_WEAK_MODEL';
      else code = 'BLOCKED_BY_STEP_MODEL_SENTRY';
    }
  }
  return {
    ok: Boolean(ok),
    code,
    eofEscapeHatch,
    advisoryStepUpgrade: Boolean(ok && tier === 'HYDROGEN_XHIGH' && tel.isHydrogen && tel.effortTier === 'high'),
    requiredTier: tier,
    expectedPrimary: meta.primaryDropdown,
    expectedSecondary: meta.secondaryDropdown,
    actualLabel: tel.rawLabel || 'unknown'
  };
}

function formatFlightDeckHud({ phases = [], activeStepNum = 1, bloat = null, telemetry = null, actionCmd = '', compact = false } = {}) {
  const activePhase = phases.find(p => p.stepNums && p.stepNums.includes(activeStepNum)) || phases[0] || {
    phaseIndex: 1,
    tier: 'HYDROGEN_HIGH',
    startStep: 1,
    endStep: 1,
    stepNums: [1],
    primaryDropdown: MODEL_TIER_DROPDOWN_MAP.HYDROGEN_HIGH.primaryDropdown,
    secondaryDropdown: MODEL_TIER_DROPDOWN_MAP.HYDROGEN_HIGH.secondaryDropdown
  };
  const phaseSchedule = phases.length > 0
    ? phases.map(p => `P${p.phaseIndex}(S${p.startStep}${p.endStep > p.startStep ? '-S' + p.endStep : ''}):${p.tier}`).join(' -> ')
    : `P1(S1):${activePhase.tier}`;
  const effBytes = (bloat && bloat.effectiveBytes) || 0;
  const effKb = Math.round(effBytes / 1024);
  const alreadyOnTarget = Boolean(
    activePhase.tier === 'NEON_HIGH' &&
    telemetry && telemetry.isNeon && telemetry.effortTier !== 'xhigh'
  );
  const nextDirective = actionCmd || (alreadyOnTarget
    ? `Stay on "${activePhase.primaryDropdown}", then type "go" or "go ${activePhase.stepNums.length}".`
    : `Select "${activePhase.primaryDropdown}", then type "go" or "go ${activePhase.stepNums.length}".`);
  if (compact) {
    return `[HUD | FLIGHT_DECK v${SERVER_VERSION} | ACTIVE_MODEL: ${(telemetry && telemetry.rawLabel) || 'Unspecified'} | TARGET_STEP: S${activeStepNum} (${activePhase.tier}) | Volume=${effKb}KB | ${phaseSchedule} | NEXT: ${nextDirective}]`;
  }
  return [
    `[HUD | FLIGHT_DECK v${SERVER_VERSION} | ACTIVE_MODEL: ${(telemetry && telemetry.rawLabel) || 'Unspecified'} | TARGET_STEP: S${activeStepNum} (${activePhase.tier})]`,
    `[HUD_PHASES]: ${phaseSchedule}`,
    `[HUD_CONTEXT]: Volume=${effKb}KB | Reads=${(bloat && bloat.parentReadFileCalls) || 0} | Turns=${(bloat && bloat.plannerTurns) || 0} | ADVISORY_ONLY`,
    `[HUD_NEXT_ACTION]: ${nextDirective}`
  ].join('\n');
}

const APPROVAL_COMMAND_REGEX = /\b(?:go|proceed|execute|sprint|run|next|approved?)\b/i;

const REVERSE_SEEK_BUFFER = Buffer.alloc(65536);

function verifyCausalNonceInTranscript(transcriptPath, planNonce, minWatermarkStep = 0, planCreatedAtMs = 0, maxRetries = 5) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { ok: false, reason: 'Transcript file not found' };
  }

  const delays = [25, 50, 100, 200, 400];
  const seekBuf = (typeof REVERSE_SEEK_BUFFER !== 'undefined') ? REVERSE_SEEK_BUFFER : Buffer.alloc(65536);
  const approvalRegex = (typeof APPROVAL_COMMAND_REGEX !== 'undefined') ? APPROVAL_COMMAND_REGEX : /^\s*(?:go|proceed|execute|sprint|go\s+all|proceed\s+all|execute\s+all|yes|ok|approved|approve)\b/i;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const stat = fs.statSync(transcriptPath);
      // 0ms Nonce Fast-Path: If transcript has not been modified since plan creation, skip retry sleeps immediately
      if (planCreatedAtMs > 0 && stat.mtimeMs < (planCreatedAtMs - 1000)) {
        return {
          ok: false,
          fastPathSkipped: true,
          reason: 'Transcript older than current plan creation timestamp (CLI/stdio invocation)'
        };
      }

      const fileSize = stat.size;
      const seekBytes = Math.min(65536, fileSize);
      const fd = fs.openSync(transcriptPath, fs.constants.O_RDONLY);
      fs.readSync(fd, seekBuf, 0, seekBytes, Math.max(0, fileSize - seekBytes));
      fs.closeSync(fd);

      const chunk = seekBuf.toString('utf-8', 0, seekBytes);
      const lines = chunk.split('\n');

      let nonceStepIndex = -1;
      let humanApprovalStepIndex = -1;
      let humanCommand = '';
      let latestUserStepIndex = -1;
      let latestUserContent = '';

      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;

        if (line.includes('"source":"USER_EXPLICIT"') || line.includes('"source": "USER_EXPLICIT"')) {
          try {
            const data = JSON.parse(line);
            const content = data.content || '';
            const sIdx = data.step_index !== undefined ? data.step_index : 999999;
            if (latestUserStepIndex === -1) {
              latestUserStepIndex = sIdx;
              latestUserContent = content;
            }
            if (humanApprovalStepIndex === -1 && approvalRegex.test(content)) {
              humanApprovalStepIndex = sIdx;
              humanCommand = content;
            }
          } catch (e) {}
        }

        if (planNonce && line.includes(planNonce)) {
          try {
            const data = JSON.parse(line);
            nonceStepIndex = data.step_index !== undefined ? data.step_index : 0;
          } catch (e) {
            nonceStepIndex = 1;
          }
        }
      }

      const requiredFloor = Math.max(nonceStepIndex, minWatermarkStep || 0);
      if (planNonce && nonceStepIndex !== -1 && humanApprovalStepIndex > requiredFloor) {
        return {
          ok: true,
          humanCommand,
          stepIndex: humanApprovalStepIndex,
          nonceStepIndex,
          latestUserStepIndex,
          latestUserContent
        };
      } else if (!planNonce && humanApprovalStepIndex > (minWatermarkStep || -1)) {
        return {
          ok: true,
          humanCommand,
          stepIndex: humanApprovalStepIndex,
          latestUserStepIndex,
          latestUserContent
        };
      }

      if (!chunk.endsWith('\n') && attempt < maxRetries - 1) {
        sleepMsNonSpinning(delays[attempt]);
        continue;
      }
    } catch (err) {
      if (attempt === maxRetries - 1) {
        return { ok: false, reason: err.message };
      }
    }

    if (attempt < maxRetries - 1) {
      sleepMsNonSpinning(delays[attempt]);
    }
  }

  return { ok: false, reason: 'Causal nonce or human approval turn not found in transcript tail' };
}

function verifyTranscriptDbErrorSignature(transcriptPath) {
  if (!transcriptPath) return { ok: false, reason: 'No transcript path available to verify DB error signature.' };
  const fullSibling = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  const candidatePath = fs.existsSync(fullSibling) ? fullSibling : transcriptPath;
  if (!fs.existsSync(candidatePath)) {
    return { ok: false, reason: `Transcript file not found: ${candidatePath}` };
  }
  try {
    const stat = fs.statSync(candidatePath);
    if (stat.size === 0) return { ok: false, reason: 'Transcript is empty.' };
    const tailSize = Math.min(stat.size, 65536);
    const buf = Buffer.alloc(tailSize);
    const fd = fs.openSync(candidatePath, 'r');
    try {
      fs.readSync(fd, buf, 0, tailSize, Math.max(0, stat.size - tailSize));
    } finally {
      try { fs.closeSync(fd); } catch (_) {}
    }
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
    let latestUserText = '';
    let sawJsonLine = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('{')) {
        sawJsonLine = true;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && (obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT')) {
            latestUserText = String(obj.content || obj.text || '');
            if (latestUserText) break;
          }
        } catch (_) {}
      }
    }
    if (!latestUserText && !sawJsonLine) {
      latestUserText = text;
    }
    const match = latestUserText.match(DB_ERROR_SIGNATURE_REGEX);
    if (!match) {
      return { ok: false, reason: 'Latest USER_INPUT does not contain a recognised database error signature.' };
    }
    return { ok: true, matchedSignature: match[0], sourceFile: path.basename(candidatePath) };
  } catch (err) {
    return { ok: false, reason: `Transcript read error: ${err.message}` };
  }
}

function stripTranscriptSettingsAndMetadata(raw) {
  const s = String(raw || '');
  const reqM = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqM) return reqM[1].trim();
  return s
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/(?:^|\r?\n)\s*The user changed setting\s+\\?`?Model Selection\\?`?\s+from\s+[^\r\n]+/gi, '')
    .trim();
}

function preferCompactTranscriptPath(transcriptPath) {
  if (!transcriptPath) return '';
  const isFull = /transcript_full\.jsonl$/i.test(transcriptPath);
  if (isFull) {
    const compactSibling = path.join(path.dirname(transcriptPath), 'transcript.jsonl');
    if (fs.existsSync(compactSibling)) return compactSibling;
  }
  if (fs.existsSync(transcriptPath)) return transcriptPath;
  const fullSibling = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  return fs.existsSync(fullSibling) ? fullSibling : transcriptPath;
}

function verifyExplicitNeonProfileIntent(transcriptPath, opts = {}) {
  if (opts && opts.allowStateCarryOver === true) {
    return { ok: true, matchedCommand: 'state_carry_over:neon_high', sourceFile: 'workspace_state' };
  }
  if (opts && opts.lastAuthorisedProfile === 'neon_high' && (opts.isReplan === true || opts.xplanRemediation === true || opts.isResumed === true)) {
    return { ok: true, matchedCommand: 'lineage_carry_over:neon_high', sourceFile: 'workspace_lineage' };
  }
  if (!transcriptPath) {
    if (opts && opts.parentTranscriptPath) {
      return verifyExplicitNeonProfileIntent(opts.parentTranscriptPath, { ...opts, parentTranscriptPath: null });
    }
    return { ok: false, reason: 'No transcript path available to verify explicit nplan / cplan neon intent.' };
  }
  // RFC-003 v3.7.0 (BS-04): Prefer compact transcript.jsonl and scan backwards up to 1 MB across active Stage 1 turns
  const candidatePath = preferCompactTranscriptPath(transcriptPath);
  if (!fs.existsSync(candidatePath)) {
    return { ok: false, reason: `Transcript file not found: ${candidatePath}` };
  }
  const isAskQuestionReply = (rawContent, userText) => {
    if (/ask_question|<USER_ANSWERS>|"answers"\s*:/i.test(rawContent)) return true;
    if (/^\s*(?:The user answered|Selected option|Answer(?:s)?\s*:|Q\d+:|Option\s+\d+)/i.test(userText)) return true;
    return false;
  };
  try {
    const stat = fs.statSync(candidatePath);
    if (stat.size === 0) return { ok: false, reason: 'Transcript is empty.' };
    const tailSize = Math.min(stat.size, 1024 * 1024);
    const buf = Buffer.alloc(tailSize);
    const fd = fs.openSync(candidatePath, 'r');
    try {
      fs.readSync(fd, buf, 0, tailSize, Math.max(0, stat.size - tailSize));
    } finally {
      try { fs.closeSync(fd); } catch (_) {}
    }
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
    let sawJsonLine = false;
    let sawAskQuestionBefore = false;
    let inspectedUserTurns = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('{')) {
        sawJsonLine = true;
        try {
          const obj = JSON.parse(trimmed);
          if (!obj) continue;
          if (obj.type === 'USER_SETTINGS_CHANGE') continue;
          // Stop scanning backwards at prior Stage 2 execution boundary or completed prior cplan cycle
          if (obj.type === 'PLANNER_RESPONSE' || obj.type === 'TOOL_RESULT') {
            if (/"name"\s*:\s*"ask_question"/.test(trimmed)) {
              sawAskQuestionBefore = true;
              continue;
            }
            if (inspectedUserTurns > 0 && (/"name"\s*:\s*"planning_cplan"/.test(trimmed) || /STAGE_2_EXECUTION/.test(trimmed))) {
              break;
            }
            continue;
          }
          if (obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT') {
            const rawContent = String(obj.content || obj.text || '');
            const userText = stripTranscriptSettingsAndMetadata(rawContent);
            if (!userText) continue;
            const match = userText.match(EXPLICIT_NEON_PROFILE_REGEX);
            if (match) {
              return { ok: true, matchedCommand: match[0], sourceFile: path.basename(candidatePath) };
            }
            // Skip ask_question replies and look back further in the active Stage 1 cycle
            if (isAskQuestionReply(rawContent, userText) || sawAskQuestionBefore) {
              sawAskQuestionBefore = false;
              inspectedUserTurns++;
              continue;
            }
            // Explicit non-neon cplan command overrides any older nplan
            if (/\bcplan\b/i.test(userText)) {
              return { ok: false, reason: 'Latest USER_INPUT requested default "cplan" (not "nplan" / "cplan neon").' };
            }
            inspectedUserTurns++;
            if (inspectedUserTurns >= 6) break;
          }
        } catch (_) {}
      }
    }
    if (!sawJsonLine) {
      const strippedPlain = stripTranscriptSettingsAndMetadata(text);
      const plainMatch = strippedPlain.match(EXPLICIT_NEON_PROFILE_REGEX);
      if (plainMatch) {
        return { ok: true, matchedCommand: plainMatch[0], sourceFile: path.basename(candidatePath) };
      }
    }
    if (opts && opts.parentTranscriptPath) {
      return verifyExplicitNeonProfileIntent(opts.parentTranscriptPath, { ...opts, parentTranscriptPath: null });
    }
    return { ok: false, reason: 'Latest active Stage 1 turns do not contain an explicit "nplan" or "cplan neon" opt-in directive.' };
  } catch (err) {
    return { ok: false, reason: `Transcript read error: ${err.message}` };
  }
}

function verifyQuickFixOperatorIntent(transcriptPath, actionSummary = '') {
  const summaryStr = String(actionSummary || '').trim();
  let latestUserText = '';
  let sourceFile = 'action_summary';

  if (transcriptPath) {
    const candidatePath = preferCompactTranscriptPath(transcriptPath);
    if (fs.existsSync(candidatePath)) {
      try {
        const stat = fs.statSync(candidatePath);
        if (stat.size > 0) {
          const tailSize = Math.min(stat.size, 262144);
          const buf = Buffer.alloc(tailSize);
          const fd = fs.openSync(candidatePath, 'r');
          try {
            fs.readSync(fd, buf, 0, tailSize, Math.max(0, stat.size - tailSize));
          } finally {
            try { fs.closeSync(fd); } catch (_) {}
          }
          const lines = buf.toString('utf8').split(/\r?\n/).filter(l => l.trim().length > 0);
          let sawJson = false;
          for (let i = lines.length - 1; i >= 0; i--) {
            const trimmed = lines[i].trim();
            if (trimmed.startsWith('{')) {
              sawJson = true;
              try {
                const obj = JSON.parse(trimmed);
                if (!obj || obj.type === 'USER_SETTINGS_CHANGE') continue;
                if (obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT') {
                  const stripped = stripTranscriptSettingsAndMetadata(String(obj.content || obj.text || ''));
                  if (stripped) {
                    latestUserText = stripped;
                    sourceFile = path.basename(candidatePath);
                    break;
                  }
                }
              } catch (_) {}
            }
          }
          if (!sawJson) {
            latestUserText = stripTranscriptSettingsAndMetadata(buf.toString('utf8'));
            sourceFile = path.basename(candidatePath);
          }
        }
      } catch (err) {
        return { ok: false, code: 'BLOCKED_BY_QUICK_FIX_INTENT', reason: `Transcript read error: ${err.message}` };
      }
    }
  }

  const probeText = latestUserText;
  if (!probeText) {
    return {
      ok: false,
      code: 'BLOCKED_BY_QUICK_FIX_INTENT',
      reason: 'No verified human transcript turn found for --fix fast-path. Supply transcript_path or author a Stage 1 cplan.'
    };
  }
  const questionProbe = probeText.replace(/https?:\/\/\S+/gi, '');
  if (QUICK_FIX_QUESTION_MARK_REGEX.test(questionProbe)) {
    return {
      ok: false,
      code: 'BLOCKED_BY_QUESTION_IN_FAST_PATH',
      reason: `Operator message contains a question mark ("${probeText.slice(0, 120)}"). Halt all mutations, answer the question first, and await an explicit command.`
    };
  }
  if (QUICK_FIX_PLAN_CMD_REGEX.test(probeText)) {
    return {
      ok: false,
      code: 'BLOCKED_BY_QUICK_FIX_INTENT',
      reason: `Operator message is a planning directive ("${probeText.slice(0, 100)}"), not a --fix fast-path instruction.`
    };
  }
  const hasLeadingFixFlag = QUICK_FIX_LEADING_FLAG_REGEX.test(probeText);
  const hasExplicitFixFlag = QUICK_FIX_EXPLICIT_FLAG_REGEX.test(probeText) && (hasLeadingFixFlag || !QUICK_FIX_TRAILING_CLI_LINE_REGEX.test(probeText));
  const hasNaturalFixImperative = !hasExplicitFixFlag && QUICK_FIX_NATURAL_FIX_REGEX.test(probeText);
  if (!hasExplicitFixFlag && !hasNaturalFixImperative) {
    return {
      ok: false,
      code: 'BLOCKED_BY_QUICK_FIX_INTENT',
      reason: `Operator prompt ("${probeText.slice(0, 100)}") does not include an explicit "--fix" (or "qfix" / "quick-fix" / anchored natural fix imperative) directive. Stay in Stage 1 discussion or author a cplan.`
    };
  }
  const combinedText = `${latestUserText}\n${summaryStr}`;
  const destructiveM = combinedText.match(QUICK_FIX_DESTRUCTIVE_REGEX);
  if (destructiveM) {
    return {
      ok: false,
      code: 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH',
      reason: `Catastrophic destructive operation ("${destructiveM[0].trim()}") is forbidden in quick_fix fast-path. Escalate to Stage 1 cplan.`
    };
  }
  const allowCommit = QUICK_FIX_USER_COMMIT_INTENT_REGEX.test(probeText);
  const allowGistApply = QUICK_FIX_USER_SYNC_INTENT_REGEX.test(probeText);
  if (QUICK_FIX_COMMIT_ACTION_REGEX.test(summaryStr) && !allowCommit) {
    return {
      ok: false,
      code: 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH',
      reason: 'Unsolicited svn commit is forbidden unless explicitly requested in the operator --fix prompt.'
    };
  }
  if (QUICK_FIX_GIST_APPLY_REGEX.test(summaryStr) && !allowGistApply) {
    return {
      ok: false,
      code: 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH',
      reason: 'Unsolicited --apply remote sync is forbidden unless explicitly requested in the operator --fix prompt.'
    };
  }
  return {
    ok: true,
    matchedIntent: hasNaturalFixImperative ? 'natural_fix_imperative' : 'explicit_fix_flag',
    isOperational: true,
    allowCommit,
    allowGistApply,
    operatorText: probeText.slice(0, 200),
    sourceFile
  };
}

function auditQuickFixDestructiveGuardrails(workspaceRoot, state, targetFiles = [], actionSummary = '', intentFlags = null) {
  const sumStr = String(actionSummary || '');
  const sumM = sumStr.match(QUICK_FIX_DESTRUCTIVE_REGEX);
  if (sumM) {
    return {
      ok: false,
      code: 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH',
      reason: `Catastrophic destructive operation ("${sumM[0].trim()}") detected in quick_fix summary. Escalate to Stage 1 cplan.`
    };
  }
  const allowCommit = Boolean((intentFlags && intentFlags.allowCommit) || (state && state.approval && state.approval.allow_commit));
  const allowGistApply = Boolean((intentFlags && intentFlags.allowGistApply) || (state && state.approval && state.approval.allow_gist_apply));
  if (QUICK_FIX_COMMIT_ACTION_REGEX.test(sumStr) && !allowCommit) {
    return {
      ok: false,
      code: 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH',
      reason: 'Unsolicited svn commit detected in quick_fix summary without explicit operator commit intent.'
    };
  }
  if (QUICK_FIX_GIST_APPLY_REGEX.test(sumStr) && !allowGistApply) {
    return {
      ok: false,
      code: 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH',
      reason: 'Unsolicited --apply remote sync detected in quick_fix summary without explicit operator sync intent.'
    };
  }
  const trackedSet = new Set();
  const s1Base = (state && state.step_file_baselines && state.step_file_baselines[1]) || {};
  Object.keys(s1Base).forEach(f => trackedSet.add(f));
  (Array.isArray(targetFiles) ? targetFiles : []).forEach(f => trackedSet.add(f));
  const files = Array.from(trackedSet).filter(Boolean);
  const sourceFiles = files.filter(f => !QUICK_FIX_MINIFIED_FILE_REGEX.test(f));
  if (sourceFiles.length > QUICK_FIX_MAX_SOURCE_FILES) {
    return {
      ok: false,
      code: 'BLOCKED_BY_QUICK_FIX_SCOPE',
      reason: `quick_fix fast-path touches ${sourceFiles.length} source files (> ${QUICK_FIX_MAX_SOURCE_FILES}-source-file ceiling: ${sourceFiles.join(', ')}). Escalate to Stage 1 cplan.`
    };
  }
  for (const rel of files) {
    const fullPath = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(workspaceRoot, rel);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
    const rawAuditText = /\.sql$/i.test(fullPath) ? getTargetSqlAuditText(workspaceRoot, fullPath) : '';
    if (!rawAuditText) continue;
    const cleanedSql = rawAuditText.replace(/--[^\r\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    const dm = cleanedSql.match(QUICK_FIX_DESTRUCTIVE_REGEX);
    if (dm) {
      return {
        ok: false,
        code: 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH',
        reason: `Destructive SQL statement ("${dm[0].trim()}") detected in "${rel}". Escalate to Stage 1 cplan.`
      };
    }
  }
  return { ok: true, files };
}

function formatOperatorOptionsFooter(opts = {}) {
  const stage = String(opts.stage || 'STAGE_1_DISCUSSION').toUpperCase();
  const effBytes = Number(opts.effectiveBytes || 0);
  const needsMigrate = effBytes >= HEAVY_HYDROGEN_UPSHIFT_BYTES;
  const effKb = Math.round(effBytes / 1024);
  const projectName = opts.workspaceRoot ? (path.basename(path.resolve(opts.workspaceRoot)) || String(opts.workspaceRoot)) : 'workspace';
  const activeModel = opts.activeModel || 'current';
  const targetModel = opts.targetModel || 'Gemini 4 Neon (High)';
  const phase = String(opts.workflowPhase || (
    opts.isFailed ? 'STEP_FAILED'
      : opts.isRolledBack ? 'ROLLED_BACK'
        : opts.isCrossFamilyPause ? 'CROSS_FAMILY_PAUSE'
          : (opts.isPostSprint || opts.isQuickFix) ? (opts.xplanGate === 'RUN_XPLAN' ? 'AWAITING_XPLAN' : 'XPLAN_PASSED')
            : stage === 'AWAITING_APPROVAL' ? (opts.ccplanPassed ? 'CCPLAN_PASSED' : 'PLAN_LOCKED')
              : 'DISCUSSION'
  )).toUpperCase();

  const items = [];
  let recommended = '';
  let alternatives = '';
  let doNotRun = '';

  if (stage === 'AWAITING_APPROVAL' || phase === 'PLAN_LOCKED' || phase === 'CCPLAN_PASSED') {
    if (phase === 'CCPLAN_PASSED') {
      if (opts.handoffMigrate || needsMigrate) {
        recommended = `1. Type /migrate (${effKb} KB context) -> 2. Open fresh chat, switch Model Selection to "${targetModel}", type /resume -> 3. Type "sprint" to execute all steps.`;
        items.push('/migrate -> switch -> /resume + sprint', 'sprint / go all', 'go <N>', 'go');
      } else if (activeModel !== 'current' && targetModel && activeModel.toLowerCase() !== targetModel.toLowerCase()) {
        recommended = `1. Switch Model Selection to "${targetModel}" -> 2. Type "sprint" to execute all verified steps.`;
        items.push(`switch -> ${targetModel} + sprint`, 'go <N>', 'go');
      } else {
        recommended = `1. Stay on "${targetModel}" -> 2. Type "sprint" to execute all verified steps.`;
        items.push('sprint / go all', 'go <N>', 'go');
      }
      alternatives = 'go 1 (run 1 step then pause) | go <N> (bounded sprint)';
      doNotRun = 'Do not run /xplan yet; nothing has been executed. Do not commit or sync Gists mid-job.';
    } else {
      recommended = '1. Stay on "Gemini 4 Neon (High)" -> 2. Type "/ccplan" to audit the blueprint before execution.';
      items.push('ccplan (recommended)');
      if (opts.handoffMigrate) items.push(`/migrate -> ${targetModel} -> /resume + sprint`);
      items.push('sprint / go all', 'go <N>', 'go');
      if (needsMigrate && !opts.handoffMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
      alternatives = opts.handoffMigrate
        ? `Skip audit: /migrate -> switch to "${targetModel}" -> /resume + sprint | Or direct: sprint / go 1`
        : `Skip audit: switch to "${targetModel}" (if different) and type sprint or go 1`;
      doNotRun = 'Do not run /xplan yet; execution has not started. Do not commit or sync Gists mid-job.';
    }
  } else if (opts.isFailed || phase === 'STEP_FAILED') {
    const k = opts.stepNum || 1;
    recommended = `1. Review failure diagnostics for Step ${k} -> 2. Fix root cause and type "go" to retry Step ${k}, or roll back via planning_step_rollback(step: ${k}).`;
    items.push(`retry Step ${k} (go)`, `planning_step_rollback(step: ${k})`, 'revise plan (cplan/nplan)');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    alternatives = `planning_step_rollback(step: ${k}) | cplan / nplan (revise blueprint)`;
    doNotRun = 'Do not run /xplan or commit while a step is failed.';
  } else if (opts.isRolledBack || phase === 'ROLLED_BACK') {
    const k = opts.stepNum || 1;
    recommended = `1. Verify Step ${k} prerequisites -> 2. Type "go" to re-run Step ${k} or revise via cplan/nplan.`;
    items.push(`re-run Step ${k} (go)`, 'revise plan (cplan/nplan)');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    alternatives = 'cplan / nplan (revise blueprint)';
    doNotRun = 'Do not run /xplan before re-executing rolled-back steps.';
  } else if (opts.isCrossFamilyPause || phase === 'CROSS_FAMILY_PAUSE') {
    const nextDd = opts.nextDropdown || targetModel;
    recommended = `1. Switch Model Selection to "${nextDd}" -> 2. Type "sprint" (or "go") to continue.`;
    items.push(`switch -> ${nextDd} + sprint`, 'go');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    alternatives = 'go 1 (step-by-step) | /migrate (if context is heavy)';
    doNotRun = 'Do not run /xplan or /ccplan mid-sprint.';
  } else if (phase === 'XPLAN_REMEDIATE') {
    recommended = '1. Stay on "Gemini 4 Neon (High)" -> 2. Author and lock the remediation blueprint via cplan / nplan, then audit with /ccplan.';
    items.push('cplan', 'nplan', 'svn diff');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    alternatives = 'svn diff (inspect failing changes before replanning)';
    doNotRun = 'Do not commit or sync Gists until P0/P1 findings are remediated and /xplan passes.';
  } else if (opts.isPostSprint || opts.isQuickFix || phase === 'AWAITING_XPLAN' || phase === 'XPLAN_PASSED') {
    if (opts.xplanGate === 'RUN_XPLAN' || phase === 'AWAITING_XPLAN') {
      recommended = '1. Type "/xplan" to run the diff-scoped post-sprint audit.';
      items.push('xplan (recommended)');
      if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
      items.push('svn diff');
      alternatives = 'svn diff (inspect changes before auditing)';
      doNotRun = 'Do not run /ccplan, svn commit, or sync_all_gists.js before /xplan finishes.';
    } else {
      const resetPrefix = activeModel !== 'current' && !/neon/i.test(activeModel)
        ? '1. Switch Model Selection to "Gemini 4 Neon (High)" -> 2. '
        : '1. ';
      recommended = `${resetPrefix}Describe the next task in discussion or review working-copy changes with "svn diff".`;
      if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
      items.push('next task (discussion)', 'svn diff');
      alternatives = needsMigrate ? '/migrate (recommended before next large task) | svn diff' : 'svn diff (inspect uncommitted working copy)';
      doNotRun = 'Commit and Gist sync remain held until the whole job is finished and you explicitly instruct.';
    }
  } else if (opts.hasRemainingSteps) {
    recommended = `1. Review completed step output -> 2. Type "go" (1 step), "go <N>", or "sprint" to continue remaining steps.`;
    items.push('go', 'go <N>', 'sprint / go all');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    alternatives = 'cplan / nplan (amend remaining steps)';
    doNotRun = 'Do not run /xplan until remaining sprint steps finish.';
  } else {
    recommended = '1. Stay on "Gemini 4 Neon (High)" -> 2. Continue discussion or type "cplan" / "nplan" when ready to lock a blueprint.';
    items.push('cplan', 'nplan', 'continue discussion');
    if (needsMigrate) items.push(`/migrate (${effKb}KB>=160KB)`);
    alternatives = 'svn diff (review uncommitted changes)';
    doNotRun = 'Do not run /ccplan, sprint, go, or /xplan until a blueprint is locked.';
  }

  const extras = [];
  if (opts.waveNextBanner && String(opts.waveNextBanner).trim()) {
    extras.push(String(opts.waveNextBanner).trim());
  }
  if (opts.runnersLine && String(opts.runnersLine).trim()) {
    extras.push(String(opts.runnersLine).trim());
  }
  if (opts.archiveNotice && String(opts.archiveNotice).trim()) {
    extras.push(String(opts.archiveNotice).trim());
  }
  if (opts.consequenceHint && String(opts.consequenceHint).trim()) {
    extras.push(String(opts.consequenceHint).trim());
  }
  const extraBlock = extras.length > 0 ? `\n${extras.join('\n')}` : '';

  if (opts.compact) {
    return `\n[NEXT_STEP_GUIDE | Project: ${projectName} | Phase: ${phase} | Model: ${activeModel} -> ${targetModel} | Context: ${effKb}KB]\n- RECOMMENDED: ${recommended}${extraBlock}\n[OPERATOR_OPTIONS: ${items.join(' | ')}]`;
  }

  return `\n[NEXT_STEP_GUIDE | Project: ${projectName} | Phase: ${phase} | Model: ${activeModel} -> ${targetModel} | Context: ${effKb}KB]\n- RECOMMENDED: ${recommended}\n- ALTERNATIVES: ${alternatives}\n- DO_NOT_RUN: ${doNotRun}${extraBlock}\n[OPERATOR_OPTIONS: ${items.join(' | ')}]`;
}

function getTargetSqlAuditText(workspaceRoot, fullPath) {
  try {
    const vcsRoot = findVcsRootUpwards(workspaceRoot);
    if (vcsRoot && fs.existsSync(path.join(vcsRoot, '.svn'))) {
      const diffOut = execSync(`svn diff "${fullPath}"`, { cwd: vcsRoot, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }).toString('utf8');
      const addedLines = diffOut
        .split(/\r?\n/)
        .filter(l => l.startsWith('+') && !l.startsWith('+++'))
        .map(l => l.slice(1))
        .join('\n');
      if (addedLines.trim().length > 0) return addedLines;
    }
  } catch (_) {}
  try {
    return fs.readFileSync(fullPath, 'utf8');
  } catch (_) {
    return '';
  }
}

function auditDbHotfixDiffGuardrails(workspaceRoot, state, explicitFiles = []) {
  const trackedSet = new Set();
  const s1Base = (state && state.step_file_baselines && state.step_file_baselines[1]) || {};
  Object.keys(s1Base).forEach(f => trackedSet.add(f));
  const brFiles = (state && state.blast_radius && Array.isArray(state.blast_radius.affected_files)) ? state.blast_radius.affected_files : [];
  brFiles.forEach(f => trackedSet.add(f));
  (Array.isArray(explicitFiles) ? explicitFiles : []).forEach(f => trackedSet.add(f));
  const files = Array.from(trackedSet).filter(Boolean);
  if (files.length > 3) {
    return {
      ok: false,
      code: 'BLOCKED_BY_HOTFIX_SCOPE_EXCEEDED',
      reason: `DB hotfix fast-path touches ${files.length} files (> 3-file ceiling: ${files.join(', ')}). Escalate to Stage 1 cplan.`
    };
  }
  const warnings = [];
  let hasSqlChange = false;
  let hasCsChange = false;
  for (const rel of files) {
    const fullPath = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(workspaceRoot, rel);
    if (!fs.existsSync(fullPath)) continue;
    if (/\.cs(?:proj)?$/i.test(fullPath)) hasCsChange = true;
    if (!/\.sql$/i.test(fullPath)) continue;
    hasSqlChange = true;
    const rawSql = getTargetSqlAuditText(workspaceRoot, fullPath);
    const cleanedSql = rawSql.replace(/--[^\r\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    const destructiveM = cleanedSql.match(/\b(?:DROP\s+TABLE|TRUNCATE\s+TABLE)\s+(?:IF\s+EXISTS\s+)?(?!#|@)([^\s;,(]+)/i);
    if (destructiveM) {
      return {
        ok: false,
        code: 'BLOCKED_BY_DESTRUCTIVE_DB_HOTFIX',
        reason: `Destructive SQL statement detected in "${rel}" (${destructiveM[0]}). Escalate to Stage 1 cplan.`
      };
    }
    if (/\bALTER\s+TABLE\s+[^\s;]+\s+DROP\s+COLUMN\b/i.test(cleanedSql)) {
      return {
        ok: false,
        code: 'BLOCKED_BY_DESTRUCTIVE_DB_HOTFIX',
        reason: `Destructive ALTER TABLE DROP COLUMN detected in "${rel}". Escalate to Stage 1 cplan.`
      };
    }
    if (/\bALTER\s+TABLE\s+[^\s;]+\s+ADD\b/i.test(cleanedSql) && !/\bGO\b/im.test(cleanedSql) && !/\bsp_executesql\b/i.test(cleanedSql)) {
      warnings.push(`Same-batch ALTER TABLE ADD in "${rel}" lacks GO / sp_executesql separation (risk of Msg 207).`);
    }
    if (/\bCONSTRAINT\s+(?:DF__|UQ__|FK__|PK__)/i.test(cleanedSql)) {
      warnings.push(`Hardcoded system-generated constraint name (DF__/UQ__) detected in "${rel}" - prefer dynamic sys.default_constraints / sys.key_constraints lookup.`);
    }
    if (/\bCOLLATE\s+(?!DATABASE_DEFAULT\b|Latin1_General_CI_AS\b)[A-Za-z0-9_]+/i.test(cleanedSql)) {
      warnings.push(`Non-default regional COLLATE clause detected in "${rel}" - prefer COLLATE DATABASE_DEFAULT.`);
    }
  }
  return { ok: true, files, warnings, hasSqlChange, hasCsChange };
}

function detectStage1PlannerResearchClone(transcriptPath, telemetry = null) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { detected: false, count: 0, warning: '' };
  }
  const tel = telemetry || detectModelTelemetryFromTranscript(transcriptPath);
  if (!tel || (!tel.isNeon && !tel.isCarbon && !tel.isClaudeOpus)) {
    return { detected: false, count: 0, warning: '' };
  }
  let count = 0;
  try {
    const stat = fs.statSync(transcriptPath);
    if (stat.size === 0) return { detected: false, count: 0, warning: '' };
    const scanSize = Math.min(stat.size, 524288);
    const buf = Buffer.allocUnsafe(scanSize);
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      fs.readSync(fd, buf, 0, scanSize, Math.max(0, stat.size - scanSize));
    } finally {
      try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
    }
    const text = buf.toString('utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.includes('invoke_subagent')) continue;
      let parsedOk = false;
      if (line.startsWith('{')) {
        try {
          const obj = JSON.parse(line);
          parsedOk = true;
          const calls = Array.isArray(obj.tool_calls)
            ? obj.tool_calls
            : (obj.name === 'invoke_subagent' ? [obj] : []);
          for (const tc of calls) {
            const fnName = String((tc && (tc.name || (tc.function && tc.function.name))) || '').trim();
            if (fnName !== 'invoke_subagent') continue;
            let tcArgs = tc.args || tc.arguments || (tc.function && tc.function.arguments) || {};
            if (typeof tcArgs === 'string') {
              try { tcArgs = JSON.parse(tcArgs); } catch (argErr) { void argErr; tcArgs = {}; }
            }
            const typeName = String((tcArgs && (tcArgs.TypeName || tcArgs.typeName || tcArgs.type_name)) || '').trim().toLowerCase();
            if (typeName !== 'research') continue;
            const modelVal = tcArgs.Model !== undefined ? tcArgs.Model : tcArgs.model;
            const modelStr = modelVal === undefined || modelVal === null ? '' : String(modelVal).trim().toLowerCase();
            if (modelStr === '' || modelStr === 'inherit') {
              count++;
            }
          }
        } catch (parseErr) {
          void parseErr;
          parsedOk = false;
        }
      }
      if (!parsedOk && /"TypeName"\s*:\s*"research"/i.test(line)) {
        const m = line.match(/"Model"\s*:\s*"([^"]*)"/i);
        if (!m || !m[1].trim() || /^inherit$/i.test(m[1].trim())) {
          count++;
        }
      }
    }
  } catch (readErr) {
    void readErr;
    return { detected: false, count: 0, warning: '' };
  }
  if (count === 0) {
    return { detected: false, count: 0, warning: '' };
  }
  return {
    detected: true,
    count,
    warning: `[STAGE_1_PLANNER_SUBAGENT_WARNING]: Detected ${count} Stage 1 invoke_subagent(TypeName: "research", Model: "inherit"|omitted) spawn(s) on ${tel.rawLabel || 'Neon'}. Each call clones the parent planner model and risks hanging or quota drain; prefer synchronous in-process MCP reconnaissance (workbench_fast_search, workbench_find_files, workbench_extract_signatures, workbench_get_symbol_body, sql_get_schema) + bounded read_file(StartLine, EndLine) slices.`
  };
}

function buildStage1TelemetryAlerts(state, args, workspaceRoot) {
  const liveTPath = resolveLiveOrExplicitTranscript(args, workspaceRoot, state && state.plan && state.plan.plan_path);
  if (!liveTPath) return '';
  const bloat = scanTranscriptBloatTelemetry(liveTPath);
  const tel = detectModelTelemetryFromTranscript(liveTPath);
  const notices = [];
  if (state.stage === 'STAGE_1_DISCUSSION' && tel && tel.isHydrogen) {
    notices.push(`[STAGE_1_WRONG_MODEL_ADVISORY]: Active model is "${tel.rawLabel || 'Gemini 4 Hydrogen'}" in STAGE_1_DISCUSSION. Switch Model Selection to "Gemini 4 Neon (High)" for Stage 1 architecture discussion and cplan/nplan.`);
  }
  if (state.stage !== 'STAGE_2_EXECUTION' && (bloat.parentReadFileCalls >= STAGE1_READ_SENTRY_LIMIT || bloat.effectiveBytes >= BLOAT_THRESHOLD_BYTES)) {
    notices.push(`[STAGE_1_READ_SENTRY_ALERT]: Parent Stage 1 context has accumulated ${bloat.parentReadFileCalls} read_file call(s) and ${Math.round(bloat.effectiveBytes / 1024)} KB transcript volume. Offload multi-file reconnaissance (>4 files / >12 slices) to synchronous in-process MCP tools (workbench_fast_search, workbench_find_files, workbench_extract_signatures, workbench_get_symbol_body, sql_get_schema) + bounded read_file(StartLine, EndLine) slices (< 15 reads).`);
  }
  if (state.stage !== 'STAGE_2_EXECUTION' && tel.isNeon && bloat.plannerTurns > NEON_SNIPER_TURN_LIMIT) {
    notices.push(`[NEON_STAGE1_HYGIENE_ADVISORY]: ${tel.rawLabel || 'Gemini 4 Neon'} has accumulated ${bloat.plannerTurns} Stage 1 turns (> ${NEON_SNIPER_TURN_LIMIT}). Run "cplan" (then switch to Gemini 4 Hydrogen for execution steps) or "/migrate" to preserve clean KV-cache headroom.`);
  }
  if (state.stage !== 'STAGE_2_EXECUTION') {
    const cloneWarn = detectStage1PlannerResearchClone(liveTPath, tel);
    if (cloneWarn.detected) {
      notices.push(cloneWarn.warning);
    }
  }
  return notices.length > 0 ? '\n' + notices.join('\n') : '';
}

function hasDisallowedStage2SubagentCall(tText, parentTelemetry = null, lastApprovalStepIndex = -1) {
  const allowInherit = Boolean(parentTelemetry && (parentTelemetry.isHydrogen || parentTelemetry.isNeon));
  // RFC-003 v3.3.0: Ban non-browser flash/flash_lite/pro/neon/carbon/argon in Stage 2; inspect strictly steps after lastApprovalStepIndex
  const disallowedModelRx = allowInherit ? /^(?:flash(?:_lite)?|pro|neon|carbon|argon)\b/i : /^(?:inherit|flash(?:_lite)?|pro|neon|carbon|argon)\b/i;
  for (const rawLine of String(tText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('invoke_subagent')) continue;
    let parsedOk = false;
    if (line.startsWith('{')) {
      try {
        const obj = JSON.parse(line);
        parsedOk = true;
        if (typeof lastApprovalStepIndex === 'number' && lastApprovalStepIndex >= 0 && typeof obj.step_index === 'number' && obj.step_index <= lastApprovalStepIndex) {
          continue;
        }
        const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : (obj.name === 'invoke_subagent' ? [obj] : []);
        for (const tc of calls) {
          const fnName = tc.name || (tc.function && tc.function.name) || '';
          if (fnName !== 'invoke_subagent') continue;
          let tcArgs = tc.args || tc.arguments || (tc.function && tc.function.arguments) || {};
          if (typeof tcArgs === 'string') {
            try { tcArgs = JSON.parse(tcArgs); } catch (_) { tcArgs = {}; }
          }
          const typeName = String(tcArgs.TypeName || tcArgs.typeName || tcArgs.type_name || '').trim().toLowerCase();
          if (typeName === 'browser') continue;
          const modelVal = tcArgs.Model !== undefined ? tcArgs.Model : tcArgs.model;
          if (modelVal === undefined || modelVal === null || String(modelVal).trim() === '') {
            if (!allowInherit) return true;
            continue;
          }
          if (disallowedModelRx.test(String(modelVal).trim())) {
            return true;
          }
        }
      } catch (_) {
        parsedOk = false;
      }
    }
    if (!parsedOk) {
      if (/"TypeName"\s*:\s*"browser"/i.test(line)) continue;
      const m = line.match(/"invoke_subagent"[\s\S]{0,300}?"Model"\s*:\s*"([^"]*)"/i);
      if (!m) {
        if (!allowInherit) return true;
      } else if (disallowedModelRx.test(m[1].trim())) {
        return true;
      }
    }
  }
  return false;
}

function isSvnOnlyWorkspace(wsRoot) {
  if (!wsRoot || typeof wsRoot !== 'string') return false;
  try {
    const resolved = path.resolve(wsRoot);
    const vcsRoot = findVcsRootUpwards(resolved) || resolved;
    if (!fs.existsSync(vcsRoot)) return false;
    const hasSvn = fs.existsSync(path.join(vcsRoot, '.svn')) || fs.existsSync(path.join(resolved, '.svn'));
    const hasGit = fs.existsSync(path.join(vcsRoot, '.git')) || fs.existsSync(path.join(resolved, '.git'));
    return Boolean(hasSvn && !hasGit);
  } catch (_) {
    return false;
  }
}

function hasDisallowedSvnSwarmOrWorktreeCall(tText, lastApprovalStepIndex = -1, stage2UnlockedAt = null) {
  const stage2UnlockedAtMs = stage2UnlockedAt ? Date.parse(stage2UnlockedAt) : 0;
  for (const rawLine of String(tText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    if (!line.includes('PLANNER_RESPONSE') || (!line.includes('swarm') && !line.includes('invoke_subagent'))) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!obj || obj.type !== 'PLANNER_RESPONSE') continue;
    if (typeof lastApprovalStepIndex === 'number' && lastApprovalStepIndex >= 0 && typeof obj.step_index === 'number' && obj.step_index <= lastApprovalStepIndex) {
      continue;
    }
    if (Number.isFinite(stage2UnlockedAtMs) && stage2UnlockedAtMs > 0 && obj.created_at) {
      const evMs = Date.parse(obj.created_at);
      if (Number.isFinite(evMs) && evMs < stage2UnlockedAtMs) continue;
    }
    const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    for (const tc of calls) {
      const fnName = String((tc && (tc.name || (tc.function && tc.function.name))) || '').trim();
      if (fnName !== 'swarm' && fnName !== 'invoke_subagent') continue;
      let tcArgs = tc.args || tc.arguments || (tc.function && tc.function.arguments) || {};
      if (typeof tcArgs === 'string') {
        try { tcArgs = JSON.parse(tcArgs); } catch (_) { tcArgs = {}; }
      }
      if (!tcArgs || typeof tcArgs !== 'object') tcArgs = {};
      if (fnName === 'swarm') {
        const actionVal = String(tcArgs.action || '').trim().toLowerCase();
        if (actionVal === 'add') {
          return { blocked: true, tool: 'swarm', detail: 'action: "add"' };
        }
      } else if (fnName === 'invoke_subagent') {
        const wsMode = String(tcArgs.Workspace || tcArgs.workspace || '').trim().toLowerCase();
        if (wsMode === 'share' || wsMode === 'branch') {
          return { blocked: true, tool: 'invoke_subagent', detail: `Workspace: "${wsMode}"` };
        }
      }
    }
  }
  return { blocked: false, tool: null, detail: null };
}

module.exports = {
  CROSS_MODEL_HANDOFF_BYTES,
  scanModelSelectionInChunk,
  MODEL_TELEMETRY_CACHE,
  buildModelTelemetryFromLabel,
  detectModelTelemetryFromTranscript,
  detectActiveModelFromTranscript,
  extractConversationIdFromBrainPath,
  resolveIncomingConversationId,
  isConversationLineageHandoff,
  isTrustedTranscriptPath,
  resolveLiveOrExplicitTranscript,
  scanTranscriptBloatTelemetry,
  classifyStepModelTier,
  buildModelPhases,
  analyzeModelPhaseTransitions,
  evaluatePlannerModelCompatibility,
  evaluateStepModelCompatibility,
  formatFlightDeckHud,
  APPROVAL_COMMAND_REGEX,
  REVERSE_SEEK_BUFFER,
  verifyCausalNonceInTranscript,
  verifyTranscriptDbErrorSignature,
  stripTranscriptSettingsAndMetadata,
  preferCompactTranscriptPath,
  verifyExplicitNeonProfileIntent,
  verifyQuickFixOperatorIntent,
  auditQuickFixDestructiveGuardrails,
  formatOperatorOptionsFooter,
  getTargetSqlAuditText,
  auditDbHotfixDiffGuardrails,
  detectStage1PlannerResearchClone,
  buildStage1TelemetryAlerts,
  hasDisallowedStage2SubagentCall,
  isSvnOnlyWorkspace,
  hasDisallowedSvnSwarmOrWorktreeCall
};
