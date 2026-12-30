/**
 * planning-guard v7.0.1 - L1 Telemetry Model Detection & Cache Module (pg_telemetry_model.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: imports strictly from node:fs and ./context_telemetry)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const { normaliseModelTier } = require('./context_telemetry');

const CROSS_MODEL_HANDOFF_BYTES = 96 * 1024;
const MODEL_TELEMETRY_CACHE = new Map();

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

function buildModelTelemetryFromLabel(latestModel) {
  const empty = {
    rawLabel: null,
    modelFamily: 'unknown',
    effortTier: 'unknown',
    isNeon: false,
    isHelium: false,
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

  const tierNorm = normaliseModelTier(latestModel);
  let modelFamily = 'unknown';
  if (tierNorm.family === 'neon' || tierNorm.family === 'helium' || tierNorm.family === 'hydrogen') {
    modelFamily = tierNorm.family;
  } else if (/\bcarbon\b/i.test(latestModel)) modelFamily = 'carbon';
  else if (/\b(?:argon|pro|ultra)\b/i.test(latestModel)) modelFamily = 'argon';
  else if (tierNorm.family === 'flash') modelFamily = 'flash';
  else if (/\bsonnet\b/i.test(latestModel)) modelFamily = 'claude_sonnet';
  else if (/\bopus\b/i.test(latestModel)) modelFamily = 'claude_opus';

  let effortTier = 'unknown';
  if (/(?:^|[\s(-])(?:xhigh|extra(?:[\s-]+high)?)(?:$|[\s)-])/i.test(latestModel)) effortTier = 'xhigh';
  else if (/(?:^|[\s(-])(?:high|thinking)(?:$|[\s)-])/i.test(latestModel)) effortTier = 'high';
  else if (/(?:^|[\s(-])(?:medium|med)(?:$|[\s)-])/i.test(latestModel)) effortTier = 'medium';
  else if (/(?:^|[\s(-])low(?:$|[\s)-])/i.test(latestModel)) effortTier = 'low';

  const isRetired =
    modelFamily === 'hydrogen' ||
    modelFamily === 'argon' ||
    modelFamily === 'flash' ||
    modelFamily === 'claude_opus' ||
    modelFamily === 'claude_sonnet';

  return {
    rawLabel: latestModel,
    modelFamily,
    effortTier,
    isNeon: modelFamily === 'neon',
    isHelium: modelFamily === 'helium',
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

function readTranscriptBoundarySignatures(fd, size) {
  const headLen = Math.min(size, 512);
  const headBuf = Buffer.allocUnsafe(headLen);
  fs.readSync(fd, headBuf, 0, headLen, 0);
  const headSig = headBuf.toString('latin1');

  let tailSig = '';
  if (size > 512) {
    const tailLen = Math.min(size, 512);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, size - tailLen);
    tailSig = tailBuf.toString('latin1');
  }
  return { headSig, tailSig };
}

function scanTranscriptModelDelta(fd, startOffset, size, initialCommittedModel) {
  let offset = startOffset;
  let committedModel = initialCommittedModel;
  let transientModel = null;
  const deltaSize = size - offset;
  if (deltaSize <= 0) return { offset, committedModel, transientModel };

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
  return { offset, committedModel, transientModel };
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
      const { headSig, tailSig } = readTranscriptBoundarySignatures(fd, stat.size);
      const cached = MODEL_TELEMETRY_CACHE.get(transcriptPath);
      const sameTailOnSameSize = (stat.size !== (cached && cached.size)) || (tailSig === (cached && cached.tailSig));
      // BS-01: Reset byte-0 cursor on truncation/rotation, head overwrite, or exact-size tail rewrite
      const samePrefix = Boolean(cached && stat.size >= cached.offset && headSig === cached.headSig && sameTailOnSameSize);
      const sameSnapshot = Boolean(samePrefix && stat.size === cached.size && stat.mtimeMs === cached.mtimeMs && tailSig === cached.tailSig);
      if (sameSnapshot) return cached.telemetry;

      const { offset, committedModel, transientModel } = scanTranscriptModelDelta(
        fd,
        samePrefix ? cached.offset : 0,
        stat.size,
        samePrefix ? cached.lastRawLabel : null
      );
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
      try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
    }
  } catch (readErr) {
    void readErr;
    return buildModelTelemetryFromLabel(null);
  }
}

function detectActiveModelFromTranscript(transcriptPath) {
  const tel = detectModelTelemetryFromTranscript(transcriptPath);
  if (!tel.rawLabel) return null;
  if (tel.isNeon) return 'neon';
  if (tel.isHelium) return 'helium';
  if (tel.isHydrogen) return 'hydrogen';
  if (tel.isCarbon || tel.isClaudeOpus) return 'carbon';
  if (tel.isFlash) return 'flash';
  if (tel.isArgon) return 'argon';
  if (tel.isClaudeSonnet) return 'claude_sonnet';
  return tel.rawLabel.toLowerCase();
}

module.exports = {
  CROSS_MODEL_HANDOFF_BYTES,
  scanModelSelectionInChunk,
  MODEL_TELEMETRY_CACHE,
  buildModelTelemetryFromLabel,
  detectModelTelemetryFromTranscript,
  detectActiveModelFromTranscript
};
