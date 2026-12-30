/**
 * planning-guard v7.0.1 - L1 Telemetry Causal Nonce & Transcript Helpers (pg_telemetry_nonce.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: Node builtins and ./pg_state)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  DB_ERROR_SIGNATURE_REGEX,
  sleepMsNonSpinning
} = require('./pg_state');

const APPROVAL_COMMAND_REGEX = /\b(?:go|proceed|execute|sprint|run|next|approved?)\b/i;
const REVERSE_SEEK_BUFFER = Buffer.alloc(65536);

function scanNonceAndApprovalInTail(lines, planNonce, approvalRegex) {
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
      } catch (parseErr) { void parseErr; }
    }

    if (planNonce && line.includes(planNonce)) {
      try {
        const data = JSON.parse(line);
        nonceStepIndex = data.step_index !== undefined ? data.step_index : 0;
      } catch (nonceErr) {
        void nonceErr;
        nonceStepIndex = 1;
      }
    }
  }
  return { nonceStepIndex, humanApprovalStepIndex, humanCommand, latestUserStepIndex, latestUserContent };
}

function verifyCausalNonceInTranscript(transcriptPath, planNonce, minWatermarkStep = 0, planCreatedAtMs = 0, maxRetries = 5) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { ok: false, reason: 'Transcript file not found' };
  }

  const delays = [25, 50, 100, 200, 400];
  const seekBuf = REVERSE_SEEK_BUFFER;
  const approvalRegex = APPROVAL_COMMAND_REGEX;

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
      try {
        fs.readSync(fd, seekBuf, 0, seekBytes, Math.max(0, fileSize - seekBytes));
      } finally {
        try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
      }

      const chunk = seekBuf.toString('utf-8', 0, seekBytes);
      const lines = chunk.split('\n');
      const scanned = scanNonceAndApprovalInTail(lines, planNonce, approvalRegex);
      const requiredFloor = Math.max(scanned.nonceStepIndex, minWatermarkStep || 0);
      if (planNonce && scanned.nonceStepIndex !== -1 && scanned.humanApprovalStepIndex > requiredFloor) {
        return {
          ok: true,
          humanCommand: scanned.humanCommand,
          stepIndex: scanned.humanApprovalStepIndex,
          nonceStepIndex: scanned.nonceStepIndex,
          latestUserStepIndex: scanned.latestUserStepIndex,
          latestUserContent: scanned.latestUserContent
        };
      } else if (!planNonce && scanned.humanApprovalStepIndex > (minWatermarkStep || -1)) {
        return {
          ok: true,
          humanCommand: scanned.humanCommand,
          stepIndex: scanned.humanApprovalStepIndex,
          latestUserStepIndex: scanned.latestUserStepIndex,
          latestUserContent: scanned.latestUserContent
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
      try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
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
        } catch (parseErr) { void parseErr; }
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

module.exports = {
  APPROVAL_COMMAND_REGEX,
  REVERSE_SEEK_BUFFER,
  verifyCausalNonceInTranscript,
  verifyTranscriptDbErrorSignature,
  stripTranscriptSettingsAndMetadata,
  preferCompactTranscriptPath
};
