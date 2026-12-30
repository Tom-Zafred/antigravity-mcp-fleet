'use strict';

/**
 * planning-guard v7.0.1 - L3 Handler KPI & Transcript Token Telemetry (pg_handler_kpi.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, ./pg_telemetry)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolveLiveOrExplicitTranscript } = require('./pg_telemetry');

function ensureKpiTelemetryState(state) {
  if (!state || typeof state !== 'object') {
    return { self_heal_count: 0, phase_transitions: 0, verify_ms_total: 0, plan_bytes: 0, last_phase: null };
  }
  if (!state.kpi_telemetry || typeof state.kpi_telemetry !== 'object') {
    state.kpi_telemetry = {
      self_heal_count: 0,
      phase_transitions: 0,
      verify_ms_total: 0,
      plan_bytes: 0,
      last_phase: state.workflow_phase || null
    };
  }
  return state.kpi_telemetry;
}

function setWorkflowPhase(state, nextPhase) {
  if (!state || typeof state !== 'object') return;
  const kpi = ensureKpiTelemetryState(state);
  const prevPhase = state.workflow_phase || kpi.last_phase || null;
  state.workflow_phase = nextPhase;
  if (nextPhase && prevPhase !== nextPhase) {
    kpi.phase_transitions = (Number(kpi.phase_transitions) || 0) + 1;
  }
  kpi.last_phase = nextPhase || null;
}

function recordKpiVerifyTiming(state, elapsedMs) {
  if (!state || typeof state !== 'object') return;
  const ms = Number(elapsedMs);
  if (!Number.isFinite(ms) || ms < 0) return;
  const kpi = ensureKpiTelemetryState(state);
  kpi.verify_ms_total = Math.max(0, (Number(kpi.verify_ms_total) || 0) + Math.round(ms));
}

function parsePlannerResponseTokenLine(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line || line[0] !== '{') return null;
  const head = line.slice(0, 400);
  const isPlanner = head.indexOf('"type":"PLANNER_RESPONSE"') !== -1 || head.indexOf('"type": "PLANNER_RESPONSE"') !== -1;
  const isGeneric = head.indexOf('"type":"GENERIC"') !== -1 || head.indexOf('"type": "GENERIC"') !== -1;
  if (!isPlanner || isGeneric) return null;
  const grabNum = (src, key) => {
    const m = src.match(new RegExp(`(?:^|[,{])\\s*"${key}"\\s*:\\s*(\\d+)`));
    return m ? parseInt(m[1], 10) : null;
  };
  let inTok = grabNum(head, 'input_tokens');
  let crTok = grabNum(head, 'cache_read_tokens');
  let outTok = grabNum(head, 'output_tokens');
  if ((inTok === null || crTok === null || outTok === null) && line.length > 400) {
    const tail = line.slice(Math.max(400, line.length - 512));
    if (tail.indexOf('"content"') === -1 && tail.indexOf('"thinking"') === -1) {
      if (inTok === null) inTok = grabNum(tail, 'input_tokens');
      if (crTok === null) crTok = grabNum(tail, 'cache_read_tokens');
      if (outTok === null) outTok = grabNum(tail, 'output_tokens');
    }
  }
  if (inTok === null && crTok === null && outTok === null) return null;
  return {
    promptTokens: (inTok || 0) + (crTok || 0),
    outputTokens: outTok || 0
  };
}

function extractTranscriptKpiTokens(transcriptPath) {
  try {
    if (!transcriptPath || typeof transcriptPath !== 'string') {
      return { turn1Tokens: 0, tokensTotal: 0 };
    }
    const isFull = /transcript_full\.jsonl$/i.test(transcriptPath);
    const compactCandidate = isFull ? path.join(path.dirname(transcriptPath), 'transcript.jsonl') : transcriptPath;
    const targetPath = fs.existsSync(compactCandidate) ? compactCandidate : transcriptPath;
    if (!fs.existsSync(targetPath)) {
      return { turn1Tokens: 0, tokensTotal: 0 };
    }
    const stat = fs.statSync(targetPath);
    if (!stat || stat.size <= 0) {
      return { turn1Tokens: 0, tokensTotal: 0 };
    }
    let turn1Tokens = 0;
    let latestPromptTokens = 0;
    let totalOutputTokens = 0;
    const fd = fs.openSync(targetPath, 'r');
    try {
      const scanBytes = Math.min(stat.size, 524288);
      if (stat.size > scanBytes) {
        const headSize = Math.min(stat.size, 65536);
        const headBuf = Buffer.allocUnsafe(headSize);
        fs.readSync(fd, headBuf, 0, headSize, 0);
        for (const rawLine of headBuf.toString('utf8').split(/\r?\n/)) {
          const parsed = parsePlannerResponseTokenLine(rawLine);
          if (parsed) {
            turn1Tokens = parsed.promptTokens + parsed.outputTokens;
            break;
          }
        }
      }
      const tailOffset = Math.max(0, stat.size - scanBytes);
      const tailBuf = Buffer.allocUnsafe(scanBytes);
      fs.readSync(fd, tailBuf, 0, scanBytes, tailOffset);
      const lines = tailBuf.toString('utf8').split(/\r?\n/);
      if (tailOffset > 0 && lines.length > 0) lines.shift();
      for (const rawLine of lines) {
        const parsed = parsePlannerResponseTokenLine(rawLine);
        if (!parsed) continue;
        const turnTotal = parsed.promptTokens + parsed.outputTokens;
        if (turn1Tokens === 0) turn1Tokens = turnTotal;
        latestPromptTokens = parsed.promptTokens;
        totalOutputTokens += parsed.outputTokens;
      }
    } finally {
      try { fs.closeSync(fd); } catch (err) { void err; }
    }
    const tokensTotal = Math.max(turn1Tokens, latestPromptTokens + totalOutputTokens);
    return {
      turn1Tokens: Math.max(0, Math.trunc(turn1Tokens)),
      tokensTotal: Math.max(0, Math.trunc(tokensTotal))
    };
  } catch (_) {
    return { turn1Tokens: 0, tokensTotal: 0 };
  }
}

function collectWaveMetricCounters(state, manifest, activeWaveNum, wpAfterPass) {
  const completedArr = Array.isArray(state && state.completed_steps) ? state.completed_steps : [];
  const failedStepNums = new Set();
  let retryCountMetric = 0;
  for (const cs of completedArr) {
    if (cs && (cs.status === 'FAILED' || Number(cs.previous_failures || 0) > 0) && cs.step != null) {
      failedStepNums.add(Number(cs.step));
    }
  }
  if (state && state.step_fail_counts && typeof state.step_fail_counts === 'object') {
    for (const [sKey, sMeta] of Object.entries(state.step_fail_counts)) {
      const cnt = sMeta ? Number(sMeta.count || 0) : 0;
      if (cnt > 0) {
        failedStepNums.add(Number(sKey));
        retryCountMetric += cnt;
      }
    }
  }
  retryCountMetric = Math.max(retryCountMetric, Number(manifest.failures || 0));
  const passedStepNums = new Set();
  for (const cs of completedArr) {
    if (cs && cs.status !== 'FAILED' && cs.step != null) {
      passedStepNums.add(Number(cs.step));
    }
  }
  if (Array.isArray(manifest.steps)) {
    for (const ms of manifest.steps) {
      if (ms && ms.step != null) passedStepNums.add(Number(ms.step));
    }
  }
  const firstPassStepsMetric = Array.from(passedStepNums).filter(n => !failedStepNums.has(n)).length;
  const stepsTotalMetric = Math.max(
    (state && state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps.length : 0,
    Number(manifest.total_steps || 0),
    passedStepNums.size
  );
  const activeWaveObj = (wpAfterPass && Array.isArray(wpAfterPass.waves))
    ? wpAfterPass.waves.find(w => Number(w.wave_num) === activeWaveNum)
    : null;
  const remPassesMetric = activeWaveObj ? (Number(activeWaveObj.remediation_pass_count) || 0) : 0;
  return {
    passedStepNums,
    retryCountMetric,
    firstPassStepsMetric,
    stepsTotalMetric,
    remPassesMetric
  };
}

function buildWaveKpiMetricsPayload(entry, state, activeWaveNum, passManifest = {}, wpAfterPass = null, verdictLabel = null, args = {}) {
  const manifest = (passManifest && typeof passManifest === 'object') ? passManifest : {};
  const counters = collectWaveMetricCounters(state, manifest, activeWaveNum, wpAfterPass);
  const planStartIso = (state && state.plan && state.plan.created_at) || manifest.started_at || manifest.created_at || null;
  const planStartMs = planStartIso ? Date.parse(planStartIso) : NaN;
  const durationMsMetric = Number.isFinite(planStartMs) ? Math.max(0, Date.now() - planStartMs) : 0;
  const kpiState = ensureKpiTelemetryState(state);
  let planBytesMetric = Number(
    (state && state.plan && Number.isFinite(Number(state.plan.plan_bytes)) && Number(state.plan.plan_bytes) > 0)
      ? state.plan.plan_bytes
      : (Number.isFinite(Number(kpiState.plan_bytes)) && Number(kpiState.plan_bytes) > 0 ? kpiState.plan_bytes : 0)
  );
  if (!planBytesMetric) {
    const pPath = (state && state.plan && state.plan.plan_path) || manifest.plan_path || '';
    if (pPath && !/^sqlite:/i.test(pPath) && fs.existsSync(pPath)) {
      try { planBytesMetric = fs.statSync(pPath).size; } catch (err) { void err; }
    } else if (state && state.plan && typeof state.plan.compiled_anir_md === 'string') {
      planBytesMetric = Buffer.byteLength(state.plan.compiled_anir_md, 'utf8');
    }
  }
  const manifestVerifyMs = Array.isArray(manifest.steps)
    ? manifest.steps.reduce((acc, s) => acc + (Number(s && s.verify_ms) || 0), 0)
    : 0;
  const verifyMsMetric = Math.max(0, Math.trunc(Number(kpiState.verify_ms_total) || 0), Math.trunc(manifestVerifyMs));
  const kpiTPath = resolveLiveOrExplicitTranscript(
    args || {},
    entry.workspaceRoot,
    (state && state.plan && state.plan.plan_path) || manifest.plan_path
  );
  const tokStats = extractTranscriptKpiTokens(kpiTPath);
  const tokensPerStepMetric = (counters.stepsTotalMetric > 0 && tokStats.tokensTotal > 0)
    ? Number((tokStats.tokensTotal / counters.stepsTotalMetric).toFixed(1))
    : 0;
  return {
    passedStepNums: counters.passedStepNums,
    metricsPayload: {
      feature: (state && state.active_feature) || manifest.feature || 'Completed Job',
      wave_num: activeWaveNum,
      executor_profile: (state && state.plan && state.plan.executor_profile) || manifest.executor_profile || 'helium',
      steps_total: counters.stepsTotalMetric,
      first_pass_steps: counters.firstPassStepsMetric,
      retry_count: counters.retryCountMetric,
      amendments_count: (state && state.sprint_amendments && Number(state.sprint_amendments.count)) || 0,
      remediation_passes: counters.remPassesMetric,
      defects_caught: null,
      defects_resolved: null,
      slice_cache_hits: null,
      duration_ms: durationMsMetric,
      turn1_tokens: tokStats.turn1Tokens,
      tokens_total: tokStats.tokensTotal,
      tokens_per_step: tokensPerStepMetric,
      self_heal_count: Math.max(0, Math.trunc(Number(kpiState.self_heal_count) || 0)),
      phase_transitions: Math.max(0, Math.trunc(Number(kpiState.phase_transitions) || 0)),
      plan_bytes: Math.max(0, Math.trunc(Number(planBytesMetric) || 0)),
      verify_ms_total: verifyMsMetric,
      xplan_verdict: verdictLabel || (state && state.xplan_verdict) || null
    }
  };
}

module.exports = {
  ensureKpiTelemetryState,
  setWorkflowPhase,
  recordKpiVerifyTiming,
  parsePlannerResponseTokenLine,
  extractTranscriptKpiTokens,
  buildWaveKpiMetricsPayload
};
