/**
 * planning-guard v7.0.1 - L2 SG2 Health Calculator & Formatter (pg_sg_health_core.js)
 * Architecture: Acyclic L2 module (./pg_sg_scanner, ./pg_sg_config, ./context_telemetry, <=350L)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { classifyModelSelectionLabel } = require('./pg_sg_scanner');
const { SERVER_VERSION, HEAVY_CONTEXT_MIGRATE_BYTES, getModelEconomicLimits, getModelPricingRates, formatBytes } = require('./pg_sg_config');
const { formatContextOverheadReport } = require('./context_telemetry');

function computeRollingMedian(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return 0;
  const sorted = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted.length % 2 === 1) ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function computeCompactionRisk(deltaBytes, deltaSteps, deltaToolBytes, deltaTurns) {
  let score = 0;
  if (deltaBytes >= 1.2 * 1024 * 1024) score += 3;
  else if (deltaBytes >= 800 * 1024) score += 2;
  else if (deltaBytes >= 400 * 1024) score += 1;
  if (deltaSteps >= 900) score += 3;
  else if (deltaSteps >= 600) score += 2;
  else if (deltaSteps >= 300) score += 1;
  if (deltaToolBytes >= 320 * 1024) score += 3;
  else if (deltaToolBytes >= 250 * 1024) score += 2;
  else if (deltaToolBytes >= 150 * 1024) score += 1;
  if (deltaTurns >= 70) score += 3;
  else if (deltaTurns >= 50) score += 2;
  else if (deltaTurns >= 35) score += 1;
  if (score >= 7 || deltaBytes >= 1.4 * 1024 * 1024 || deltaSteps >= 1000) return 'IMMINENT';
  if (score >= 4 || deltaBytes >= 800 * 1024 || deltaSteps >= 600) return 'ELEVATED';
  if (score >= 2 || deltaBytes >= 400 * 1024 || deltaSteps >= 300) return 'MODERATE';
  return 'LOW';
}

function computeEstCostUsd(snap, tierCode) {
  const rates = getModelPricingRates(tierCode);
  return (((Number(snap.totalInputTokens) || 0) / 1e6) * rates.inputPerM)
    + (((Number(snap.totalCacheReadTokens) || 0) / 1e6) * rates.cacheReadPerM)
    + (((Number(snap.totalOutputTokens) || 0) / 1e6) * rates.outputPerM);
}

function buildSg2Line(m) {
  const hostTags = [
    (m.isWalTier1 || m.isWalTier2) ? '|HOST:WAL' : '',
    (m.isMemTier1 || m.isMemTier2) ? '|HOST:RAM' : '',
    m.kvCollapse ? '|KV:COLLAPSE' : (m.kvTtlPause ? '|KV:TTL_PAUSE' : ''),
    m.apiEofStorm ? `|API:EOF_STORM(${m.eofStreak}/${m.eofErrorCount})` : (m.neonEofRisk ? '|API:EOF_RISK' : ''),
    m.highVerbosity ? `|V_OUT:${Math.round((m.totalOutputTokens || 0) / 1000)}K` : '',
    (Number(m.cumulativeTokens) > 0) ? `|BURN:${Math.max(1, Math.round(Number(m.cumulativeTokens) / 1000))}K` : '',
    m.detourCostGuard ? '|DETOUR:120KB' : '',
    m.staleMcp ? '|STALE_MCP' : ''
  ].join('');
  return `[SG2|ST:${m.sgSt}|M:${m.modelTier}|T:${m.userTurns}/${m.tier2Threshold}|KB:${m.activeKb}/${m.ceilKb}|TOK:${m.livePromptTokens}/${m.ceilTokens}|PCT:${m.budgetPct}|V:${m.burnKbPerTurn}K|ETR:${m.etr}|CMP:${m.compactionRisk}|UP:${m.upMigrate ? 'MIGRATE' : 'OK'}|EST:$${m.estCostUsd.toFixed(2)}${hostTags}|ACT:${m.sgAct}]`;
}

function deriveStatusAndSignals(ctx) {
  const {
    snap, econ, modelInfo, tierCode, userTurns, tier1Threshold, tier2Threshold, activeKb,
    livePromptTokens, latestPromptTokens, etr, isLowTurnUnderWarn, reanchorRequired,
    latestCheckpointStep, deltaBytes, deltaSteps, deltaToolBytes, deltaTurns
  } = ctx;
  const retiredModel = tierCode === 'RET';
  const prefixTruncated = Boolean(snap.prefixTruncated);
  const isCeilReached = tierCode !== 'UNK' && (latestPromptTokens > 0 ? livePromptTokens >= econ.ceilTokens : activeKb >= econ.ceilKb);
  const isWarnReached = tierCode !== 'UNK' && ((latestPromptTokens > 0 ? livePromptTokens >= econ.warnTokens : activeKb >= econ.warnKb) || (!isLowTurnUnderWarn && etr <= econ.warnEtr));

  let status = 'HEALTHY';
  let alertBanner = 'HEALTHY: Optimal reasoning capacity. Safe to continue development.';
  let actionRecommendation = 'Continue normal engineering turns.';
  if (userTurns >= tier2Threshold || isCeilReached) {
    status = 'CRITICAL_COMPACTION';
    alertBanner = `CRITICAL (Tier 2): Turn ${userTurns}/${tier2Threshold} | ${latestPromptTokens > 0 ? `Tokens ${livePromptTokens}/${econ.ceilTokens}` : `Context ${activeKb}/${econ.ceilKb} KB`}.`;
    actionRecommendation = 'Immediate /migrate serialisation recommended to prevent context loss.';
  } else if (prefixTruncated) {
    status = 'PREFIX_TRUNCATED'; alertBanner = 'WARNING: Server prefix truncation detected. Earliest governance rules purged.';
    actionRecommendation = 'Execute /migrate to restore complete governance context.';
  } else if (retiredModel) {
    status = 'WARNING_TIER_1'; alertBanner = `RETIRED MODEL (${modelInfo.rawLabel}): Switch to Gemini 4 Neon (High) or Gemini Helium (High/Extra).`;
    actionRecommendation = 'Switch Model Selection dropdown immediately.';
  } else if (userTurns >= tier1Threshold || isWarnReached) {
    status = 'MILESTONE_REACHED'; alertBanner = `MILESTONE (Tier 1): Turn ${userTurns}/${tier1Threshold} | ETR: ${etr}.`;
    actionRecommendation = 'Consider concluding feature chunk and executing /migrate.';
  } else if (reanchorRequired) {
    status = 'POST_COMPACTION_REANCHOR'; alertBanner = `COMPACTION CHECKPOINT (step ${latestCheckpointStep}): Re-anchor negative constraints.`;
    actionRecommendation = 'Call session_reanchor_constraints to restore negative constraints.';
  }

  const compactionRisk = computeCompactionRisk(deltaBytes, deltaSteps, deltaToolBytes, deltaTurns);
  const eofErrorCount = Number(snap.eofErrorCount) || 0;
  const eofStreak = Number(snap.eofStreak) || 0;
  const cleanTurnsSinceEof = Number(snap.cleanTurnsSinceEof) || 0;
  const lastTurnOutputTokens = Number(snap.lastTurnOutputTokens) || 0;
  const totalOutputTokens = Number(snap.totalOutputTokens) || 0;
  const kvCollapse = Boolean(snap.kvCollapse);
  const kvTtlPause = Boolean(snap.kvTtlPause);
  const apiEofStorm = Boolean(eofStreak >= 2 || (eofErrorCount >= 2 && cleanTurnsSinceEof < 3));
  const neonEofRisk = Boolean(tierCode === 'N4H' && livePromptTokens >= 120000 && lastTurnOutputTokens >= 4000);
  const highVerbosity = Boolean(/^(N4X|HE4X|H4X)$/.test(tierCode) && econ.warnOutTokens && totalOutputTokens > econ.warnOutTokens);
  const estCostUsd = computeEstCostUsd(snap, tierCode);

  if (kvCollapse && status === 'HEALTHY') {
    alertBanner = 'KV-CACHE COLLAPSE DETECTED: Execute /migrate (ACT:MIGRATE_CACHE_RESET).';
    actionRecommendation = 'Execute /migrate to reset prompt caching cleanly.';
  } else if (apiEofStorm && status === 'HEALTHY') {
    alertBanner = `API EOF STORM DETECTED (${eofStreak} streak / ${eofErrorCount} total): Execute /migrate (ACT:MIGRATE_EOF).`;
    actionRecommendation = 'Pace edits to <=2/turn, switch to Helium, or execute /migrate.';
  } else if (highVerbosity && status === 'HEALTHY') {
    alertBanner = `VERBOSITY WARNING (V_OUT): ${tierCode} emitted ${totalOutputTokens} output tokens.`;
    actionRecommendation = 'Reduce verbosity or execute /migrate before hitting budget ceilings.';
  }

  const isHardCeiling = userTurns >= tier2Threshold || isCeilReached;
  const sgSt = isHardCeiling ? 'CRIT' : ((retiredModel || reanchorRequired || kvCollapse || apiEofStorm || highVerbosity || status !== 'HEALTHY') ? 'WARN' : 'OK');
  const sgAct = isHardCeiling ? 'MIGRATE_NOW' : (retiredModel ? 'SWITCH_MODEL' : (reanchorRequired ? 'REANCHOR' : (kvCollapse ? 'MIGRATE_CACHE_RESET' : (apiEofStorm ? 'MIGRATE_EOF' : (status !== 'HEALTHY' ? 'MIGRATE' : 'OK')))));
  return {
    retiredModel, status, alertBanner, actionRecommendation, compactionRisk,
    eofErrorCount, eofStreak, cleanTurnsSinceEof, lastTurnOutputTokens, totalOutputTokens,
    kvCollapse, kvTtlPause, apiEofStorm, neonEofRisk, highVerbosity, estCostUsd, sgSt, sgAct
  };
}

function computeBurnAndEtr(snap, econ, ctx) {
  const {
    tierCode, tier2Threshold, userTurns, effectiveBytes, contextCompressions,
    deltaTurns, postCkptBytes, activeBytes, activeKb, livePromptTokens, latestPromptTokens
  } = ctx;
  const isLowTurnUnderWarn = userTurns <= 3 && contextCompressions === 0 && (latestPromptTokens > 0 ? livePromptTokens < econ.warnTokens : activeKb < econ.warnKb);
  const divTurns = (contextCompressions > 0 || isLowTurnUnderWarn) ? Math.max(deltaTurns, 4) : Math.max(userTurns, 1);
  const burnBasisBytes = contextCompressions > 0 ? Math.max(postCkptBytes, 4096) : effectiveBytes;
  const meanBytes = Math.max(Math.round(burnBasisBytes / divTurns), 4096);
  const recentByteDeltas = Array.isArray(snap.turnByteDeltas) ? snap.turnByteDeltas : [];
  const burnBytesPerTurn = recentByteDeltas.length >= 3 ? Math.max(computeRollingMedian(recentByteDeltas), 4096) : meanBytes;
  const burnKbPerTurn = Math.max(1, Math.round(burnBytesPerTurn / 1024));
  const meanTok = Math.max(Math.round(livePromptTokens / divTurns), 4096);
  const recentTokDeltas = Array.isArray(snap.turnTokenDeltas) ? snap.turnTokenDeltas : [];
  const medianBurnTokensPerTurn = recentTokDeltas.length >= 3 ? Math.max(computeRollingMedian(recentTokDeltas), 4096) : meanTok;
  const recentStepDeltas = Array.isArray(snap.stepTokenDeltas) ? snap.stepTokenDeltas : [];
  const medianTokensPerStep = recentStepDeltas.length >= 1 ? computeRollingMedian(recentStepDeltas) : 0;
  const turnRem = Math.max(0, tier2Threshold - userTurns);
  const rawTokEtr = Math.floor(Math.max(0, econ.ceilTokens - livePromptTokens) / medianBurnTokensPerTurn);
  const rawByteEtr = Math.floor(Math.max(0, (econ.ceilKb * 1024) - activeBytes) / burnBytesPerTurn);
  const budgetEtr = latestPromptTokens > 0 ? (isLowTurnUnderWarn ? Math.max(1, rawTokEtr) : rawTokEtr) : (isLowTurnUnderWarn ? Math.max(1, rawByteEtr) : rawByteEtr);
  const etr = tierCode === 'UNK' ? turnRem : Math.max(0, Math.min(turnRem, budgetEtr));
  const budgetPct = Math.min(999, Math.max(Math.round((userTurns / Math.max(tier2Threshold, 1)) * 100), tierCode === 'UNK' ? 0 : (latestPromptTokens > 0 ? Math.round((livePromptTokens / Math.max(econ.ceilTokens, 1)) * 100) : Math.round((activeKb / Math.max(econ.ceilKb, 1)) * 100))));
  const upMigrate = /^(N4H|N4X|C4H|C4M|HE4X|HE4H|H4X|H4H)$/.test(tierCode) && (latestPromptTokens > 0 ? livePromptTokens >= econ.upMigrateTokens : postCkptBytes >= HEAVY_CONTEXT_MIGRATE_BYTES);
  return { isLowTurnUnderWarn, burnKbPerTurn, medianBurnTokensPerTurn, medianTokensPerStep, etr, budgetPct, upMigrate };
}

function evaluateSessionMetrics(snap, options = {}) {
  const isAdvisory = Boolean(options.advisory || options.desk_mode === 'advisory');
  const modelInfo = (snap && snap.modelInfo && snap.modelInfo.tierCode)
    ? snap.modelInfo : { tierCode: 'UNK', rawLabel: 'Unknown', source: 'NONE' };
  const tierCode = modelInfo.tierCode || (modelInfo.rawLabel ? classifyModelSelectionLabel(modelInfo.rawLabel) : 'UNK');
  const econ = getModelEconomicLimits(tierCode, isAdvisory);
  const tier1Threshold = econ.warnTurns;
  const tier2Threshold = econ.ceilTurns;

  const userTurns = Number(snap.userTurns) || 0;
  const effectiveBytes = Number(snap.effectiveBytes || snap.transcriptBytes) || 0;
  const contextCompressions = Number(snap.contextCompressions) || 0;
  const postCheckpointBytes = Number(snap.postCheckpointBytes) || 0;
  const latestCheckpointStep = Number.isFinite(Number(snap.latestCheckpointStep)) ? Number(snap.latestCheckpointStep) : -1;
  const toolCallBytes = Number(snap.toolCallBytes) || 0;
  const linesCount = Number(snap.linesCount) || 0;
  const latestPromptTokens = Number(snap.latestPromptTokens || snap.livePromptTokens) || 0;
  const deltaBytes = latestCheckpointStep >= 0 ? Math.max(0, effectiveBytes - (Number(snap.latestCheckpointOffset) || 0)) : effectiveBytes;
  const deltaSteps = latestCheckpointStep >= 0 ? Math.max(0, linesCount - latestCheckpointStep) : linesCount;
  const deltaTurns = latestCheckpointStep >= 0 ? Math.max(0, userTurns - (Number(snap.latestCheckpointTurns) || 0)) : userTurns;
  const deltaToolBytes = latestCheckpointStep >= 0 ? Math.max(0, toolCallBytes - (Number(snap.latestCheckpointToolBytes) || 0)) : toolCallBytes;

  const tokenSource = latestPromptTokens > 0 ? 'planner_response' : 'byte_fallback';
  const postCkptBytes = contextCompressions > 0 ? Math.max(postCheckpointBytes, deltaBytes, 0) : effectiveBytes;
  const activeBytes = contextCompressions > 0 ? Math.max(postCheckpointBytes, 0) : effectiveBytes;
  const activeKb = Math.round(activeBytes / 1024);
  const livePromptTokens = latestPromptTokens > 0 ? latestPromptTokens : Math.round(postCkptBytes / 4);
  const burn = computeBurnAndEtr(snap, econ, {
    tierCode, tier2Threshold, userTurns, effectiveBytes, contextCompressions,
    deltaTurns, postCkptBytes, activeBytes, activeKb, livePromptTokens, latestPromptTokens
  });
  const { isLowTurnUnderWarn, burnKbPerTurn, medianBurnTokensPerTurn, medianTokensPerStep, etr, budgetPct, upMigrate } = burn;
  const lastReanchoredStep = Number.isFinite(Number(options.lastReanchoredStep)) ? Number(options.lastReanchoredStep) : -1;
  const reanchorRequired = latestCheckpointStep >= 0 && latestCheckpointStep > lastReanchoredStep;

  const storage = options.storage || { isWalTier1: false, isWalTier2: false, dbFormatted: '0 B', walFormatted: '0 B' };
  const memory = options.memory || { totalBytes: 0, lspBytes: 0, ideBytes: 0, totalFormatted: '0 B', combinedStatus: 'Healthy' };
  const isMemTier2 = memory.totalBytes >= 3.5 * 1024 * 1024 * 1024 || memory.lspBytes >= 2.5 * 1024 * 1024 * 1024 || memory.ideBytes >= 3.0 * 1024 * 1024 * 1024;
  const isMemTier1 = memory.totalBytes >= 2.5 * 1024 * 1024 * 1024 || memory.lspBytes >= 1.5 * 1024 * 1024 * 1024 || memory.ideBytes >= 2.0 * 1024 * 1024 * 1024;
  const sig = deriveStatusAndSignals({
    snap, econ, modelInfo, tierCode, userTurns, tier1Threshold, tier2Threshold, activeKb,
    livePromptTokens, latestPromptTokens, etr, isLowTurnUnderWarn, reanchorRequired,
    latestCheckpointStep, deltaBytes, deltaSteps, deltaToolBytes, deltaTurns
  });

  const totalInputTokens = Number(snap.totalInputTokens) || 0;
  const totalCacheReadTokens = Number(snap.totalCacheReadTokens) || 0;
  const cumulativeTokens = totalInputTokens + totalCacheReadTokens + sig.totalOutputTokens;
  const detourCostGuard = Boolean(!isAdvisory && (activeBytes >= 122880 || livePromptTokens >= 120000));

  const metrics = {
    isAdvisory, modelTier: tierCode, modelLabel: modelInfo.rawLabel || 'Unknown', retiredModel: sig.retiredModel, userTurns, linesCount,
    tier1Threshold, tier2Threshold, activeBytes, activeKb, ceilKb: econ.ceilKb, livePromptTokens, ceilTokens: econ.ceilTokens,
    totalInputTokens, totalCacheReadTokens, cumulativeTokens, detourCostGuard,
    totalOutputTokens: sig.totalOutputTokens, lastTurnOutputTokens: sig.lastTurnOutputTokens, maxTurnOutputTokens: Number(snap.maxTurnOutputTokens) || 0,
    estCostUsd: sig.estCostUsd, tokenSource, budgetPct, burnKbPerTurn, medianBurnTokensPerTurn, medianTokensPerStep, etr, upMigrate,
    compactionRisk: sig.compactionRisk, reanchorRequired, latestCheckpointStep, deltaBytes, deltaBytesFormatted: formatBytes(deltaBytes),
    deltaSteps, deltaTurns, deltaToolBytes, kvCollapse: sig.kvCollapse, kvTtlPause: sig.kvTtlPause, lowCacheStreak: Number(snap.lowCacheStreak) || 0,
    brokenCacheAlarm: Boolean(snap.brokenCacheAlarm), cacheAttribution: snap.lastCacheDropCause || 'healthy',
    cacheHitRatePct: Number.isFinite(Number(snap.cacheHitRatePct)) ? Number(snap.cacheHitRatePct) : 100,
    eofErrorCount: sig.eofErrorCount, eofStreak: sig.eofStreak, recentEofCount: Number(snap.recentEofCount) || 0,
    cleanTurnsSinceEof: sig.cleanTurnsSinceEof, apiEofStorm: sig.apiEofStorm, neonEofRisk: sig.neonEofRisk,
    highVerbosity: sig.highVerbosity, isWalTier1: Boolean(storage.isWalTier1), isWalTier2: Boolean(storage.isWalTier2),
    isMemTier1, isMemTier2, staleMcp: Boolean(options.staleMcp),
    status: sig.status, sgSt: sig.sgSt, sgAct: sig.sgAct, alertBanner: sig.alertBanner, actionRecommendation: sig.actionRecommendation,
    toolCallBytes, effectiveBytes, storage, memory
  };
  metrics.sg2 = buildSg2Line(metrics);
  return metrics;
}

function buildFunctionalDigest(convId, m) {
  return [
    convId || 'active', m.status, m.compactionRisk, m.reanchorRequired ? 1 : 0, m.kvCollapse ? 1 : 0, m.kvTtlPause ? 1 : 0,
    m.lowCacheStreak, m.brokenCacheAlarm ? 1 : 0, m.cacheAttribution, m.cacheHitRatePct, m.highVerbosity ? 1 : 0,
    m.eofErrorCount, m.eofStreak, m.cleanTurnsSinceEof, m.apiEofStorm ? 1 : 0, m.neonEofRisk ? 1 : 0, m.lastTurnOutputTokens,
    m.latestCheckpointStep, m.deltaSteps, m.deltaBytes, m.userTurns, m.toolCallBytes, m.deltaToolBytes, m.livePromptTokens,
    m.totalOutputTokens, m.cumulativeTokens || 0, m.detourCostGuard ? 1 : 0, m.estCostUsd.toFixed(2), m.tokenSource,
    (m.memory && m.memory.totalFormatted) || '0 B',
    m.modelTier, m.retiredModel ? 1 : 0, m.etr, m.medianBurnTokensPerTurn, m.medianTokensPerStep, m.upMigrate ? 1 : 0
  ].join('|');
}

function buildHealthSnapshot(convId, m, nowMs = Date.now()) {
  return {
    conversationId: convId || 'active', timestamp: nowMs, status: m.status, modelTier: m.modelTier,
    compactionRisk: m.compactionRisk, reanchorRequired: m.reanchorRequired, reanchorCheckpointStep: m.latestCheckpointStep,
    kvCollapse: m.kvCollapse, kvTtlPause: m.kvTtlPause, lowCacheStreak: m.lowCacheStreak, brokenCacheAlarm: m.brokenCacheAlarm,
    cacheAttribution: m.cacheAttribution, cacheHitRatePct: m.cacheHitRatePct, highVerbosity: m.highVerbosity,
    eofErrorCount: m.eofErrorCount, eofStreak: m.eofStreak, cleanTurnsSinceEof: m.cleanTurnsSinceEof,
    apiEofStorm: m.apiEofStorm, neonEofRisk: m.neonEofRisk, lastTurnOutputTokens: m.lastTurnOutputTokens,
    maxTurnOutputTokens: m.maxTurnOutputTokens, retiredModel: m.retiredModel, latestCheckpointStep: m.latestCheckpointStep,
    deltaSteps: m.deltaSteps, deltaBytes: m.deltaBytes, deltaBytesFormatted: m.deltaBytesFormatted,
    userTurns: m.userTurns, linesCount: m.linesCount, toolCallBytes: m.toolCallBytes, deltaToolBytes: m.deltaToolBytes,
    livePromptTokens: m.livePromptTokens, totalInputTokens: m.totalInputTokens, totalCacheReadTokens: m.totalCacheReadTokens,
    totalOutputTokens: m.totalOutputTokens, cumulativeTokens: m.cumulativeTokens, detourCostGuard: m.detourCostGuard,
    estCostUsd: Number(m.estCostUsd.toFixed(4)), tokenSource: m.tokenSource,
    medianBurnTokensPerTurn: m.medianBurnTokensPerTurn, medianTokensPerStep: m.medianTokensPerStep,
    economic: {
      modelTier: m.modelTier, sg2: m.sg2, etr: m.etr, budgetPct: m.budgetPct, upMigrate: m.upMigrate,
      cumulativeTokens: m.cumulativeTokens, detourCostGuard: m.detourCostGuard
    }
  };
}

function formatHealthOutput(metrics, opts = {}) {
  const format = String(opts.format || 'anir').toLowerCase();
  if (format === 'compact' || opts.compact) return metrics.sg2;
  if (format === 'markdown') {
    const lines = [
      metrics.sg2, '', `### Session Health (v${SERVER_VERSION})`,
      `- **Status:** \`${metrics.status}\` | **Model:** ${metrics.modelLabel} (\`${metrics.modelTier}\`)`,
      `- **Turns:** ${metrics.userTurns}/${metrics.tier2Threshold} | **Active Context:** ${metrics.activeKb}/${metrics.ceilKb} KB (${metrics.livePromptTokens}/${metrics.ceilTokens} tok, ETR=${metrics.etr})`,
      `- **Compaction Risk:** \`${metrics.compactionRisk}\` | **KV Cache:** ${metrics.cacheHitRatePct}% (\`${metrics.cacheAttribution}\`) | **Est. Cost:** $${metrics.estCostUsd.toFixed(2)}`,
      `- **Banner:** ${metrics.alertBanner}`, `- **Action:** ${metrics.actionRecommendation}`
    ];
    if (metrics.detourCostGuard) {
      lines.push(`[SG2_DETOUR_GUARD: Active context >=120KB (${metrics.activeKb}KB / ${metrics.livePromptTokens} tok); avoid exploratory detours or /migrate before branching]`);
    }
    if (opts.overheadReport) lines.push('', formatContextOverheadReport(opts.overheadReport));
    return lines.join('\n');
  }
  const anirLines = [metrics.sg2];
  if (metrics.status !== 'HEALTHY' || metrics.kvCollapse || metrics.apiEofStorm || metrics.highVerbosity) {
    anirLines.push(`[SG2_ALERT: ${metrics.alertBanner}]`, `[SG2_ACTION: ${metrics.actionRecommendation}]`);
  }
  if (metrics.detourCostGuard) {
    anirLines.push(`[SG2_DETOUR_GUARD: Active context >=120KB (${metrics.activeKb}KB / ${metrics.livePromptTokens} tok); avoid exploratory detours or /migrate before branching]`);
  }
  return anirLines.join('\n');
}

module.exports = {
  computeRollingMedian, computeCompactionRisk, computeEstCostUsd, buildSg2Line,
  evaluateSessionMetrics, buildFunctionalDigest, buildHealthSnapshot, formatHealthOutput
};
