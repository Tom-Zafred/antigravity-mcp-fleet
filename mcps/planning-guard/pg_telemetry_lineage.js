/**
 * planning-guard v7.0.1 - L1 Telemetry Conversation Lineage & Transcript Resolution (pg_telemetry_lineage.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: imports strictly from Node builtins and ./pg_state)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  RESOLVED_BRAIN_DIR,
  USER_HOME,
  isSyntheticTestWorkspace,
  resolveActiveTranscriptPath
} = require('./pg_state');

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

function scanLineageLedgerTail(ledgerFile, owner, incoming, matchesWorkspace, stateUpdatedMs) {
  let ownerExplicitResumed = false;
  if (!fs.existsSync(ledgerFile)) return { result: null, ownerExplicitResumed };
  try {
    const stat = fs.statSync(ledgerFile);
    const maxReadBytes = 131072;
    const startOffset = stat.size > maxReadBytes ? stat.size - maxReadBytes : 0;
    const readLen = stat.size - startOffset;
    if (readLen <= 0) return { result: null, ownerExplicitResumed };
    const fd = fs.openSync(ledgerFile, 'r');
    let rawChunk = '';
    try {
      const buf = Buffer.allocUnsafe(readLen);
      fs.readSync(fd, buf, 0, readLen, startOffset);
      rawChunk = buf.toString('utf8');
    } finally {
      try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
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
      try { rec = JSON.parse(trimmed); } catch (parseErr) { void parseErr; continue; }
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
      if (parent === owner) return { result: { ok: true, reason: 'resume_lineage_chain' }, ownerExplicitResumed };
      if (visited.has(parent)) break;
      visited.add(parent);
      cursor = parent;
    }
    if (!ownerExplicitResumed && ownerGenericResumedAfterPlan) {
      return { result: { ok: true, reason: 'resume_generic_successor' }, ownerExplicitResumed };
    }
    if (!ownerExplicitResumed && ownerExportedAfterPlan) {
      return { result: { ok: true, reason: 'owner_migrated_export' }, ownerExplicitResumed };
    }
  } catch (ledgerErr) { void ledgerErr; }
  return { result: null, ownerExplicitResumed };
}

function matchSessionPacketHandoff(sgDir, normWsRaw, owner, incoming, matchesWorkspace, stateUpdatedMs, ownerExplicitResumed) {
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
    } catch (pktErr) { void pktErr; }
  }
  return null;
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

  const ledgerFile = path.join(sgDir, 'lineage_ledger.jsonl');
  const { result: ledgerResult, ownerExplicitResumed } = scanLineageLedgerTail(
    ledgerFile,
    owner,
    incoming,
    matchesWorkspace,
    stateUpdatedMs
  );
  if (ledgerResult) return ledgerResult;

  const packetResult = matchSessionPacketHandoff(
    sgDir,
    normWsRaw,
    owner,
    incoming,
    matchesWorkspace,
    stateUpdatedMs,
    ownerExplicitResumed
  );
  if (packetResult) return packetResult;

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
      } catch (lstatErr) { void lstatErr; }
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
  } catch (canonErr) {
    void canonErr;
    return false;
  }
}

function resolveLiveOrExplicitTranscript(args = {}, wsRoot = '', fallbackPlanPath = '') {
  if (args && args.transcript_path) {
    const untrustedLiveOverride = (
      global.__PLANNING_GUARD_STDIO_ACTIVE__ === true &&
      process.env.AGY_ALLOW_TEST_TRANSCRIPT_PATH !== '1' &&
      !isTrustedTranscriptPath(args.transcript_path)
    );
    if (!untrustedLiveOverride) {
      return args.transcript_path;
    }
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
        } catch (statErr) { void statErr; }
      }
    }
    return latestTp;
  }
  return null;
}

module.exports = {
  extractConversationIdFromBrainPath,
  resolveIncomingConversationId,
  isConversationLineageHandoff,
  isTrustedTranscriptPath,
  resolveLiveOrExplicitTranscript
};
