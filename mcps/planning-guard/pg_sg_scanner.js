/**
 * planning-guard v7.0.1 - L0 Unified Delta Transcript Scanner (pg_sg_scanner.js)
 * Architecture: Acyclic L0 module (strictly Node builtins only, <=360L)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');

const CHUNK_BYTES = 65536;
const HEAD_SIG_BYTES = 256;
const MAX_DELTA_SAMPLES = 12;
const TTL_PAUSE_MS = 300000;
const MODEL_SELECTION_RX = /changed setting\s+\\?`?Model Selection\\?`?\s+from\s+[^\n\r`]+?\s+to\s+([^<\n\r`\\]+?)(?:\.\s+No need|\.\s+If reporting|\.\s*$|\r|\n|<|\\n|`|$)/gi;
const EOF_ERR_RE = /(?:streamGenerateContent[^\r\n]*EOF|stream reading error:\s*unexpected EOF|wsarecv[^\r\n]*forcibly closed|forcibly closed by the remote host)/i;
const READ_FILE_RX = /"name"\s*:\s*"read_file"/g;
const scannerCache = new Map();

function classifyModelSelectionLabel(rawLabel) {
  if (!rawLabel || typeof rawLabel !== 'string') return 'UNK';
  const s = rawLabel.trim().toLowerCase();
  const isXHigh = /(?:^|[\s(-])(?:xhigh|extra(?:[\s-]+high)?)(?:$|[\s)-])/.test(s);
  const isLow = /(?:^|[\s(-])low(?:$|[\s)-])/.test(s);
  const isMed = /(?:^|[\s(-])(?:medium|med)(?:$|[\s)-])/.test(s);
  if (isLow) return 'RET';
  if (/\bcarbon\b/i.test(s)) return isMed ? 'C4M' : 'C4H';
  if (isMed || /\b(?:argon|flash|claude|opus|sonnet|2\.5|gpt-oss|pro|ultra|hydrogen)\b/i.test(s)) return 'RET';
  if (/\bneon\b/i.test(s)) return isXHigh ? 'N4X' : 'N4H';
  if (/\bhelium\b/i.test(s)) return isXHigh ? 'HE4X' : 'HE4H';
  return 'UNK';
}

function extractModelSelectionFromText(text) {
  if (!text || typeof text !== 'string') return null;
  MODEL_SELECTION_RX.lastIndex = 0;
  let lastRaw = null;
  let m;
  while ((m = MODEL_SELECTION_RX.exec(text)) !== null) {
    if (m[1]) lastRaw = m[1].trim().replace(/\.$/, '');
  }
  return lastRaw;
}

function extractPlannerUsage(trimmed, tokHead, lineLen, isPlannerResponse) {
  let inTok = null; let crTok = null; let outTok = null; let plannerModel = null; let createdAtMs = null;
  const parseSlice = (slice, allowModel) => {
    const mIn = slice.match(/(?:^|[,{])\s*"input_tokens"\s*:\s*(\d+)/);
    const mCr = slice.match(/(?:^|[,{])\s*"cache_read_tokens"\s*:\s*(\d+)/);
    const mOut = allowModel ? slice.match(/(?:^|[,{])\s*"output_tokens"\s*:\s*(\d+)/) : null;
    const mMod = allowModel ? slice.match(/(?:^|[,{])\s*"model"\s*:\s*"([^"\\]{1,128})"/) : null;
    const mTs = allowModel ? slice.match(/(?:^|[,{])\s*"(?:created_at|createdAt)"\s*:\s*"([^"\\]{10,40})"/) : null;
    if (inTok === null && mIn) inTok = parseInt(mIn[1], 10);
    if (crTok === null && mCr) crTok = parseInt(mCr[1], 10);
    if (outTok === null && mOut) outTok = parseInt(mOut[1], 10);
    if (!plannerModel && mMod && mMod[1]) plannerModel = mMod[1].trim();
    if (createdAtMs === null && mTs && mTs[1]) {
      const ts = Date.parse(mTs[1].trim());
      if (Number.isFinite(ts)) createdAtMs = ts;
    }
  };
  parseSlice(tokHead, isPlannerResponse);
  if ((inTok === null || crTok === null || outTok === null || (isPlannerResponse && !plannerModel)) && isPlannerResponse && lineLen > 400) {
    const tokTail = trimmed.substring(Math.max(400, lineLen - 256));
    if (tokTail.indexOf('"content"') === -1 && tokTail.indexOf('"thinking"') === -1) parseSlice(tokTail, true);
  }
  const modelSignal = plannerModel ? { source: 'PLANNER_MODEL', rawLabel: plannerModel, tierCode: classifyModelSelectionLabel(plannerModel) } : null;
  const promptTokens = (inTok !== null || crTok !== null) ? ((inTok || 0) + (crTok || 0)) : null;
  const tokenUsage = (isPlannerResponse && (inTok !== null || crTok !== null || outTok !== null))
    ? { inputTokens: inTok, cacheReadTokens: crTok, outputTokens: outTok, model: plannerModel, createdAtMs, isPlannerUsage: true }
    : null;
  return { modelSignal, promptTokens, tokenUsage };
}

function scanLineTokens(line, onToken) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return;
  const lineLen = trimmed.length;
  const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
  const tokHead = trimmed.substring(0, 400);
  const head = trimmed.substring(0, 256);
  const isSystem = head.indexOf('"source":"SYSTEM"') !== -1 || head.indexOf('"source": "SYSTEM"') !== -1;
  const isModel = head.indexOf('"source":"MODEL"') !== -1 || head.indexOf('"source": "MODEL"') !== -1;
  const isPlannerResponse = tokHead.indexOf('"type":"PLANNER_RESPONSE"') !== -1 || tokHead.indexOf('"type": "PLANNER_RESPONSE"') !== -1;
  const isGeneric = tokHead.indexOf('"type":"GENERIC"') !== -1 || tokHead.indexOf('"type": "GENERIC"') !== -1;
  const isUserInput = !isModel && !isPlannerResponse && (
    head.indexOf('"source":"USER_EXPLICIT"') !== -1 || head.indexOf('"source": "USER_EXPLICIT"') !== -1 ||
    head.indexOf('"type":"USER_INPUT"') !== -1 || head.indexOf('"type": "USER_INPUT"') !== -1
  );
  const sm = head.match(/"step_index"\s*:\s*(\d+)/);
  const stepIndex = sm ? parseInt(sm[1], 10) : null;

  let modelSignal = null;
  if (isUserInput && trimmed.indexOf('Model Selection') !== -1) {
    const msIdx = trimmed.indexOf('Model Selection');
    const uiRaw = extractModelSelectionFromText(trimmed.slice(Math.max(0, msIdx - 80), msIdx + 512));
    if (uiRaw) modelSignal = { source: 'USER_SELECTION', rawLabel: uiRaw, tierCode: classifyModelSelectionLabel(uiRaw) };
  }

  let promptTokens = null;
  let tokenUsage = null;
  const isCheckpointHeader = isSystem && (tokHead.indexOf('"type":"CHECKPOINT"') !== -1 || tokHead.indexOf('"type": "CHECKPOINT"') !== -1);
  if (!isGeneric && (isPlannerResponse || isCheckpointHeader)) {
    const parsed = extractPlannerUsage(trimmed, tokHead, lineLen, isPlannerResponse);
    promptTokens = parsed.promptTokens;
    tokenUsage = parsed.tokenUsage;
    if (parsed.modelSignal) modelSignal = parsed.modelSignal;
  }

  const isErrorMessage = tokHead.indexOf('"type":"ERROR_MESSAGE"') !== -1 || tokHead.indexOf('"type": "ERROR_MESSAGE"') !== -1;
  const isPlannerError = isPlannerResponse && (/"status"\s*:\s*"ERROR"/i.test(tokHead) || (lineLen > 400 && /"status"\s*:\s*"ERROR"/i.test(trimmed.substring(Math.max(0, lineLen - 512)))));
  let eofSignal = false;
  if (isErrorMessage || isPlannerError) {
    const eofSlice = lineLen > 8192 ? (trimmed.substring(0, 4096) + trimmed.substring(lineLen - 4096)) : trimmed;
    eofSignal = EOF_ERR_RE.test(eofSlice);
  }
  if (lineLen > 65536 && !isModel && !isPlannerResponse && !isSystem && !isUserInput) {
    onToken('', false, false, 0, false, stepIndex, promptTokens, lineBytes, tokenUsage, modelSignal, eofSignal, isPlannerResponse, isPlannerError, 0);
    return;
  }

  const isTruncated = trimmed.indexOf('"truncated_fields":') !== -1 && trimmed.indexOf('"truncated_fields":[]') === -1;
  const isCompression = isSystem && (
    head.indexOf('"type":"CHECKPOINT"') !== -1 || head.indexOf('"type": "CHECKPOINT"') !== -1 ||
    head.indexOf('"type":"CONTEXT_SUMMARY"') !== -1 || head.indexOf('"type": "CONTEXT_SUMMARY"') !== -1 ||
    trimmed.indexOf('<CONTEXT_SUMMARY>') !== -1 || trimmed.indexOf('{{ CHECKPOINT') !== -1 ||
    trimmed.indexOf('# Resuming from a compaction') !== -1
  );
  const isPrefixCleared = isSystem && (trimmed.indexOf('cleared a prefix') !== -1 || trimmed.indexOf('The server cleared a prefix') !== -1);

  let toolBytes = 0;
  let readFileCalls = 0;
  if (isModel || isPlannerResponse || !isUserInput) {
    const toolIdx = trimmed.indexOf('"tool_calls":');
    if (toolIdx !== -1) {
      const endBracket = trimmed.lastIndexOf(']');
      toolBytes = endBracket > toolIdx ? endBracket - toolIdx : trimmed.length - toolIdx;
    }
    if (trimmed.indexOf('read_file') !== -1) {
      READ_FILE_RX.lastIndex = 0;
      const rfMatches = trimmed.match(READ_FILE_RX);
      readFileCalls = rfMatches ? rfMatches.length : 0;
    }
  }
  onToken(isUserInput ? 'USER_INPUT' : '', isTruncated, isCompression, toolBytes, isPrefixCleared, stepIndex, promptTokens, lineBytes, tokenUsage, modelSignal, eofSignal, isPlannerResponse, isPlannerError, readFileCalls);
}

function createEmptyState() {
  return {
    offset: 0, size: 0, mtimeMs: 0, ino: 0, headSig: '', linesCount: 0, userTurns: 0, plannerResponseTurns: 0, parentReadFileCalls: 0,
    truncatedSteps: 0, toolCallBytes: 0, contextCompressions: 0, prefixTruncated: false, latestCheckpointStep: -1, latestCheckpointOffset: 0,
    latestCheckpointTurns: 0, latestCheckpointToolBytes: 0, postCheckpointBytes: 0, turnsSinceCheckpoint: 0, latestPromptTokens: 0,
    totalInputTokens: 0, totalCacheReadTokens: 0, totalOutputTokens: 0, lastTurnOutputTokens: 0, maxTurnOutputTokens: 0,
    prevCacheReadTokens: 0, prevPlannerModel: null, plannerResponsesSinceReset: 0, kvCollapse: false, kvTtlPause: false, lastPlannerAtMs: 0,
    lowCacheStreak: 0, brokenCacheAlarm: false, lastCacheDropCause: 'healthy', cacheHitRatePct: 100,
    turnTokenDeltas: [], turnByteDeltas: [], stepTokenDeltas: [], prevTurnPromptTokens: 0, prevTurnActiveBytes: 0, prevStepPromptTokens: 0,
    userInputSeenSinceLastTurnDelta: false, modelInfo: { tierCode: 'UNK', rawLabel: 'Unknown', source: 'NONE' },
    eofErrorCount: 0, recentEofCount: 0, eofStreak: 0, cleanTurnsSinceEof: 0
  };
}

function pushBounded(arr, val) {
  if (!Number.isFinite(val) || val <= 0) return;
  arr.push(val);
  if (arr.length > MAX_DELTA_SAMPLES) arr.shift();
}

function resetKvState(s, cause) {
  s.prevCacheReadTokens = 0; s.plannerResponsesSinceReset = 0; s.kvCollapse = false; s.kvTtlPause = false;
  s.lowCacheStreak = 0; s.brokenCacheAlarm = false; s.lastCacheDropCause = cause; s.eofStreak = 0;
}

function applyKvUsageToState(s, tokenUsage, promptTokens) {
  const inTok = tokenUsage.inputTokens !== null ? tokenUsage.inputTokens : 0;
  const crTok = tokenUsage.cacheReadTokens !== null ? tokenUsage.cacheReadTokens : 0;
  const outTok = tokenUsage.outputTokens !== null ? tokenUsage.outputTokens : 0;
  s.totalInputTokens += inTok; s.totalCacheReadTokens += crTok; s.totalOutputTokens += outTok;
  s.eofStreak = 0; s.lastTurnOutputTokens = outTok;
  if (outTok > s.maxTurnOutputTokens) s.maxTurnOutputTokens = outTok;
  const stepIn = inTok + crTok;
  const stepHit = stepIn > 0 ? (crTok / stepIn) : 1;
  s.cacheHitRatePct = Math.round(stepHit * 100);
  if (promptTokens !== null && promptTokens > 0) {
    if (s.prevStepPromptTokens > 0 && promptTokens > s.prevStepPromptTokens) pushBounded(s.stepTokenDeltas, promptTokens - s.prevStepPromptTokens);
    s.prevStepPromptTokens = promptTokens;
    if (s.userInputSeenSinceLastTurnDelta) {
      if (s.prevTurnPromptTokens > 0 && promptTokens > s.prevTurnPromptTokens) pushBounded(s.turnTokenDeltas, promptTokens - s.prevTurnPromptTokens);
      if (s.prevTurnActiveBytes > 0 && s.postCheckpointBytes > s.prevTurnActiveBytes) pushBounded(s.turnByteDeltas, s.postCheckpointBytes - s.prevTurnActiveBytes);
      s.prevTurnPromptTokens = promptTokens; s.prevTurnActiveBytes = s.postCheckpointBytes; s.userInputSeenSinceLastTurnDelta = false;
    }
  }
  const gapMs = (tokenUsage.createdAtMs && s.lastPlannerAtMs > 0) ? (tokenUsage.createdAtMs - s.lastPlannerAtMs) : 0;
  if (tokenUsage.createdAtMs) s.lastPlannerAtMs = tokenUsage.createdAtMs;
  const curModel = tokenUsage.model ? String(tokenUsage.model).trim().toLowerCase() : null;
  if (s.prevPlannerModel && curModel && s.prevPlannerModel !== curModel) {
    resetKvState(s, 'model_switch'); s.plannerResponsesSinceReset = 1; s.prevCacheReadTokens = crTok > 0 ? crTok : 0; s.prevPlannerModel = curModel;
  } else if (gapMs >= TTL_PAUSE_MS) {
    resetKvState(s, 'ttl_pause'); s.plannerResponsesSinceReset = 1; s.kvTtlPause = true; if (curModel) s.prevPlannerModel = curModel; s.prevCacheReadTokens = crTok > 0 ? crTok : 0;
  } else {
    s.plannerResponsesSinceReset++; if (curModel) s.prevPlannerModel = curModel; s.kvTtlPause = false;
    if (s.plannerResponsesSinceReset >= 2) {
      const zeroDrop = crTok === 0 && inTok >= 25000;
      const drop70 = s.prevCacheReadTokens >= 30000 && crTok < (s.prevCacheReadTokens * 0.30);
      const lowHit = stepIn >= 5000 && stepHit < 0.50;
      s.lowCacheStreak = (lowHit || zeroDrop || drop70) ? (s.lowCacheStreak + 1) : 0;
      s.brokenCacheAlarm = s.lowCacheStreak >= 2;
      s.kvCollapse = Boolean(zeroDrop || drop70 || s.brokenCacheAlarm);
      s.lastCacheDropCause = s.brokenCacheAlarm ? 'broken_cache' : ((zeroDrop || drop70 || lowHit) ? 'cold_miss' : 'healthy');
    } else {
      s.kvCollapse = false; s.lowCacheStreak = 0; s.brokenCacheAlarm = false; s.lastCacheDropCause = 'healthy';
    }
    if (!s.kvCollapse && crTok > 0) s.prevCacheReadTokens = Math.max(s.prevCacheReadTokens, crTok);
  }
}

function applyTokenToState(s, lineOffset, type, isTruncated, isCompression, toolBytes, isPrefixCleared, stepIndex, promptTokens, lineBytes, tokenUsage, modelSignal, eofSignal, isPlannerResponse, isPlannerError, readFileCalls) {
  s.linesCount++;
  if (type === 'USER_INPUT') { s.userTurns++; s.turnsSinceCheckpoint++; s.userInputSeenSinceLastTurnDelta = true; }
  if (isPlannerResponse) s.plannerResponseTurns++;
  if (readFileCalls > 0) s.parentReadFileCalls += readFileCalls;
  if (isTruncated) s.truncatedSteps++;
  s.toolCallBytes += toolBytes;

  if (modelSignal && modelSignal.rawLabel) {
    if (modelSignal.source === 'USER_SELECTION') {
      const switched = Boolean(s.modelInfo.rawLabel && s.modelInfo.rawLabel !== 'Unknown' && s.modelInfo.rawLabel !== modelSignal.rawLabel);
      s.modelInfo = { tierCode: modelSignal.tierCode, rawLabel: modelSignal.rawLabel, source: 'USER_SELECTION' };
      if (switched) resetKvState(s, 'model_switch');
    } else if (modelSignal.source === 'PLANNER_MODEL' && modelSignal.tierCode !== 'UNK') {
      const switched = s.modelInfo.tierCode !== 'UNK' && s.modelInfo.tierCode !== modelSignal.tierCode;
      if (s.modelInfo.tierCode === 'UNK' || switched || s.modelInfo.source === 'PLANNER_MODEL') {
        s.modelInfo = { tierCode: modelSignal.tierCode, rawLabel: modelSignal.rawLabel, source: 'PLANNER_MODEL' };
      }
      if (switched) s.eofStreak = 0;
    }
  }

  if (isCompression) {
    s.contextCompressions++; s.latestCheckpointStep = stepIndex !== null ? stepIndex : s.linesCount;
    s.latestCheckpointOffset = lineOffset; s.latestCheckpointTurns = s.userTurns; s.latestCheckpointToolBytes = s.toolCallBytes;
    s.postCheckpointBytes = 0; s.turnsSinceCheckpoint = 0; s.latestPromptTokens = (promptTokens !== null && promptTokens > 0) ? promptTokens : 0;
    s.prevPlannerModel = null; resetKvState(s, 'checkpoint');
    s.turnTokenDeltas = []; s.turnByteDeltas = []; s.stepTokenDeltas = [];
    s.prevTurnPromptTokens = s.latestPromptTokens; s.prevTurnActiveBytes = 0; s.prevStepPromptTokens = s.latestPromptTokens;
    s.userInputSeenSinceLastTurnDelta = false;
  } else {
    s.postCheckpointBytes += lineBytes;
    if (promptTokens !== null && promptTokens > 0) s.latestPromptTokens = promptTokens;
    if (eofSignal) {
      s.eofErrorCount++; s.recentEofCount++; s.eofStreak++; s.cleanTurnsSinceEof = 0;
    } else if (isPlannerResponse && !isPlannerError && s.eofErrorCount > 0) {
      s.cleanTurnsSinceEof++;
      if (s.cleanTurnsSinceEof >= 3) s.recentEofCount = 0;
    }
    if (!eofSignal && !isPlannerError && tokenUsage && tokenUsage.isPlannerUsage) {
      applyKvUsageToState(s, tokenUsage, promptTokens);
    } else if (modelSignal && modelSignal.source === 'PLANNER_MODEL' && modelSignal.rawLabel) {
      s.prevPlannerModel = String(modelSignal.rawLabel).trim().toLowerCase();
    }
  }
  if (isPrefixCleared) s.prefixTruncated = true;
}

function readHeadSignature(fd, fileSize) {
  const n = Math.min(fileSize, HEAD_SIG_BYTES);
  if (n <= 0) return '';
  const buf = Buffer.allocUnsafe(n);
  fs.readSync(fd, buf, 0, n, 0);
  return buf.toString('latin1');
}

function snapshotState(s, compactPath, transcriptBytes, fullTranscriptBytes, cacheHit) {
  return {
    exists: true, compactPath, transcriptBytes, fullTranscriptBytes, effectiveBytes: transcriptBytes, cacheHit,
    plannerTurns: s.userTurns > 0 ? s.userTurns : s.plannerResponseTurns, userTurns: s.userTurns,
    plannerResponseTurns: s.plannerResponseTurns, parentReadFileCalls: s.parentReadFileCalls, linesCount: s.linesCount,
    truncatedSteps: s.truncatedSteps, toolCallBytes: s.toolCallBytes, contextCompressions: s.contextCompressions,
    prefixTruncated: s.prefixTruncated, latestCheckpointStep: s.latestCheckpointStep, latestCheckpointOffset: s.latestCheckpointOffset,
    latestCheckpointTurns: s.latestCheckpointTurns, latestCheckpointToolBytes: s.latestCheckpointToolBytes,
    postCheckpointBytes: s.postCheckpointBytes, turnsSinceCheckpoint: s.turnsSinceCheckpoint,
    livePromptTokens: s.latestPromptTokens, latestPromptTokens: s.latestPromptTokens,
    totalInputTokens: s.totalInputTokens, totalCacheReadTokens: s.totalCacheReadTokens, totalOutputTokens: s.totalOutputTokens,
    lastTurnOutputTokens: s.lastTurnOutputTokens, maxTurnOutputTokens: s.maxTurnOutputTokens,
    kvCollapse: s.kvCollapse, kvTtlPause: s.kvTtlPause, lowCacheStreak: s.lowCacheStreak, brokenCacheAlarm: s.brokenCacheAlarm,
    lastCacheDropCause: s.lastCacheDropCause, cacheHitRatePct: s.cacheHitRatePct,
    turnTokenDeltas: s.turnTokenDeltas.slice(), turnByteDeltas: s.turnByteDeltas.slice(), stepTokenDeltas: s.stepTokenDeltas.slice(),
    modelInfo: { ...s.modelInfo }, eofErrorCount: s.eofErrorCount, recentEofCount: s.recentEofCount,
    eofStreak: s.eofStreak, cleanTurnsSinceEof: s.cleanTurnsSinceEof
  };
}

function scanTranscriptIncremental(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { ...snapshotState(createEmptyState(), '', 0, 0, false), exists: false };
  }
  const isFullPath = /transcript_full\.jsonl$/i.test(transcriptPath);
  const compactSibling = isFullPath ? path.join(path.dirname(transcriptPath), 'transcript.jsonl') : transcriptPath;
  const compactPath = fs.existsSync(compactSibling) ? compactSibling : transcriptPath;
  const fullSibling = isFullPath ? transcriptPath : path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  const stat = fs.statSync(compactPath);
  let fullTranscriptBytes = 0;
  if (fs.existsSync(fullSibling)) {
    try { fullTranscriptBytes = fs.statSync(fullSibling).size; } catch (stErr) { void stErr; }
  }
  const cacheKey = path.resolve(compactPath).toLowerCase();
  let s = scannerCache.get(cacheKey);
  if (s && s.size === stat.size && s.mtimeMs === stat.mtimeMs && s.ino === (stat.ino || 0)) {
    return snapshotState(s, compactPath, stat.size, fullTranscriptBytes, true);
  }
  const fd = fs.openSync(compactPath, 'r');
  try {
    const headSig = readHeadSignature(fd, stat.size);
    const invalidated = !s || stat.size < s.offset || (s.ino && stat.ino && s.ino !== stat.ino) || (s.headSig && s.headSig !== headSig);
    if (invalidated) s = createEmptyState();
    s.headSig = headSig; s.ino = stat.ino || 0;
    let pos = s.offset;
    let carry = Buffer.alloc(0);
    const readBuf = Buffer.allocUnsafe(CHUNK_BYTES);
    while (pos < stat.size) {
      const n = fs.readSync(fd, readBuf, 0, Math.min(CHUNK_BYTES, stat.size - pos), pos);
      if (n <= 0) break;
      const combined = carry.length > 0 ? Buffer.concat([carry, readBuf.subarray(0, n)]) : readBuf.subarray(0, n);
      let lineStart = 0; let nlIdx;
      while ((nlIdx = combined.indexOf(10, lineStart)) !== -1) {
        const lineOff = pos - carry.length + lineStart;
        scanLineTokens(combined.subarray(lineStart, nlIdx).toString('utf8'), (...args) => applyTokenToState(s, lineOff, ...args));
        lineStart = nlIdx + 1;
      }
      carry = combined.subarray(lineStart);
      if (carry.length > 0) carry = Buffer.from(carry);
      pos += n;
    }
    let flushedBytes = 0;
    if (carry.length > 0) {
      const tailStr = carry.toString('utf8');
      const tailTrim = tailStr.trim();
      if (tailTrim.startsWith('{') && tailTrim.endsWith('}')) {
        try {
          JSON.parse(tailTrim);
          const lineOff = pos - carry.length;
          scanLineTokens(tailStr, (...args) => applyTokenToState(s, lineOff, ...args));
          flushedBytes = carry.length;
        } catch (eofErr) {
          void eofErr;
        }
      }
    }
    s.offset = pos - carry.length + flushedBytes; s.size = stat.size; s.mtimeMs = stat.mtimeMs;
    scannerCache.set(cacheKey, s);
    return snapshotState(s, compactPath, stat.size, fullTranscriptBytes, !invalidated);
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
  }
}

function resetScannerCache(targetPath) {
  if (!targetPath) { scannerCache.clear(); return; }
  scannerCache.delete(path.resolve(targetPath).toLowerCase());
}

module.exports = {
  MODEL_SELECTION_RX, EOF_ERR_RE, classifyModelSelectionLabel,
  extractModelSelectionFromText, scanLineTokens, scanTranscriptIncremental, resetScannerCache
};
