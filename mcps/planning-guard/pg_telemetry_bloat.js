/**
 * planning-guard v7.0.1 - L1 Telemetry Bloat & Stage 1 Alerting Module (pg_telemetry_bloat.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: Node builtins, ./pg_state, ./pg_telemetry_model, ./pg_telemetry_lineage)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const {
  BLOAT_THRESHOLD_BYTES,
  NEON_SNIPER_TURN_LIMIT,
  STAGE1_READ_SENTRY_LIMIT
} = require('./pg_state');
const { detectModelTelemetryFromTranscript } = require('./pg_telemetry_model');
const { resolveLiveOrExplicitTranscript } = require('./pg_telemetry_lineage');
const { scanTranscriptIncremental } = require('./pg_sg_scanner');

function emptyBloatTelemetry(thresholdBytes) {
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
    cleanTurnsSinceEof: 0,
    livePromptTokens: 0
  };
}

function scanTranscriptBloatTelemetry(transcriptPath) {
  const thresholdBytes = BLOAT_THRESHOLD_BYTES;
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return emptyBloatTelemetry(thresholdBytes);
  }
  try {
    const snap = scanTranscriptIncremental(transcriptPath);
    if (!snap.exists) return emptyBloatTelemetry(thresholdBytes);
    return {
      exists: true,
      transcriptBytes: snap.transcriptBytes,
      fullTranscriptBytes: snap.fullTranscriptBytes,
      effectiveBytes: snap.effectiveBytes,
      thresholdBytes,
      exceedsBloatThreshold: false,
      parentReadFileCalls: snap.parentReadFileCalls,
      plannerTurns: snap.plannerTurns,
      eofErrorCount: snap.eofErrorCount,
      recentEofCount: snap.recentEofCount,
      cleanTurnsSinceEof: snap.cleanTurnsSinceEof,
      livePromptTokens: snap.livePromptTokens
    };
  } catch (readErr) {
    void readErr;
    return emptyBloatTelemetry(thresholdBytes);
  }
}

function countResearchInheritInLine(rawLine) {
  const line = rawLine.trim();
  if (!line || !line.includes('invoke_subagent')) return 0;
  let hits = 0;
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
          hits++;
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
      hits++;
    }
  }
  return hits;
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
      count += countResearchInheritInLine(rawLine);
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
  if (state.stage === 'STAGE_1_DISCUSSION' && tel && (tel.isHelium || tel.isHydrogen)) {
    notices.push(`[STAGE_1_WRONG_MODEL_ADVISORY]: Active model is "${tel.rawLabel || 'Gemini Helium'}" in STAGE_1_DISCUSSION. Switch Model Selection to "Gemini 4 Neon (High)" for Stage 1 architecture discussion and cplan/nplan.`);
  }
  if (state.stage !== 'STAGE_2_EXECUTION' && (bloat.parentReadFileCalls >= STAGE1_READ_SENTRY_LIMIT || bloat.effectiveBytes >= BLOAT_THRESHOLD_BYTES)) {
    notices.push(`[STAGE_1_READ_SENTRY_ALERT]: Parent Stage 1 context has accumulated ${bloat.parentReadFileCalls} read_file call(s) and ${Math.round(bloat.effectiveBytes / 1024)} KB transcript volume. Offload multi-file reconnaissance (>4 files / >12 slices) to synchronous in-process MCP tools (workbench_fast_search, workbench_find_files, workbench_extract_signatures, workbench_get_symbol_body, sql_get_schema) + bounded read_file(StartLine, EndLine) slices (< 15 reads).`);
  }
  if (state.stage !== 'STAGE_2_EXECUTION' && tel.isNeon && bloat.plannerTurns > NEON_SNIPER_TURN_LIMIT) {
    notices.push(`[NEON_STAGE1_HYGIENE_ADVISORY]: ${tel.rawLabel || 'Gemini 4 Neon'} has accumulated ${bloat.plannerTurns} Stage 1 turns (> ${NEON_SNIPER_TURN_LIMIT}). Run "cplan" (then switch to the exact required dropdown: "Gemini Helium (High)" for HELIUM_HIGH steps or "Gemini Helium (Extra)" for HELIUM_XHIGH steps) or "/migrate" to preserve clean KV-cache headroom.`);
  }
  if (state.stage !== 'STAGE_2_EXECUTION') {
    const cloneWarn = detectStage1PlannerResearchClone(liveTPath, tel);
    if (cloneWarn.detected) {
      notices.push(cloneWarn.warning);
    }
  }
  return notices.length > 0 ? '\n' + notices.join('\n') : '';
}

module.exports = {
  scanTranscriptBloatTelemetry,
  detectStage1PlannerResearchClone,
  buildStage1TelemetryAlerts
};
