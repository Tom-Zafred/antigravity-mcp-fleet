'use strict';

/**
 * planning-guard v5.4.0 - L3 Step-Complete & Auto-Verify Handler Module (pg_handler_step.js)
 * Architecture: Flat 15-File Acyclic DAG (L3: imports strictly from ./policy_predicates, ./pg_state, ./pg_telemetry, ./pg_defects, ./pg_verifier, ./pg_compiler, ./pg_db)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { execSync, execFileSync } = require('node:child_process');
const policyPredicates = require('./policy_predicates');
const {
  CONTEXT_RADAR_PAUSE_BYTES,
  CONTEXT_RADAR_WARN_BYTES,
  HEAVY_HYDROGEN_UPSHIFT_BYTES,
  MODEL_TIER_DROPDOWN_MAP,
  NEON_CONTEXT_RADAR_WARN_BYTES,
  PROSE_TEST_CLAIM_REGEX,
  QUICK_FIX_DESTRUCTIVE_REGEX,
  QUICK_FIX_MINIFIED_FILE_REGEX,
  RECEIPTS_FILE,
  UNVERIFIED_PLACEBO_REGEX,
  archiveWaveManifest,
  auditTestDiffIntegrity,
  backupStepTargetFiles,
  checkNewRootPollution,
  checkStepScopeBoundaryFence,
  computeLanePartitionKey,
  computeReceiptSignature,
  detectNewShellDebrisRootFiles,
  evaluateXplanGate,
  extractModifiedTestFilesFromStatus,
  extractStepTargetRelPaths,
  findVcsRootUpwards,
  initSprintManifest,
  invalidateTreeHashCache,
  isSqliteOnlyMode,
  isSyntheticTestWorkspace,
  normaliseStepNumber,
  readSprintManifest,
  readVcsStatusRaw,
  resolveCompanionBundleSiblings,
  resolvePackageCompanionFiles,
  snapshotStepTargetFiles,
  snapshotWorkspaceCodeStatus,
  syncPlanMarkdownStep,
  syncWaveProgramState,
  verifyReceiptSignature,
  verifyStepTargetDeltas,
  writeSprintManifest
} = require('./pg_state');
const {
  auditDbHotfixDiffGuardrails,
  auditQuickFixDestructiveGuardrails,
  classifyStepModelTier,
  detectModelTelemetryFromTranscript,
  evaluateStepModelCompatibility,
  formatOperatorOptionsFooter,
  hasDisallowedStage2SubagentCall,
  hasDisallowedSvnSwarmOrWorktreeCall,
  isSvnOnlyWorkspace,
  resolveIncomingConversationId,
  resolveLiveOrExplicitTranscript,
  scanTranscriptBloatTelemetry
} = require('./pg_telemetry');
const {
  applyCompiledPatches,
  deduplicateStepOpsWithAutoApplied,
  evaluateStepHygieneChecks,
  evaluateStepMachineAsserts,
  evaluateStepPostChecks,
  evaluateStepSweepChecks,
  findOffendingCharPositions,
  formatStepDirectiveBlock,
  normalizeVerifyCmd,
  normalizeVerifyCmdForShell,
  parseHygieneDirective,
  parseSweepDirective,
  preLoadDiskTargets
} = require('./pg_compiler');
const pgDefects = require('./pg_defects');
const pgDb = require('./pg_db');

const MAX_AUTO_VERIFY_TIMEOUT_MS = 140000;
const VERIFIED_SUBCMD_CACHE = new Map();

const PARALLEL_NODE_WORKER_SRC = [
  "const fs = require('node:fs');",
  "const { spawn } = require('node:child_process');",
  "const payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');",
  "const jobs = Array.isArray(payload.jobs) ? payload.jobs : [];",
  "const timeoutMs = Math.max(100, Number(payload.timeoutMs) || 60000);",
  "const conc = Math.max(1, Math.min(4, Number(payload.concurrency) || 4, jobs.length || 1));",
  "const startMs = Date.now();",
  "const active = new Map();",
  "const outputs = new Array(jobs.length);",
  "let nextIdx = 0, aborted = false, timedOut = false, firstFail = null, finished = false, activeAtTimeout = [];",
  "function pushTailChunk(arr, stateObj, chunk) {",
  "  arr.push(chunk);",
  "  stateObj.bytes += chunk.length;",
  "  while (stateObj.bytes > 262144 && arr.length > 1) {",
  "    const dropped = arr.shift();",
  "    stateObj.bytes -= dropped.length;",
  "  }",
  "}",
  "function capStr(bufs) { return Buffer.concat(bufs).toString('utf8').slice(-262144); }",
  "function killAll() {",
  "  for (const ent of active.values()) {",
  "    try { ent.child.kill('SIGKILL'); } catch (sigErr) { void sigErr; try { ent.child.kill(); } catch (killErr) { void killErr; } }",
  "  }",
  "}",
  "function finish() {",
  "  if (finished) return;",
  "  finished = true;",
  "  clearTimeout(deadlineTimer);",
  "  const elapsedMs = Date.now() - startMs;",
  "  if (timedOut) {",
  "    const target = activeAtTimeout[0] || firstFail || { rawCmd: jobs[0] ? jobs[0].rawCmd : '', out: [], err: [] };",
  "    const activeCmds = activeAtTimeout.length > 0 ? activeAtTimeout.map(e => e.rawCmd).join(' && ') : target.rawCmd;",
  "    process.stdout.write(JSON.stringify({",
  "      ok: false, timedOut: true, elapsedMs, timeoutMs, failedSubCmd: activeCmds, exitCode: 124,",
  "      stdout: capStr(target.out || []), stderr: capStr(target.err || [])",
  "    }));",
  "    process.exit(124);",
  "  }",
  "  if (firstFail) {",
  "    process.stdout.write(JSON.stringify({",
  "      ok: false, timedOut: false, elapsedMs, timeoutMs, failedSubCmd: firstFail.rawCmd, exitCode: firstFail.code || 1,",
  "      stdout: firstFail.stdout, stderr: firstFail.stderr",
  "    }));",
  "    process.exit(firstFail.code || 1);",
  "  }",
  "  process.stdout.write(JSON.stringify({ ok: true, timedOut: false, elapsedMs, timeoutMs, results: outputs }));",
  "  process.exit(0);",
  "}",
  "const deadlineTimer = setTimeout(() => {",
  "  timedOut = true;",
  "  activeAtTimeout = Array.from(active.values());",
  "  killAll();",
  "  setTimeout(finish, 400).unref();",
  "}, timeoutMs);",
  "function pump() {",
  "  if (finished) return;",
  "  if ((aborted || timedOut || nextIdx >= jobs.length) && active.size === 0) { finish(); return; }",
  "  while (!aborted && !timedOut && active.size < conc && nextIdx < jobs.length) {",
  "    const idx = nextIdx++;",
  "    const job = jobs[idx];",
  "    const out = [], err = [], outState = { bytes: 0 }, errState = { bytes: 0 };",
  "    let child;",
  "    try {",
  "      child = spawn(process.execPath, job.args, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });",
  "    } catch (spawnErr) {",
  "      aborted = true;",
  "      firstFail = { idx, rawCmd: job.rawCmd, code: 1, stdout: '', stderr: String((spawnErr && spawnErr.message) || spawnErr) };",
  "      killAll();",
  "      if (active.size === 0) finish();",
  "      return;",
  "    }",
  "    const ent = { idx, rawCmd: job.rawCmd, child, out, err };",
  "    active.set(idx, ent);",
  "    if (child.stdout) child.stdout.on('data', d => pushTailChunk(out, outState, d));",
  "    if (child.stderr) child.stderr.on('data', d => pushTailChunk(err, errState, d));",
  "    let settled = false;",
  "    const onDone = (code, errObj) => {",
  "      if (settled) return;",
  "      settled = true;",
  "      active.delete(idx);",
  "      const sOut = capStr(out);",
  "      const sErr = capStr(err) + (errObj ? ('\\n' + String(errObj.message || errObj)) : '');",
  "      outputs[idx] = { rawCmd: job.rawCmd, stdout: sOut, stderr: sErr, code: code === null ? 1 : code };",
  "      if (!timedOut && (code !== 0 || errObj)) {",
  "        if (!aborted) {",
  "          aborted = true;",
  "          firstFail = { idx, rawCmd: job.rawCmd, code: (typeof code === 'number' && code !== 0) ? code : 1, stdout: sOut, stderr: sErr };",
  "          killAll();",
  "        }",
  "      }",
  "      pump();",
  "    };",
  "    child.on('error', e => onDone(1, e));",
  "    child.on('close', code => onDone(code, null));",
  "  }",
  "}",
  "pump();"
].join('\n');

const STEP_GATE_BLOCK_HINTS = {
  BLOCKED_BY_SHIFT_LEFT_QUALITY_GATE: 'Use Pure Vanilla JS (no jQuery/$(...)), replace U+2014 em-dashes with ASCII hyphens, or configure workspace_defaults.shift_left_mode="diff_only" / shift_left_exempt.',
  BLOCKED_BY_STALE_MINIFIED_BUNDLE: 'Rebuild companion .min.*/-mini.* bundle(s) or configure workspace_defaults.post_edit_minify_cmd / downstream [CMD].',
  BLOCKED_BY_AUTO_VERIFY_HYGIENE: 'Remove newly introduced UTF-8 BOM, U+2014 em-dash, or disallowed non-ASCII bytes, or configure workspace_defaults.bom="1" / BOM=1.',
  BLOCKED_BY_HYGIENE_GATE: 'Fix the reported hygiene violation on disk or amend [HYGIENE_k] via planning_amend_step(replace_hygiene).',
  BLOCKED_BY_GHOST_EDIT_GATE: 'Ensure declared [OP_k.m] target files have disk edits since step start, or prune unused targets via planning_amend_step.',
  BLOCKED_BY_UNDECLARED_FILE_MUTATION: 'Revert undeclared tracked edits or add the file via planning_amend_step(add_target_files).',
  BLOCKED_BY_ASSERTION_GATE: 'Update disk target to match [ASSERT_k] or amend assertions via planning_amend_step(replace_asserts).',
  BLOCKED_BY_SWEEP_GATE: 'Fix matching pattern(s) on disk or adjust [SWEEP_k] via planning_amend_step(replace_sweeps).',
  BLOCKED_BY_POST_CHECK_GATE: 'Fix the failed [POST_CHECK_k] disk target/condition or update [POST_CHECK_k] in the blueprint.',
  BLOCKED_BY_AUTO_VERIFY_SWEEP: 'Fix the workspace-default sweep match on disk before retrying step completion.',
  BLOCKED_BY_AUTO_VERIFY_FAILURE: 'Fix the failing verify command or syntax error reported above, or update via planning_amend_step(replace_verify_cmd).',
  BLOCKED_BY_STALE_RECEIPT_GATE: 'Re-run workbench_run_tests (or pass auto_verify: true) on the current working tree to mint a fresh receipt.',
  BLOCKED_BY_MISSING_FINAL_CODE_RECEIPT: 'Run workbench_run_tests or pass auto_verify: true so a VERIFIED_PASS receipt exists for the final code step.',
  BLOCKED_BY_UNBACKED_VERIFICATION_CLAIM: 'Run workbench_run_tests or pass auto_verify: true before claiming test verification in summary.',
  BLOCKED_BY_STEP_MODEL_SENTRY: 'Switch the model dropdown to the step required tier before calling planning_step_complete.',
  BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY: 'Switch from Neon to Hydrogen (or the step required tier) before completing Stage 2 execution.',
  BLOCKED_BY_RETIRED_OR_WEAK_MODEL: 'Switch to Gemini 4 Hydrogen (High/XHigh) or Gemini 4 Neon (High) before completing the step.'
};

function createStepCompleteHandler(deps = {}) {
  const safeDeps = (deps && typeof deps === 'object') ? deps : {};
  const assertKernelTriggersIntact = safeDeps.assertKernelTriggersIntact;
  const findLowestUncompletedStepNum = safeDeps.findLowestUncompletedStepNum;
  const collectStateTargetFiles = safeDeps.collectStateTargetFiles;
  const computeLaneAwareTreeHash = safeDeps.computeLaneAwareTreeHash;
  const readWsDefaultOpt = safeDeps.readWsDefaultOpt;
  const normaliseShiftLeftExemptList = safeDeps.normaliseShiftLeftExemptList;
  const isShiftLeftCodeFile = safeDeps.isShiftLeftCodeFile;
  const isShiftLeftExemptFile = safeDeps.isShiftLeftExemptFile;
  const findShiftLeftQualityViolations = safeDeps.findShiftLeftQualityViolations;
  const recordKpiVerifyTiming = safeDeps.recordKpiVerifyTiming;
  const saveWorkspaceState = safeDeps.saveWorkspaceState;
  const extractTargetFilesForStep = safeDeps.extractTargetFilesForStep;
  const safeRecordAuditEvent = safeDeps.safeRecordAuditEvent;
  const setWorkflowPhase = safeDeps.setWorkflowPhase;
  const createSliceCacheAdapter = safeDeps.createSliceCacheAdapter;

  function formatAutoVerifyFailureDiagnostic(vErr, maxChars = 2000) {
    const cap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 2000;
    const toStr = (val) => {
      if (val === null || val === undefined) return '';
      if (Buffer.isBuffer(val)) return val.toString('utf8');
      return String(val);
    };
    const isTimeout = Boolean(vErr && typeof vErr === 'object' && (vErr.code === 'ETIMEDOUT' || vErr.killed === true));
    const stdoutStr = vErr && typeof vErr === 'object' ? toStr(vErr.stdout) : '';
    const stderrStr = vErr && typeof vErr === 'object' ? toStr(vErr.stderr) : '';
    const msgStr = vErr && typeof vErr === 'object' ? toStr(vErr.message) : toStr(vErr);
    const combined = [stdoutStr, stderrStr].filter(s => s.trim().length > 0).join('\n') || msgStr;
    const trimmed = combined.trim();
    const lines = trimmed ? trimmed.replace(/\r\n/g, '\n').split('\n') : [];

    if (isTimeout) {
      const tMeta = [];
      if (Number.isFinite(Number(vErr.elapsedMs))) tMeta.push(`elapsedMs=${Math.round(Number(vErr.elapsedMs))}`);
      if (Number.isFinite(Number(vErr.timeoutMs))) tMeta.push(`timeoutMs=${Math.round(Number(vErr.timeoutMs))}`);
      const failedSub = vErr.failedSubCmd || vErr.cmd || '';
      if (failedSub) tMeta.push(`failedSubCmd=${String(failedSub).trim().slice(0, 180)}`);
      const timeoutHeader = `AUTO_VERIFY_TIMEOUT${tMeta.length > 0 ? ` (${tMeta.join(' | ')})` : ''}`;
      const tailLines = lines.filter(l => l.trim().length > 0).slice(-5);
      const timeoutMsg = tailLines.length > 0 ? `${timeoutHeader}\n${tailLines.join('\n')}` : timeoutHeader;
      if (timeoutMsg.length <= cap) return timeoutMsg;
      if (timeoutHeader.length >= cap) return timeoutHeader.slice(0, cap);
      const tailBudget = cap - timeoutHeader.length - 5;
      return tailBudget > 0 ? `${timeoutHeader}\n...\n${tailLines.join('\n').slice(-tailBudget)}` : timeoutHeader.slice(0, cap);
    }

    if (!trimmed) return '';

    const signalRx = /\b(?:AssertionError|SyntaxError|TypeError|ReferenceError|RangeError|ERR_ASSERTION|FAIL(?:ED)?)\b|\[(?:FAIL|ERR)(?:\s|\])|(?:Error|Expected|Actual):/;
    const hitIndices = [];
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (signalRx.test(ln) && !/\bFAILED:\s*0\b|\b0\s+fail/i.test(ln) && !/\bTOTAL\s+GATES\b|\bSponsored\b/i.test(ln)) {
        hitIndices.push(i);
      }
    }

    if (hitIndices.length === 0) {
      if (trimmed.length <= cap) return trimmed;
      return cap > 4 ? `...\n${trimmed.slice(-(cap - 4))}` : trimmed.slice(-cap);
    }

    const intervals = [];
    for (const idx of hitIndices) {
      const s = Math.max(0, idx - 1);
      const e = Math.min(lines.length - 1, idx + 6);
      if (intervals.length > 0 && s <= intervals[intervals.length - 1].e + 1) {
        intervals[intervals.length - 1].e = Math.max(intervals[intervals.length - 1].e, e);
      } else {
        intervals.push({ s, e });
      }
    }
    const hunks = intervals.map(iv => lines.slice(iv.s, iv.e + 1).join('\n'));
    let out = hunks.join('\n...\n');
    const lastCovered = intervals[intervals.length - 1].e;
    if (lastCovered < lines.length - 1 && out.length + 12 < cap) {
      const tailStart = Math.max(lastCovered + 1, lines.length - 4);
      const tailStr = lines.slice(tailStart).join('\n').trim();
      if (tailStr && out.length + tailStr.length + 5 <= cap) {
        out += `\n...\n${tailStr}`;
      }
    }
    if (out.length <= cap) return out;
    return cap > 4 ? `${out.slice(0, cap - 4)}\n...` : out.slice(0, cap);
  }

  function formatCompactVerifySummary(rawStdout, passedCount = 0, maxChars = 160) {
    const cap = Number.isInteger(maxChars) && maxChars >= 24 ? maxChars : 160;
    const raw = Buffer.isBuffer(rawStdout) ? rawStdout.toString('utf8') : String(rawStdout || '');
    const clean = raw.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
    const lines = clean
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map(l => l.replace(/\|/g, '/').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (lines.length === 0) {
      const fb = `${Math.max(0, Number(passedCount) || 0)} passed`;
      return fb.length <= cap ? fb : `${fb.slice(0, Math.max(1, cap - 3))}...`;
    }
    const summaryRx = /\b(?:TOTAL\s+GATES|PASSED|FAIL(?:ED)?|ALL\s+\d+|VERIFIED|SUMMARY|CHECKS?\s+OK)\b|\d+\s*\/\s*\d+/i;
    const summaryHits = lines.filter(l => summaryRx.test(l));
    const chosen = summaryHits.length > 0 ? summaryHits.slice(-2) : lines.slice(-2);
    let joined = chosen.join('; ');
    if (joined.length > cap && chosen.length > 1) {
      joined = chosen[chosen.length - 1];
    }
    if (joined.length <= cap) return joined;
    return `${joined.slice(0, Math.max(1, cap - 3))}...`;
  }

  function splitSafeVerifyAndChain(cmdStr) {
    const raw = String(cmdStr || '').trim();
    if (!raw) return [];
    const parts = [];
    let buf = '';
    let quote = null;
    let escaped = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (escaped) {
        buf += ch;
        escaped = false;
        continue;
      }
      if (quote === '"' && ch === '\\') {
        buf += ch;
        escaped = true;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        buf += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        buf += ch;
        continue;
      }
      if (ch === '&' && raw[i + 1] === '&') {
        const seg = buf.trim();
        if (!seg) return [raw];
        parts.push(seg);
        buf = '';
        i++;
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<' || ch === '(' || ch === ')' || ch === '`') {
        return [raw];
      }
      buf += ch;
    }
    if (quote) return [raw];
    const tail = buf.trim();
    if (!tail) return [raw];
    parts.push(tail);
    return parts;
  }

  function parseVerifyArgvTokens(cmdStr) {
    const s = String(cmdStr || '').trim();
    if (!s) return [];
    const tokens = [];
    let cur = '';
    let inTok = false;
    let quote = null;
    let escaped = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (escaped) {
        cur += ch;
        escaped = false;
        inTok = true;
        continue;
      }
      if (quote === '"' && ch === '\\') {
        escaped = true;
        inTok = true;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        else cur += ch;
        inTok = true;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        inTok = true;
        continue;
      }
      if (/\s/.test(ch)) {
        if (inTok) {
          tokens.push(cur);
          cur = '';
          inTok = false;
        }
        continue;
      }
      cur += ch;
      inTok = true;
    }
    if (quote) return null;
    if (inTok) tokens.push(cur);
    return tokens;
  }

  function normaliseCheckedTargetKey(absPath) {
    const resolved = path.resolve(String(absPath || ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  function isRedundantNodeCheckSubCmd(subCmd, verifyCwd, checkedJsTargets) {
    if (!(checkedJsTargets instanceof Set) || checkedJsTargets.size === 0) return false;
    const tokens = parseVerifyArgvTokens(subCmd);
    if (!tokens || tokens.length < 3) return false;
    if (!/^node(?:\.exe)?$/i.test(path.basename(tokens[0]))) return false;
    if (tokens[1] !== '--check' && tokens[1] !== '-c') return false;
    const fileArgs = tokens.slice(2);
    if (fileArgs.length === 0) return false;
    for (const arg of fileArgs) {
      if (!arg || arg.startsWith('-') || /[*?[\]{}]/.test(arg)) return false;
      const full = path.isAbsolute(arg) ? path.resolve(arg) : path.resolve(verifyCwd, arg);
      if (!checkedJsTargets.has(normaliseCheckedTargetKey(full))) return false;
    }
    return true;
  }

  function extractParallelNodeScriptJob(subCmd, verifyCwd) {
    const tokens = parseVerifyArgvTokens(subCmd);
    if (!tokens || tokens.length < 2) return null;
    if (!/^node(?:\.exe)?$/i.test(path.basename(tokens[0]))) return null;
    const scriptTok = tokens[1];
    if (!scriptTok || scriptTok.startsWith('-') || !/\.(?:js|mjs|cjs)$/i.test(scriptTok)) return null;
    const normScript = scriptTok.replace(/\\/g, '/');
    if (/(?:^|\/)(?:install|align_fleet_versions|build|minify|deploy|setup|init|clean|verify_release_readiness|verify_all|verify_public_fleet|test_all)[^/]*\.(?:js|mjs|cjs)$/i.test(normScript)) {
      return null;
    }
    const isReadOnlySuite = /(?:^|\/)(?:verify|test|lint|check|audit|benchmark)[^/]*\.(?:js|mjs|cjs)$/i.test(normScript) ||
      /(?:^|\/)tests\/[^/]+\.(?:js|mjs|cjs)$/i.test(normScript);
    if (!isReadOnlySuite) return null;
    const restArgs = tokens.slice(2);
    for (const a of restArgs) {
      if (/^--?(?:write|fix|install|refresh|refresh-checksums|clean|init|update|sync|deploy|reset|apply|delete|remove|prune|migrate|commit)$/i.test(a)) {
        return null;
      }
    }
    const fullScript = path.isAbsolute(scriptTok) ? path.resolve(scriptTok) : path.resolve(verifyCwd, scriptTok);
    return {
      rawCmd: subCmd,
      scriptKey: normaliseCheckedTargetKey(fullScript),
      args: tokens.slice(1)
    };
  }

  function runParallelNodeVerifyBatch(jobs, verifyCwd, timeoutMs) {
    const batchStartMs = Date.now();
    const clampedTimeout = Math.max(100, Math.round(Number(timeoutMs) || 60000));
    const payload = JSON.stringify({
      jobs: jobs.map(j => ({ rawCmd: j.rawCmd, args: j.args })),
      timeoutMs: clampedTimeout,
      concurrency: Math.min(4, jobs.length)
    });
    let rawOut = '';
    try {
      rawOut = execFileSync(process.execPath, ['-e', PARALLEL_NODE_WORKER_SRC], {
        cwd: verifyCwd,
        input: payload,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: clampedTimeout + 3000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true
      }).toString('utf8');
    } catch (execErr) {
      const errStdout = execErr && execErr.stdout ? execErr.stdout.toString('utf8').trim() : '';
      let parsed = null;
      if (errStdout) {
        try { parsed = JSON.parse(errStdout); } catch (parseErr) { void parseErr; }
      }
      if (parsed && parsed.timedOut) {
        const tErr = new Error(`AUTO_VERIFY_TIMEOUT: ${parsed.failedSubCmd || 'parallel verify'}`);
        tErr.code = 'ETIMEDOUT';
        tErr.killed = true;
        tErr.elapsedMs = parsed.elapsedMs;
        tErr.timeoutMs = parsed.timeoutMs || clampedTimeout;
        tErr.failedSubCmd = parsed.failedSubCmd || jobs.map(j => j.rawCmd).join(' && ');
        tErr.stdout = parsed.stdout || '';
        tErr.stderr = parsed.stderr || '';
        throw tErr;
      }
      if (parsed && parsed.ok === false) {
        const fErr = new Error(`Command failed: ${parsed.failedSubCmd || 'parallel verify'}`);
        fErr.status = Number.isFinite(Number(parsed.exitCode)) ? Number(parsed.exitCode) : 1;
        fErr.failedSubCmd = parsed.failedSubCmd || '';
        fErr.stdout = parsed.stdout || '';
        fErr.stderr = parsed.stderr || '';
        throw fErr;
      }
      if (execErr && (execErr.code === 'ETIMEDOUT' || execErr.killed === true)) {
        execErr.code = 'ETIMEDOUT';
        execErr.elapsedMs = Date.now() - batchStartMs;
        execErr.timeoutMs = clampedTimeout;
        execErr.failedSubCmd = jobs.map(j => j.rawCmd).join(' && ');
      }
      throw execErr;
    }
    const parsedOk = rawOut.trim() ? JSON.parse(rawOut.trim()) : { results: [] };
    return Array.isArray(parsedOk.results) ? parsedOk.results : [];
  }

  function truncateUtf8ToBytes(str, maxBytes) {
    const s = String(str || '');
    if (maxBytes <= 0) return '';
    if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
    let lo = 0, hi = s.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      let candidate = s.slice(0, mid);
      const lastCode = candidate.charCodeAt(candidate.length - 1);
      if (lastCode >= 0xD800 && lastCode <= 0xDBFF) candidate = candidate.slice(0, -1);
      if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    let out = s.slice(0, lo);
    if (out.length > 0) {
      const lc = out.charCodeAt(out.length - 1);
      if (lc >= 0xD800 && lc <= 0xDBFF) out = out.slice(0, -1);
    }
    return out;
  }

  function capStepCompleteOutput(outputText, maxBytes = 10240) {
    let text = String(outputText || '');
    const limit = Number.isInteger(maxBytes) && maxBytes > 256 ? maxBytes : 10240;
    if (Buffer.byteLength(text, 'utf8') <= limit) return text;

    const ctxStart = text.indexOf('[NEXT_STEP_CONTEXT');
    const sliceFallbackStart = ctxStart === -1 ? text.indexOf('[TARGET_SLICE:') : -1;
    const blockStart = ctxStart !== -1 ? ctxStart : sliceFallbackStart;
    if (blockStart !== -1) {
      const afterStart = text.slice(blockStart);
      const endMatch = afterStart.match(/\n(?=\[(?:STEP_MICRO\s|CONTRACT:|ASSERT:|HYGIENE:|SWEEP:|NO_COLLISION:|PROBE:|FAST_VERIFY:|VERIFY:|COMPLETE:|CONTEXT_RADAR:|API_EOF_STORM:|OPERATOR_OPTIONS|NEXT_STEP_GUIDE|LOOP\]|LOCKED\]|GOAL ACHIEVED\]|XPLAN_GATE:))/);
      const blockEnd = endMatch ? blockStart + endMatch.index : text.length;
      const blockBody = text.slice(blockStart, blockEnd);
      const sliceHeaders = (blockBody.match(/\[TARGET_SLICE:[^\n\]]+\]/g) || []);
      if (sliceHeaders.length > 2) {
        const firstSliceIdx = blockBody.indexOf('[TARGET_SLICE:');
        const secondSliceIdx = blockBody.indexOf('[TARGET_SLICE:', firstSliceIdx + 14);
        const lastSliceIdx = blockBody.lastIndexOf('[TARGET_SLICE:');
        const lastSliceEndMatch = blockBody.slice(lastSliceIdx + 14).indexOf('\n[TARGET_SLICE:');
        const prefixPart = secondSliceIdx !== -1 ? blockBody.slice(0, secondSliceIdx) : blockBody.slice(0, firstSliceIdx);
        const tailSlice = lastSliceEndMatch === -1 ? blockBody.slice(lastSliceIdx) : '';
        const omittedCount = secondSliceIdx !== -1
          ? sliceHeaders.length - (tailSlice ? 2 : 1)
          : sliceHeaders.length - (tailSlice ? 1 : 0);
        const midPointer = `[TARGET_SLICES_TRIMMED: ${omittedCount} middle slice(s) omitted for 10KB cap; use planning_get_step(include_slices=true) or read_file]\n`;
        const trimmedSlicesBlock = prefixPart + midPointer + tailSlice;
        const candidate = text.slice(0, blockStart) + trimmedSlicesBlock + text.slice(blockEnd);
        if (Buffer.byteLength(candidate, 'utf8') <= limit) return candidate;
        text = candidate;
      }
      const curCtxStart = text.indexOf('[NEXT_STEP_CONTEXT');
      const curFallbackStart = curCtxStart === -1 ? text.indexOf('[TARGET_SLICE:') : -1;
      const curStart = curCtxStart !== -1 ? curCtxStart : curFallbackStart;
      if (curStart !== -1 && Buffer.byteLength(text, 'utf8') > limit) {
        const curAfter = text.slice(curStart);
        const curEndM = curAfter.match(/\n(?=\[(?:STEP_MICRO\s|CONTRACT:|ASSERT:|HYGIENE:|SWEEP:|NO_COLLISION:|PROBE:|FAST_VERIFY:|VERIFY:|COMPLETE:|CONTEXT_RADAR:|API_EOF_STORM:|OPERATOR_OPTIONS|NEXT_STEP_GUIDE|LOOP\]|LOCKED\]|GOAL ACHIEVED\]|XPLAN_GATE:))/);
        const curEnd = curEndM ? curStart + curEndM.index : text.length;
        const headersSummary = sliceHeaders.length > 0 ? ` (${sliceHeaders.slice(0, 6).join('; ')})` : '';
        const compactMarker = `[NEXT_STEP_CONTEXT_TRIMMED: omitted for 10KB cap${headersSummary}; use planning_get_step(include_slices=true) or read_file]`;
        text = text.slice(0, curStart) + compactMarker + text.slice(curEnd);
        if (Buffer.byteLength(text, 'utf8') <= limit) return text;
      }
    }

    const lines = text.split('\n');
    let headEnd = 0;
    for (let i = 0; i < Math.min(lines.length, 6); i++) {
      const ln = lines[i];
      if (i === 0 || /^\[(?:TRUTH_ATTESTATION:|VERIFY:|DB_HOTFIX)/.test(ln) || ln.trim() === '') {
        headEnd = i + 1;
      } else {
        break;
      }
    }
    if (headEnd === 0 && lines.length > 0) headEnd = 1;

    const isProtectedControlLine = (ln) => /^(?:\[(?:LOOP\]|LOCKED\]|GOAL ACHIEVED\]|XPLAN_GATE:|CONTEXT_RADAR:|API_EOF_STORM:|OPERATOR_OPTIONS|NEXT_STEP_GUIDE|POST_SPRINT_|WAVE_ARCHIVED:|ENCYCLOPEDIA_COMPOUND_CHECK:|PHASE_MODEL_SWITCH_DIRECTIVE:|NEXT_STEP_MODEL:)|-\s+(?:RECOMMENDED|ALTERNATIVES|DO_NOT_RUN):|To execute the next step|To continue, developer|Switch Model Selection)/.test(ln);

    const headLines = lines.slice(0, headEnd);
    const middleLines = [];
    const footerLines = [];
    for (let i = headEnd; i < lines.length; i++) {
      if (isProtectedControlLine(lines[i])) footerLines.push(lines[i]);
      else middleLines.push(lines[i]);
    }

    const headStr = headLines.join('\n');
    const footerStr = footerLines.length > 0 ? '\n' + footerLines.join('\n') : '';
    const marker = '\n[OUTPUT_TRIMMED_TO_10KB_CAP: middle body omitted; see plan.md or planning_get_step]';
    const fixedBytes = Buffer.byteLength(headStr, 'utf8') + Buffer.byteLength(footerStr, 'utf8') + Buffer.byteLength(marker, 'utf8');
    if (fixedBytes < limit) {
      const midBudget = limit - fixedBytes - 1;
      const keptMid = [];
      let used = 0;
      for (const ml of middleLines) {
        const b = Buffer.byteLength(ml, 'utf8') + 1;
        if (used + b > midBudget) break;
        keptMid.push(ml);
        used += b;
      }
      const midPart = keptMid.length > 0 ? '\n' + keptMid.join('\n') : '';
      const finalOut = `${headStr}${midPart}${marker}${footerStr}`;
      if (Buffer.byteLength(finalOut, 'utf8') <= limit) return finalOut;
    }

    const headBudget = Math.max(0, limit - Buffer.byteLength(footerStr, 'utf8') - Buffer.byteLength(marker, 'utf8'));
    const compactHead = truncateUtf8ToBytes(headStr, headBudget);
    const fallbackOut = `${compactHead}${marker}${footerStr}`;
    if (Buffer.byteLength(fallbackOut, 'utf8') <= limit) return fallbackOut;
    return truncateUtf8ToBytes(fallbackOut, limit);
  }

  function buildDeclaredStepOpLineRanges(plan, stepNum, appliedOpIds = []) {
    if (!plan || !stepNum) return [];
    const appliedSet = new Set((Array.isArray(appliedOpIds) ? appliedOpIds : []).map(x => String(x || '').toUpperCase()));
    const out = [];
    const irOps = Array.isArray(plan.ir_ops) ? plan.ir_ops : [];
    const stepSeqCounter = new Map();
    for (let i = 0; i < irOps.length; i++) {
      const op = irOps[i];
      if (!op || typeof op !== 'object') continue;
      const sNum = Math.max(1, parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? 1).replace(/^S/i, ''), 10) || 1);
      const nextIdx = (stepSeqCounter.get(sNum) || 0) + 1;
      stepSeqCounter.set(sNum, nextIdx);
      if (sNum !== stepNum) continue;
      const verb = String(op.verb || 'EDIT').toUpperCase();
      if (verb === 'DELETE') continue;
      const rawSeq = op.seq ?? op.opId ?? op.op_id ?? op.opCode ?? op.op_code;
      const normSeq = (rawSeq !== undefined && rawSeq !== null && String(rawSeq).trim())
        ? String(rawSeq).replace(/^OP_/i, '').trim()
        : `${sNum}.${nextIdx}`;
      const normId = `OP_${normSeq.includes('.') ? normSeq : `${sNum}.${normSeq}`}`.toUpperCase();
      if (appliedSet.has(normId)) continue;
      const relFile = String(op.file || op.targetFile || op.target_file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
      let startLine = Number.isFinite(Number(op.startLine ?? op.start_line)) ? parseInt(op.startLine ?? op.start_line, 10) : null;
      let endLine = Number.isFinite(Number(op.endLine ?? op.end_line)) ? parseInt(op.endLine ?? op.end_line, 10) : startLine;
      if (!startLine && op.lines) {
        const lm = String(op.lines).trim().match(/^L?(\d+)(?:-L?(\d+))?$/i);
        if (lm) {
          startLine = parseInt(lm[1], 10);
          endLine = lm[2] ? parseInt(lm[2], 10) : startLine;
        }
      }
      if (relFile && Number.isInteger(startLine) && startLine >= 1) {
        out.push({ opId: normId || null, relFile, startLine, endLine: Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine });
      }
    }
    const stepOps = (plan.anir_ops_by_step && Array.isArray(plan.anir_ops_by_step[stepNum])) ? plan.anir_ops_by_step[stepNum] : [];
    for (const rawOp of stepOps) {
      const s = String(rawOp || '');
      const idM = s.match(/^\[(OP_[0-9.]+):/i);
      if (idM && appliedSet.has(idM[1].toUpperCase())) continue;
      if (s.startsWith('[OP_')) out.push(s);
    }
    return out;
  }

  function resolveStepMicroBanner(workspaceRoot, targetStepNum, state) {
    try {
      const activePlanNonce = (state && (state.plan_nonce || (state.plan && state.plan.plan_nonce))) || undefined;
      const activeWaveNum = (state && ((state.plan && state.plan.wave_num) || (state.wave_program && state.wave_program.active_wave))) || undefined;
      const micro = pgDb.getStepMicroPayload(workspaceRoot, targetStepNum, {
        state,
        planNonce: activePlanNonce,
        waveNum: activeWaveNum
      });
      if (micro && micro.ok && micro.source === 'sqlite' && micro.anirText) {
        return `\n${micro.anirText}`;
      }
      if (micro && micro.sqliteNonceMismatch) {
        return `\n[SQLITE_SYNC_STALE: FALLBACK=state | EXPECTED_NONCE=${activePlanNonce || 'NONE'} | SQLITE_NONCE=${micro.sqlitePlanNonce || 'NONE'}]`;
      }
    } catch (microErr) {
      void microErr;
    }
    return '';
  }

  function recordStepGateBlock(state, stepNum, blockCode, detail = '') {
    if (!state || typeof state !== 'object' || !blockCode) return '';
    if (!state.step_gate_blocks || typeof state.step_gate_blocks !== 'object') {
      state.step_gate_blocks = {};
    }
    const key = String(stepNum || 1);
    const prev = state.step_gate_blocks[key];
    const nextCount = (prev && prev.code === blockCode) ? ((Number(prev.count) || 1) + 1) : 1;
    state.step_gate_blocks[key] = {
      code: blockCode,
      count: nextCount,
      last_detail: String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 240),
      updated_at: new Date().toISOString()
    };
    if (nextCount < 2) return '';
    let hint = STEP_GATE_BLOCK_HINTS[blockCode];
    if (!hint) {
      const remMatch = String(detail || '').match(/\*Remediation\*:\s*([^\n]+)/i);
      hint = remMatch ? remMatch[1].replace(/\s+/g, ' ').trim().slice(0, 180) : 'Resolve the reported gate requirement or use planning_amend_step without inspecting MCP internals.';
    }
    return `[GATE_REPEAT_DIAGNOSTIC: code=${blockCode} | count=${nextCount} | hint=${hint}]`;
  }

  function clearStepGateBlocks(state, stepNum) {
    if (!state || !state.step_gate_blocks || typeof state.step_gate_blocks !== 'object') return;
    if (stepNum === undefined || stepNum === null) {
      state.step_gate_blocks = {};
      return;
    }
    delete state.step_gate_blocks[String(stepNum)];
  }

  function findStepBaselineEntry(stepSnap, workspaceRoot, relOrAbs) {
    if (!stepSnap || typeof stepSnap !== 'object' || !relOrAbs) return null;
    if (Object.prototype.hasOwnProperty.call(stepSnap, relOrAbs)) return stepSnap[relOrAbs];
    const normInput = String(relOrAbs).trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    let relFromWsLower = '';
    if (workspaceRoot) {
      const full = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(workspaceRoot, relOrAbs);
      relFromWsLower = path.relative(path.resolve(workspaceRoot), full).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    }
    for (const [k, v] of Object.entries(stepSnap)) {
      const kn = String(k || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (kn === normInput || (relFromWsLower && kn === relFromWsLower)) return v;
    }
    return null;
  }

  function extractAddedLinesFromBaseline(baselineText, currentText) {
    const normText = (s) => {
      let out = String(s || '');
      if (out.charCodeAt(0) === 0xFEFF) out = out.slice(1);
      return out.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    };
    const oldLines = normText(baselineText).split('\n');
    const newLines = normText(currentText).split('\n');
    let p = 0;
    while (p < oldLines.length && p < newLines.length && oldLines[p] === newLines[p]) p++;
    let oEnd = oldLines.length - 1;
    let nEnd = newLines.length - 1;
    while (oEnd >= p && nEnd >= p && oldLines[oEnd] === newLines[nEnd]) {
      oEnd--;
      nEnd--;
    }
    const oldMid = oldLines.slice(p, oEnd + 1);
    const newMid = newLines.slice(p, nEnd + 1);
    if (newMid.length === 0) return '';
    if (oldMid.length === 0) return newMid.join('\n');

    const m = oldMid.length;
    const n = newMid.length;
    const added = [];
    if (m * n <= 500000) {
      const stride = n + 1;
      const dp = new Int32Array((m + 1) * stride);
      for (let i = m - 1; i >= 0; i--) {
        const rowOff = i * stride;
        const nextRowOff = (i + 1) * stride;
        for (let j = n - 1; j >= 0; j--) {
          if (oldMid[i] === newMid[j]) {
            dp[rowOff + j] = 1 + dp[nextRowOff + j + 1];
          } else {
            const down = dp[nextRowOff + j];
            const right = dp[rowOff + j + 1];
            dp[rowOff + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (oldMid[i] === newMid[j]) {
          i++;
          j++;
        } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
          i++;
        } else {
          added.push(newMid[j]);
          j++;
        }
      }
      while (j < n) {
        added.push(newMid[j++]);
      }
    } else {
      const oldCounts = new Map();
      for (const line of oldMid) {
        oldCounts.set(line, (oldCounts.get(line) || 0) + 1);
      }
      for (const line of newMid) {
        const rem = oldCounts.get(line) || 0;
        if (rem > 0) oldCounts.set(line, rem - 1);
        else added.push(line);
      }
    }
    return added.join('\n');
  }

  function isMinifyScriptCmd(cmdStr) {
    return /\b(?:minify|minifier|terser|uglifyjs?|esbuild|webpack|rollup|vite\s+build|parcel|gulp|grunt|asset_minimiser)\b|(?:^|[\\/\s"'])(?:minify|build[-_.]?min|pack[-_.]?assets?|asset[-_.]?min)[^\\/\s"']*\.(?:js|mjs|cjs|ps1|sh)\b/i.test(String(cmdStr || ''));
  }

  function handleStepComplete(args, entry, state) {
    const stepRef = { stepNum: null };
    const res = executeStepCompleteCore(args, entry, state, stepRef);
    const effectiveStepNum = stepRef.stepNum || normaliseStepNumber(args.step_number !== undefined ? args.step_number : args.step, 1);
    if (res && res.isError && res.content && res.content[0] && typeof res.content[0].text === 'string') {
      const m = res.content[0].text.match(/\*\*(BLOCKED_BY_[A-Z0-9_]+)\*\*/);
      if (m && m[1] && m[1] !== 'BLOCKED_BY_KERNEL_TRIGGER_TAMPERED' && m[1] !== 'BLOCKED_BY_AUDIT_CHAIN_TAMPERED') {
        const diagLine = recordStepGateBlock(state, effectiveStepNum, m[1], res.content[0].text);
        saveWorkspaceState(entry);
        if (diagLine) {
          return {
            ...res,
            content: [{ ...res.content[0], text: `${res.content[0].text}\n\n${diagLine}` }, ...res.content.slice(1)]
          };
        }
      }
    }
    return res;
  }

  function executeStepCompleteCore(args, entry, state, stepRef = null) {
    if (state.stage !== 'STAGE_2_EXECUTION') {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[WARN] Gate is not currently in STAGE_2_EXECUTION (current: ${state.stage}).\n*Remediation*: Unlock execution via \`planning_approve_execution\` ("go", "go <N>", or "go all") before completing steps.`
        }]
      };
    }

    const stepTrigBlock = assertKernelTriggersIntact(entry.workspaceRoot);
    if (stepTrigBlock) return stepTrigBlock;

    const completedList = state.completed_steps || [];
    const plannedStepsForBounds = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [];
    const defaultNextStepNum = findLowestUncompletedStepNum(plannedStepsForBounds, completedList);
    if (stepRef) stepRef.stepNum = defaultNextStepNum;
    const rawStepInputs = (Array.isArray(args.steps_completed) && args.steps_completed.length > 0)
      ? args.steps_completed
      : ((args.step_number !== undefined || args.step !== undefined)
        ? [args.step_number !== undefined ? args.step_number : args.step]
        : [defaultNextStepNum]);
    if (plannedStepsForBounds.length > 0) {
      const outOfRangeSteps = [];
      for (const rawStepVal of rawStepInputs) {
        const parsedStep = (typeof rawStepVal === 'number')
          ? rawStepVal
          : Number(String(rawStepVal == null ? '' : rawStepVal).trim().replace(/^S/i, ''));
        if (!Number.isInteger(parsedStep) || parsedStep < 1 || parsedStep > plannedStepsForBounds.length) {
          outOfRangeSteps.push(String(rawStepVal));
        }
      }
      if (outOfRangeSteps.length > 0) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_STEP_OUT_OF_RANGE**: Requested step(s) [${outOfRangeSteps.join(', ')}] outside active plan bounds (1..${plannedStepsForBounds.length}).\n\n*Remediation*: Pass a valid 1-indexed step number between 1 and ${plannedStepsForBounds.length}.`
          }]
        };
      }
    }
    const batchSteps = (Array.isArray(args.steps_completed) && args.steps_completed.length > 0)
      ? args.steps_completed.map(n => normaliseStepNumber(n, 1))
      : [normaliseStepNumber(args.step_number !== undefined ? args.step_number : args.step, defaultNextStepNum)];
    const completedStepNumSet = new Set(
      completedList
        .filter(s => s && s.status !== 'FAILED')
        .map(s => Number(s.step))
        .filter(n => Number.isInteger(n) && n >= 1)
    );
    const priorInBatchSet = new Set();
    for (const s of batchSteps) {
      if (!completedStepNumSet.has(s)) {
        const missingPrereqs = [];
        for (let p = 1; p < s; p++) {
          if (!completedStepNumSet.has(p) && !priorInBatchSet.has(p)) {
            missingPrereqs.push(p);
          }
        }
        if (missingPrereqs.length > 0) {
          const doneSorted = Array.from(completedStepNumSet).sort((a, b) => a - b);
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_STEP_OUT_OF_ORDER**: Cannot complete Step ${s} before prerequisite step(s) [${missingPrereqs.join(', ')}] are completed (completed: [${doneSorted.join(', ') || 'none'}]).\n\n*Remediation*: Complete Step ${missingPrereqs[0]} first (or pass \`steps_completed: [${missingPrereqs[0]}, ..., ${s}]\`) before completing Step ${s}.`
            }]
          };
        }
      }
      priorInBatchSet.add(s);
    }
    const stepNum = batchSteps[batchSteps.length - 1];
    if (stepRef) stepRef.stepNum = stepNum;
    const summary = String(args.step_summary || args.summary || args.description || 'Step executed successfully').trim();
    const verificationProof = args.verification_proof ? String(args.verification_proof).trim() : null;
    const stepFlags = (state.plan && state.plan.step_complete_flags && state.plan.step_complete_flags[stepNum]) || {};
    const effectiveAutoVerify = args.auto_verify !== undefined ? (args.auto_verify === true) : (stepFlags.auto_verify === true);
    const effectiveVerifyTreeChange = args.verify_tree_change !== undefined ? (args.verify_tree_change === true) : (stepFlags.verify_tree_change === true);
    const effectiveSkipDeltaCheck = args.skip_delta_check !== undefined ? (args.skip_delta_check === true) : (stepFlags.skip_delta_check === true);

    // NEW-2: Anti-Placebo Step Verification Gate
    if (UNVERIFIED_PLACEBO_REGEX.test(summary)) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_UNVERIFIED_STEP_COMPLETION**: Step ${stepNum} summary contains deferred or unverified placebo tokens ("${summary}").\n\n*Remediation*: Complete and verify the implementation before calling \`planning_step_complete\`, or call \`planning_step_fail\` if blocked.`
        }]
      };
    }
    const currentStepOps = (state.plan && state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[stepNum]) || [];
    const stepRelTargetsEarly = extractStepTargetRelPaths(currentStepOps, state.plan && state.plan.compiled_patches, stepNum);

    // Anti-Ghost-Edit Gate: Verify planned target files on disk actually changed
    let modifiedTargetCount = 0;
    if (state.step_file_baselines && state.step_file_baselines[stepNum]) {
      const unchangedFiles = verifyStepTargetDeltas(entry.workspaceRoot, state.step_file_baselines[stepNum]);
      const totalTrackedTargets = Object.keys(state.step_file_baselines[stepNum]).length;
      modifiedTargetCount = Math.max(0, totalTrackedTargets - unchangedFiles.length);
      if (!effectiveSkipDeltaCheck && totalTrackedTargets > 0 && unchangedFiles.length === totalTrackedTargets) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_GHOST_EDIT_GATE**: Step ${stepNum} targets (${unchangedFiles.join(', ')}) have 0 byte modifications on disk since step start.\n\n*Remediation*: Apply the planned code edits before calling \`planning_step_complete\`.`
          }]
        };
      }
    }

    const isMockWs = /__mock/i.test(entry.workspaceRoot) || !fs.existsSync(entry.workspaceRoot);
    const sharedVcsRoot = (!isMockWs && !isSyntheticTestWorkspace(entry.workspaceRoot))
      ? (findVcsRootUpwards(entry.workspaceRoot) || entry.workspaceRoot)
      : entry.workspaceRoot;
    invalidateTreeHashCache(entry.workspaceRoot);
    let sharedVcsStatus = isMockWs ? null : readVcsStatusRaw(sharedVcsRoot);
    const laneTargetFiles = collectStateTargetFiles(state, entry.workspaceRoot);
    const laneTargetLowerSet = new Set(laneTargetFiles.map(f => String(f).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()));
    let { fullTreeHash, currHash, acceptedHashes: acceptedReceiptHashes } = computeLaneAwareTreeHash(
      entry.workspaceRoot,
      laneTargetFiles,
      sharedVcsStatus,
      isMockWs
    );
    const siblingLeased = (pgDb && typeof pgDb.listSiblingLeasedFilesInSqlite === 'function')
      ? pgDb.listSiblingLeasedFilesInSqlite(entry.workspaceRoot, entry.laneId)
      : { files: [], laneByRelLower: Object.create(null), laneByAbsLower: Object.create(null) };
    const isSiblingLeasedPath = (rawPath) => {
      if (!rawPath || typeof rawPath !== 'string') return false;
      const cleanRel = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      const absNorm = path.resolve(entry.workspaceRoot, rawPath.trim()).replace(/\\/g, '/').toLowerCase();
      const relFromWs = path.relative(path.resolve(entry.workspaceRoot), absNorm).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (laneTargetLowerSet.has(cleanRel) || laneTargetLowerSet.has(relFromWs)) return false;
      return Boolean(
        (siblingLeased.laneByRelLower && (siblingLeased.laneByRelLower[cleanRel] || siblingLeased.laneByRelLower[relFromWs])) ||
        (siblingLeased.laneByAbsLower && siblingLeased.laneByAbsLower[absNorm])
      );
    };

    if (effectiveVerifyTreeChange) {
      if (state.working_tree_hash && currHash === state.working_tree_hash && modifiedTargetCount === 0) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_PLACEBO_STEP_GATE**: Step ${stepNum} requested working-tree verification (\`verify_tree_change: true\`), but working tree hash (\`${currHash}\`) is unchanged since prior step.\n\n*Remediation*: Apply the step's code modifications before completing the step, or omit \`verify_tree_change\` for non-code verification steps.`
          }]
        };
      }
      state.working_tree_hash = currHash;
      if (state.plan) state.plan.working_tree_hash = currHash;
    }

    const combinedClaimText = `${summary} ${verificationProof || ''}`;
    const claimsTestSuccess = PROSE_TEST_CLAIM_REGEX.test(combinedClaimText);

    // Sub-Agent Quota Governance Audit & Live Stage-2 (Medium)/Retired Sentry
    const activeProfile = (state.plan && state.plan.executor_profile) || 'hydrogen';
    const subagentTPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
    const detectedSubTel = subagentTPath ? detectModelTelemetryFromTranscript(subagentTPath) : null;
    const subagentTel = (detectedSubTel && detectedSubTel.modelFamily !== 'unknown')
      ? detectedSubTel
      : (state.approved_executor_model || detectedSubTel);
    if (args.bypass_model_gate !== true && state.execution_mode !== 'DB_HOTFIX_FAST_PATH' && state.execution_mode !== 'QUICK_FIX_FAST_PATH' &&
        detectedSubTel && detectedSubTel.modelFamily !== 'unknown') {
      const plannedStepsForSentry = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [];
      const rawSentryTier = plannedStepsForSentry[stepNum - 1]
        ? classifyStepModelTier(plannedStepsForSentry[stepNum - 1], activeProfile)
        : (activeProfile === 'neon_high' ? 'NEON_HIGH' : 'HYDROGEN_HIGH');
      const escalatedSentry = state.step_fail_counts && state.step_fail_counts[stepNum];
      const stepTierForSentry = (escalatedSentry && escalatedSentry.escalated_tier) || rawSentryTier;
      const sentryBloat = subagentTPath ? scanTranscriptBloatTelemetry(subagentTPath) : null;
      const stepCompat = evaluateStepModelCompatibility(stepTierForSentry, detectedSubTel, {
        recentEofCount: sentryBloat ? sentryBloat.recentEofCount : 0
      });
      if (!stepCompat.ok) {
        const blockDetail = stepCompat.code === 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY'
          ? `Stage 2 model ("${stepCompat.actualLabel}") is not permitted for Step ${stepNum} (${stepCompat.requiredTier}).`
          : (stepCompat.code === 'BLOCKED_BY_STEP_MODEL_SENTRY'
            ? `Step ${stepNum} requires **${stepCompat.requiredTier}**, but active selector is "${stepCompat.actualLabel}".`
            : `Stage 2 model ("${stepCompat.actualLabel}") is retired or below the Neon/Hydrogen execution threshold.`);
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **${stepCompat.code}**: ${blockDetail}\n\n*Remediation*: Switch model dropdown to **${stepCompat.expectedPrimary}** before completing Step ${stepNum}.`
          }]
        };
      }
    }
    if (subagentTPath && fs.existsSync(subagentTPath)) {
      try {
        const tStat = fs.statSync(subagentTPath);
        const candidateOffset = Boolean(
          state.last_approval_transcript_path &&
          state.last_approval_transcript_path === subagentTPath &&
          typeof state.last_approval_byte_offset === 'number' &&
          state.last_approval_byte_offset > 0 &&
          typeof state.last_approval_tail_fingerprint === 'string' &&
          state.last_approval_tail_fingerprint.length > 0 &&
          tStat.size >= state.last_approval_byte_offset
        );
        let tText = '';
        let tailVerified = false;
        if (candidateOffset) {
          const fpLen = Math.min(64, state.last_approval_byte_offset);
          const fd = fs.openSync(subagentTPath, 'r');
          try {
            const fpBuf = Buffer.allocUnsafe(fpLen);
            fs.readSync(fd, fpBuf, 0, fpLen, state.last_approval_byte_offset - fpLen);
            if (fpBuf.toString('base64') === state.last_approval_tail_fingerprint) {
              tailVerified = true;
              const readLen = tStat.size - state.last_approval_byte_offset;
              if (readLen > 0) {
                const buf = Buffer.allocUnsafe(readLen);
                fs.readSync(fd, buf, 0, readLen, state.last_approval_byte_offset);
                tText = buf.toString('utf8');
              }
            }
          } finally {
            try { fs.closeSync(fd); } catch (err) { void err; }
          }
        }
        if (!tailVerified) {
          tText = fs.readFileSync(subagentTPath, 'utf8');
        }
        if (tText && hasDisallowedStage2SubagentCall(tText, subagentTel, state.last_approval_step_index)) {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_SUBAGENT_QUOTA_GATE**: Stage 2 transcript contains a disallowed non-browser invoke_subagent Model ("flash", "flash_lite", "pro", "neon", "carbon", or "argon", or omitted off Hydrogen/Neon).\n\n*Remediation*: Offload code/repo inspection to sub-millisecond MCP tools (\`workbench_fast_search\`, \`workbench_extract_signatures\`, \`sql_get_schema\`) or pass \`Model: "inherit"\` on Hydrogen (only built-in \`TypeName: "browser"\` may use \`Model: "flash"\`).`
            }]
          };
        }
        if (tText && isSvnOnlyWorkspace(entry.workspaceRoot)) {
          const svnWorktreeErr = hasDisallowedSvnSwarmOrWorktreeCall(tText, state.last_approval_step_index, state.stage2_unlocked_at);
          if (svnWorktreeErr.blocked) {
            return {
              isError: true,
              content: [{
                type: 'text',
                text: `[BLOCKED] **BLOCKED_BY_SVN_WORKTREE_INCOMPATIBILITY**: Stage 2 transcript invoked \`${svnWorktreeErr.tool}\` (\`${svnWorktreeErr.detail}\`) inside an Apache Subversion (\`.svn\`) repository lacking \`.git\` worktrees.\n\n*Remediation*: Use \`invoke_subagent\` with \`Workspace: "inherit"\` (default) or sequential in-workspace steps instead of \`swarm\` worktree shares/branches.`
              }]
            };
          }
        }
      } catch (txReadErr) {
        void txReadErr;
      }
    }

    let dbHotfixNotice = '';
    if (state.execution_mode === 'DB_HOTFIX_FAST_PATH') {
      const dbAudit = auditDbHotfixDiffGuardrails(entry.workspaceRoot, state, args.modified_files || []);
      if (!dbAudit.ok) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **${dbAudit.code}**: ${dbAudit.reason}`
          }]
        };
      }
      const uploadMode = dbAudit.hasCsChange ? 'RELEASE_BINARIES_AND_SQL' : 'SQL_ONLY_NO_APP_OFFLINE';
      const warnLines = dbAudit.warnings.length > 0 ? `\n[SQL_RECURRENCE_ADVISORIES]: ${dbAudit.warnings.join(' | ')}` : '';
      dbHotfixNotice = `${warnLines}\n[DB_HOTFIX_UPLOAD_READY: MODE=${uploadMode} | FILES=${dbAudit.files.join(', ') || 'verified'}]`;
    }

    if (state.execution_mode === 'QUICK_FIX_FAST_PATH') {
      const qfAudit = auditQuickFixDestructiveGuardrails(entry.workspaceRoot, state, args.modified_files || [], summary);
      if (!qfAudit.ok) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **${qfAudit.code}**: ${qfAudit.reason}`
          }]
        };
      }
    }

    // Root Pollution Guard: reject undeclared new 0-byte or shell-redir root files
    const allPlannedOpsForRoot = (state.plan && state.plan.anir_ops_by_step) || [];
    if (Array.isArray(state.cplan_root_entries)) {
      const rootPollRes = checkNewRootPollution(entry.workspaceRoot, state.cplan_root_entries, allPlannedOpsForRoot);
      if (!rootPollRes.ok) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_NEW_ROOT_POLLUTION** (BLOCKED_BY_ROOT_DEBRIS_GATE): Step ${stepNum} left undeclared root debris (${rootPollRes.offenders.map(o => `${o.file}: ${o.reason}`).join(', ')}).\n\n*Remediation*: Remove stray 0-byte or shell-redirection files from workspace root before completing Step ${stepNum}.`
          }]
        };
      }
    } else {
      const rootDebrisRes = detectNewShellDebrisRootFiles(entry.workspaceRoot, null, allPlannedOpsForRoot);
      if (!rootDebrisRes.ok) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_ROOT_DEBRIS_GATE**: Step ${stepNum} left shell-redirection root debris (${rootDebrisRes.offenders.map(o => `${o.file}: ${o.reason}`).join(', ')}).\n\n*Remediation*: Remove stray shell-redirection files from workspace root before completing Step ${stepNum}.`
          }]
        };
      }
    }

    // Step Scope Boundary Fence: reject tracked code mutations outside [OP_k.m]
    if (state.plan && state.execution_mode !== 'DB_HOTFIX_FAST_PATH' && state.step_scope_baselines && state.step_scope_baselines[stepNum]) {
      const currentStepCmds = (state.plan.step_cmds && state.plan.step_cmds[stepNum]) || [];
      const scopeRes = checkStepScopeBoundaryFence(
        entry.workspaceRoot,
        stepNum,
        state.step_scope_baselines[stepNum],
        currentStepOps,
        state.plan.compiled_patches,
        state.step_file_baselines && state.step_file_baselines[stepNum],
        sharedVcsStatus,
        currentStepCmds,
        state.plan.anir_ops_by_step
      );
      const filteredOffenders = (scopeRes && Array.isArray(scopeRes.offenders))
        ? scopeRes.offenders.filter(off => !isSiblingLeasedPath(off))
        : [];
      if (!scopeRes.ok && filteredOffenders.length > 0) {
        const fenceCode = state.execution_mode === 'QUICK_FIX_FAST_PATH' ? 'BLOCKED_BY_QUICK_FIX_SCOPE' : 'BLOCKED_BY_UNDECLARED_FILE_MUTATION';
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **${fenceCode}**: Step ${stepNum} mutated tracked code file(s) outside declared targets: ${filteredOffenders.join(', ')}.\n\n*Remediation*: Call \`planning_amend_step(step_number: ${stepNum}, add_target_files: [...], reason: "...")\` to add bounded target file(s) mid-sprint, or revert undeclared edits.`
          }]
        };
      }
    }

    // Machine [ASSERT_k] Contract Enforcement (BLOCKED_BY_ASSERTION_GATE)
    const stepMachineAsserts = (state.plan && state.plan.step_machine_asserts && state.plan.step_machine_asserts[stepNum]) || [];
    const defaultRelFiles = extractStepTargetRelPaths(currentStepOps, state.plan && state.plan.compiled_patches, stepNum);
    if (Array.isArray(stepMachineAsserts) && stepMachineAsserts.length > 0) {
      const assertRes = evaluateStepMachineAsserts(stepMachineAsserts, entry.workspaceRoot, defaultRelFiles);
      if (!assertRes.ok) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_ASSERTION_GATE**: Step ${stepNum} failed machine assertion(s) in [ASSERT_${stepNum}]:\n- ${assertRes.failures.join('\n- ')}\n\n*Remediation*: Fix target file(s) or amend assertions via \`planning_amend_step(step_number: ${stepNum}, replace_asserts: [...], reason: "...")\`.`
          }]
        };
      }
    }

    // In-Flight [HYGIENE_k] Enforcement (BLOCKED_BY_HYGIENE_GATE)
    const stepHygieneRules = (state.plan && state.plan.step_hygiene && state.plan.step_hygiene[stepNum]) || [];
    let hygieneCheckedCount = 0;
    if (Array.isArray(stepHygieneRules) && stepHygieneRules.length > 0) {
      const hygRes = evaluateStepHygieneChecks(stepHygieneRules, entry.workspaceRoot, defaultRelFiles);
      hygieneCheckedCount = hygRes.checked || 0;
      if (!hygRes.ok) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_HYGIENE_GATE**: Step ${stepNum} failed in-flight hygiene check(s) in [HYGIENE_${stepNum}]:\n- ${hygRes.failures.join('\n- ')}\n\n*Remediation*: Fix the hygiene violation(s) on disk or adjust via \`planning_amend_step(step_number: ${stepNum}, replace_hygiene: [...], reason: "...")\`.`
          }]
        };
      }
    }

    // RFC-004 Policy-as-Code Enforcement (BLOCKED_BY_POLICY_PREDICATE)
    try {
      const activeStepPolicyPreds = policyPredicates.loadActivePolicyPredicates(entry.workspaceRoot, {
        types: ['ascii_only', 'regex_absent', 'mirror_parity', 'file_scope', 'command_forbid']
      });
      if (activeStepPolicyPreds.length > 0) {
        const hasStepVerifyEntryEarly = Boolean(state.plan && state.plan.verify_cmd_by_step && Object.prototype.hasOwnProperty.call(state.plan.verify_cmd_by_step, stepNum));
        const stepVerifyOverrideEarly = hasStepVerifyEntryEarly ? normalizeVerifyCmd(state.plan.verify_cmd_by_step[stepNum]) : undefined;
        const policyVerifyCmd = args.verify_cmd !== undefined
          ? normalizeVerifyCmd(args.verify_cmd)
          : (stepFlags.verify_cmd !== undefined
            ? normalizeVerifyCmd(stepFlags.verify_cmd)
            : (hasStepVerifyEntryEarly ? stepVerifyOverrideEarly : normalizeVerifyCmd(state.plan && state.plan.verify_cmd)));
        const policyStepTargets = Array.from(new Set([
          ...defaultRelFiles,
          ...((Array.isArray(args.modified_files) ? args.modified_files : []).map(f => String(f || '').trim()).filter(Boolean))
        ]));
        const stepPolicyEval = policyPredicates.evaluatePolicyPredicates({
          predicates: activeStepPolicyPreds,
          workspaceRoot: entry.workspaceRoot,
          files: policyStepTargets,
          command: policyVerifyCmd || ''
        });
        if (!stepPolicyEval.ok) {
          const blockingViolations = stepPolicyEval.violations.filter(v => (v.severity || 'error') !== 'warn');
          if (blockingViolations.length > 0) {
            return {
              isError: true,
              content: [{
                type: 'text',
                text: `[BLOCKED] **BLOCKED_BY_POLICY_PREDICATE**: Step ${stepNum} failed RFC-004 Policy-as-Code predicate(s):\n- ${blockingViolations.map(v => `[${v.predicateId}/${v.type}] ${v.message}`).join('\n- ')}\n\n*Remediation*: Resolve the Policy-as-Code violation(s) before completing Step ${stepNum}.`
              }]
            };
          }
        }
      }
    } catch (stepPolicyErr) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_POLICY_PREDICATE**: Step ${stepNum} failed Policy-as-Code store check: ${stepPolicyErr.message}\n\n*Remediation*: Fix the corrupted policy_predicates.json store before completing Step ${stepNum}.`
        }]
      };
    }

    // In-Flight [SWEEP_k] Enforcement (BLOCKED_BY_SWEEP_GATE)
    const stepSweepRules = (state.plan && state.plan.step_sweeps && state.plan.step_sweeps[stepNum]) || [];
    let sweepCheckedCount = 0;
    if (Array.isArray(stepSweepRules) && stepSweepRules.length > 0) {
      const swpRes = evaluateStepSweepChecks(stepSweepRules, entry.workspaceRoot);
      sweepCheckedCount = swpRes.checked || 0;
      if (!swpRes.ok) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_SWEEP_GATE**: Step ${stepNum} failed directory sweep check(s) in [SWEEP_${stepNum}]:\n- ${swpRes.failures.join('\n- ')}\n\n*Remediation*: Resolve matching pattern(s) or adjust via \`planning_amend_step(step_number: ${stepNum}, replace_sweeps: [...], reason: "...")\`.`
          }]
        };
      }
    }

    // In-Flight [POST_CHECK_k] Enforcement (BLOCKED_BY_POST_CHECK_GATE)
    const stepPostCheckRules = (state.plan && state.plan.step_post_checks && state.plan.step_post_checks[stepNum]) || [];
    let postCheckPassedCount = 0;
    if (Array.isArray(stepPostCheckRules) && stepPostCheckRules.length > 0) {
      const pcRes = evaluateStepPostChecks(stepPostCheckRules, entry.workspaceRoot);
      postCheckPassedCount = pcRes.checked || 0;
      if (!pcRes.ok) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_POST_CHECK_GATE**: Step ${stepNum} failed post-check(s) in [POST_CHECK_${stepNum}]:\n- ${pcRes.failures.join('\n- ')}\n\n*Remediation*: Fix the failed post-check target/condition on disk or update \`[POST_CHECK_${stepNum}]\` in the blueprint.`
          }]
        };
      }
    }

    // Shift-Left Quality Gate: diff-aware jQuery ban, code em-dash check, and final/last-touch companion bundle freshness
    const wsDefForStep = (pgDb && typeof pgDb.getWorkspaceDefaultsInSqlite === 'function')
      ? (pgDb.getWorkspaceDefaultsInSqlite(entry.workspaceRoot).defaults || null)
      : null;
    const planWsDef = (state.plan && state.plan.workspace_defaults) || null;
    const shiftLeftMode = String(
      readWsDefaultOpt(wsDefForStep, planWsDef, ['shift_left_mode', 'shiftLeftMode']) || 'diff_only'
    ).trim().toLowerCase();
    const shiftLeftExempt = normaliseShiftLeftExemptList(
      readWsDefaultOpt(wsDefForStep, planWsDef, ['shift_left_exempt', 'shiftLeftExempt'])
    );
    const postEditMinifyCmd = String(
      readWsDefaultOpt(wsDefForStep, planWsDef, ['post_edit_minify_cmd', 'postEditMinifyCmd']) || ''
    ).trim();
    const stepBaselinesMap = (state.step_file_baselines && state.step_file_baselines[stepNum]) || null;

    const shiftLeftTargets = Array.from(new Set([
      ...defaultRelFiles,
      ...((Array.isArray(args.modified_files) ? args.modified_files : []).map(f => String(f || '').trim()).filter(Boolean))
    ]));
    const shiftLeftQualityViolations = [];
    for (const rel of shiftLeftTargets) {
      if (!isShiftLeftCodeFile(rel)) continue;
      if (isShiftLeftExemptFile(rel, shiftLeftExempt)) continue;
      const fullTarget = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(entry.workspaceRoot, rel);
      if (!fs.existsSync(fullTarget) || !fs.statSync(fullTarget).isFile()) continue;
      try {
        const content = fs.readFileSync(fullTarget, 'utf8');
        let scanText = content;
        if (shiftLeftMode !== 'full_file') {
          const baseEntry = findStepBaselineEntry(stepBaselinesMap, entry.workspaceRoot, rel);
          if (baseEntry && baseEntry.existed && typeof baseEntry.baselineText === 'string') {
            scanText = extractAddedLinesFromBaseline(baseEntry.baselineText, content);
          }
        }
        if (scanText) {
          shiftLeftQualityViolations.push(...findShiftLeftQualityViolations(rel, scanText));
        }
      } catch (slReadErr) {
        void slReadErr;
      }
    }
    if (shiftLeftQualityViolations.length > 0) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_SHIFT_LEFT_QUALITY_GATE**: Step ${stepNum} failed shift-left quality check(s):\n- ${shiftLeftQualityViolations.join('\n- ')}\n\n*Remediation*: Replace U+2014 em-dashes with ASCII hyphens and remove jQuery / $(...) calls in favour of Pure Vanilla JS.`
        }]
      };
    }

    const plannedStepsForFreshness = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [];
    const executedOrCompletingSet = new Set(
      completedList.filter(s => s && s.status !== 'FAILED').map(s => Number(s.step))
    );
    batchSteps.forEach(s => executedOrCompletingSet.add(Number(s)));
    const remainingStepsForFreshness = [];
    for (let i = 1; i <= plannedStepsForFreshness.length; i++) {
      if (!executedOrCompletingSet.has(i)) remainingStepsForFreshness.push(i);
    }
    const stepNeedsCompanionDeferral = (normRel, sibRels) => {
      if (remainingStepsForFreshness.length === 0) return false;
      const sibHints = Array.from(new Set([
        ...sibRels.map(sr => sr.toLowerCase()),
        ...sibRels.map(sr => path.posix.basename(sr.toLowerCase()))
      ].filter(Boolean)));
      const nameHints = Array.from(new Set([
        normRel,
        path.posix.basename(normRel),
        ...sibHints
      ].filter(Boolean)));
      return remainingStepsForFreshness.some(remN => {
        const remOps = (state.plan && state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[remN]) || [];
        const remTargets = extractStepTargetRelPaths(remOps, state.plan && state.plan.compiled_patches, remN);
        if (remTargets.some(t => {
          const tn = String(t || '').replace(/\\/g, '/').toLowerCase();
          return tn === normRel || sibRels.some(sr => sr.toLowerCase() === tn);
        })) {
          return true;
        }
        const remCmds = (state.plan && state.plan.step_cmds && state.plan.step_cmds[remN]) || [];
        if (Array.isArray(remCmds) && remCmds.some(c => {
          const cmdText = typeof c === 'string' ? c : String((c && (c.cmd || c.command || c.raw)) || '');
          const cmdLower = cmdText.toLowerCase();
          return Boolean(cmdLower) && (nameHints.some(h => cmdLower.includes(h)) || isMinifyScriptCmd(cmdText));
        })) {
          return true;
        }
        const remHyg = (state.plan && state.plan.step_hygiene && state.plan.step_hygiene[remN]) || [];
        if (Array.isArray(remHyg) && remHyg.some(h => {
          const hasFreshMini = Boolean(
            (h && typeof h === 'object' && h.freshMini) ||
            (typeof h === 'string' && /\bfresh_mini\b/i.test(h))
          );
          const rawText = (typeof h === 'string'
            ? h
            : [h && h.raw, h && h.file, typeof (h && h.freshMini) === 'string' ? h.freshMini : ''].filter(Boolean).join(' ')
          ).toLowerCase();
          if (!rawText) return false;
          if (hasFreshMini) return nameHints.some(hint => rawText.includes(hint));
          return sibHints.some(hint => rawText.includes(hint));
        })) {
          return true;
        }
        return false;
      });
    };
    const collectStaleCompanionBundles = () => {
      const stale = [];
      for (const rel of shiftLeftTargets) {
        if (QUICK_FIX_MINIFIED_FILE_REGEX.test(rel)) continue;
        const normRel = String(rel || '').replace(/\\/g, '/').toLowerCase();
        const sibRels = resolveCompanionBundleSiblings(rel).filter(s => QUICK_FIX_MINIFIED_FILE_REGEX.test(s));
        if (sibRels.length === 0) continue;
        if (stepNeedsCompanionDeferral(normRel, sibRels)) continue;
        const srcFull = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(entry.workspaceRoot, rel);
        if (!fs.existsSync(srcFull) || !fs.statSync(srcFull).isFile()) continue;
        const srcMtime = fs.statSync(srcFull).mtimeMs;
        for (const sibRel of sibRels) {
          const sibFull = path.isAbsolute(sibRel) ? path.resolve(sibRel) : path.resolve(entry.workspaceRoot, sibRel);
          if (!fs.existsSync(sibFull) || !fs.statSync(sibFull).isFile()) continue;
          const sibMtime = fs.statSync(sibFull).mtimeMs;
          if (sibMtime + 5 < srcMtime) {
            stale.push(`${sibRel} is older than modified source ${rel}`);
          }
        }
      }
      return stale;
    };

    let staleBundleViolations = collectStaleCompanionBundles();
    if (staleBundleViolations.length > 0 && postEditMinifyCmd && !QUICK_FIX_DESTRUCTIVE_REGEX.test(postEditMinifyCmd)) {
      const minifyCwd = fs.existsSync(entry.workspaceRoot) ? entry.workspaceRoot : process.cwd();
      const shellMinifyCmd = normalizeVerifyCmdForShell(postEditMinifyCmd) || postEditMinifyCmd;
      let minifyHookErr = null;
      try {
        execSync(shellMinifyCmd, {
          cwd: minifyCwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 60000,
          windowsHide: true
        });
      } catch (mErr) {
        minifyHookErr = formatAutoVerifyFailureDiagnostic(mErr, 600);
      }
      staleBundleViolations = collectStaleCompanionBundles();
      if (staleBundleViolations.length === 0) {
        invalidateTreeHashCache(entry.workspaceRoot);
        sharedVcsStatus = isMockWs ? null : readVcsStatusRaw(sharedVcsRoot);
        const refreshedTree = computeLaneAwareTreeHash(entry.workspaceRoot, laneTargetFiles, sharedVcsStatus, isMockWs);
        fullTreeHash = refreshedTree.fullTreeHash;
        currHash = refreshedTree.currHash;
        acceptedReceiptHashes = refreshedTree.acceptedHashes;
        if (effectiveVerifyTreeChange) {
          state.working_tree_hash = currHash;
          if (state.plan) state.plan.working_tree_hash = currHash;
        }
      } else if (minifyHookErr) {
        staleBundleViolations.push(`post_edit_minify_cmd failed (${minifyHookErr})`);
      }
    }
    if (staleBundleViolations.length > 0) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_STALE_MINIFIED_BUNDLE**: Step ${stepNum} left stale companion minified bundle(s):\n- ${staleBundleViolations.join('\n- ')}\n\n*Remediation*: Rebuild the companion .min.*/-mini.* bundle(s) before completing Step ${stepNum}.`
        }]
      };
    }
    const shiftLeftCleanPass = true;

    // In-Process Auto-Verify & HMAC v2 Receipt Signing (auto_verify: true)
    let autoVerifyExecuted = false, autoVerifiedReceipt = null, autoVerifiedKey = null, verifyReceiptLine = '', receiptPersistedToSqlite = false, stepVerifyElapsedMs = 0;
    const hasStepVerifyEntry = Boolean(state.plan && state.plan.verify_cmd_by_step && Object.prototype.hasOwnProperty.call(state.plan.verify_cmd_by_step, stepNum));
    const stepVerifyOverride = hasStepVerifyEntry ? normalizeVerifyCmd(state.plan.verify_cmd_by_step[stepNum]) : undefined;
    const cmdToVerify = args.verify_cmd !== undefined
      ? normalizeVerifyCmd(args.verify_cmd)
      : (stepFlags.verify_cmd !== undefined
        ? normalizeVerifyCmd(stepFlags.verify_cmd)
        : (hasStepVerifyEntry ? stepVerifyOverride : normalizeVerifyCmd(state.plan && state.plan.verify_cmd)));
    if (effectiveAutoVerify && (cmdToVerify || hasStepVerifyEntry || stepFlags.auto_verify === true || args.auto_verify === true)) {
      try {
        const stepRelTargets = extractStepTargetRelPaths(currentStepOps, state.plan && state.plan.compiled_patches, stepNum);
        const verifyCwd = fs.existsSync(entry.workspaceRoot) ? entry.workspaceRoot : process.cwd();
        const checkedJsTargets = new Set();
        for (const relTarget of stepRelTargets) {
          if (!/\.(?:js|mjs|cjs)$/i.test(relTarget)) continue;
          const fullTarget = path.isAbsolute(relTarget) ? path.resolve(relTarget) : path.resolve(verifyCwd, relTarget);
          if (!fs.existsSync(fullTarget) || !fs.statSync(fullTarget).isFile()) continue;
          const jsSrc = fs.readFileSync(fullTarget, 'utf8').replace(/^\uFEFF/, '').replace(/^#![^\r\n]*/, '');
          try {
            new vm.Script(jsSrc, { filename: fullTarget });
            checkedJsTargets.add(normaliseCheckedTargetKey(fullTarget));
          } catch (vmErr) {
            if (/Cannot use (?:import|export) statement outside a module|Unexpected token 'export'/.test(String((vmErr && vmErr.message) || ''))) {
              execFileSync(process.execPath, ['--check', fullTarget], {
                cwd: verifyCwd,
                stdio: ['ignore', 'pipe', 'pipe'],
                timeout: 10000,
                windowsHide: true
              });
              checkedJsTargets.add(normaliseCheckedTargetKey(fullTarget));
            } else {
              const stackLines = String((vmErr && vmErr.stack) || '').replace(/\r\n/g, '\n').split('\n');
              let errLine = null;
              for (const sl of stackLines) {
                if (/^\s*at\s+/.test(sl)) break;
                if (sl.includes(fullTarget) || sl.includes(path.basename(fullTarget)) || sl.includes('evalmachine')) {
                  const lm = sl.match(/:(\d+)(?::\d+)?\s*$/);
                  if (lm) { errLine = parseInt(lm[1], 10); break; }
                }
              }
              if (!errLine && stackLines[0] && !/^\s*at\s+/.test(stackLines[0])) {
                const lm0 = stackLines[0].match(/:(\d+)(?::\d+)?\s*$/);
                if (lm0) errLine = parseInt(lm0[1], 10);
              }
              const errName = (vmErr && vmErr.name) || 'SyntaxError';
              const errMsg = (vmErr && vmErr.message) || String(vmErr);
              const loc = errLine ? `${relTarget}:${errLine}` : relTarget;
              const srcLines = jsSrc.replace(/\r\n/g, '\n').split('\n');
              const snippet = (errLine && errLine >= 1 && errLine <= srcLines.length)
                ? srcLines[errLine - 1].slice(0, 200)
                : '';
              const formattedSyntax = `${loc}: ${errName}: ${errMsg}${snippet ? `\n  ${snippet}` : ''}`;
              const syntaxErr = new Error(formattedSyntax);
              syntaxErr.stderr = formattedSyntax;
              throw syntaxErr;
            }
          }
        }
        for (const relTarget of stepRelTargets) {
          if (!/\.json$/i.test(relTarget) || QUICK_FIX_MINIFIED_FILE_REGEX.test(String(relTarget || ''))) continue;
          const fullTarget = path.isAbsolute(relTarget) ? path.resolve(relTarget) : path.resolve(verifyCwd, relTarget);
          if (!fs.existsSync(fullTarget) || !fs.statSync(fullTarget).isFile()) continue;
          try {
            const jsonSrc = fs.readFileSync(fullTarget, 'utf8').replace(/^\uFEFF/, '');
            JSON.parse(jsonSrc);
          } catch (jsonErr) {
            const syntaxErr = new Error(`${relTarget}: JSON SyntaxError: ${(jsonErr && jsonErr.message) || String(jsonErr)}`);
            syntaxErr.stderr = syntaxErr.message;
            throw syntaxErr;
          }
        }

        const vcsRoot = (isMockWs || isSyntheticTestWorkspace(entry.workspaceRoot))
          ? entry.workspaceRoot
          : (findVcsRootUpwards(entry.workspaceRoot) || entry.workspaceRoot);
        const fwLocal = path.join(entry.workspaceRoot, 'tests', 'lib', 'private_asset_firewall.js');
        const fwVcs = path.join(vcsRoot, 'tests', 'lib', 'private_asset_firewall.js');
        const fwPath = fs.existsSync(fwLocal) ? fwLocal : (!isSyntheticTestWorkspace(entry.workspaceRoot) && fs.existsSync(fwVcs) ? fwVcs : '');
        if (fwPath && stepRelTargets.length > 0) {
          const isPublicFwTarget = (rel) => {
            const n = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
            return /^(?:mcps|bundle|rfcs|scripts)\//i.test(n) ||
              /^docs\/(?:GitHub_Profile_README\.md|Antigravity_Gists_Master_Catalog\.md)$/i.test(n);
          };
          const pubPayload = {};
          for (const relTarget of stepRelTargets) {
            if (!isPublicFwTarget(relTarget)) continue;
            const fullTarget = path.isAbsolute(relTarget) ? path.resolve(relTarget) : path.resolve(verifyCwd, relTarget);
            if (fs.existsSync(fullTarget) && fs.statSync(fullTarget).isFile()) {
              pubPayload[relTarget] = fs.readFileSync(fullTarget, 'utf8');
            }
          }
          if (Object.keys(pubPayload).length > 0) {
            try { delete require.cache[require.resolve(fwPath)]; } catch (cacheErr) { void cacheErr; }
            const fwMod = require(fwPath);
            if (fwMod && typeof fwMod.scanPayload === 'function') {
              const fwHits = fwMod.scanPayload(pubPayload);
              if (Array.isArray(fwHits) && fwHits.length > 0) {
                return {
                  isError: true,
                  content: [{
                    type: 'text',
                    text: `[BLOCKED] **BLOCKED_BY_PRIVATE_ASSET_FIREWALL**: Step ${stepNum} auto_verify blocked private-asset leak (${fwHits.map(h => `${h.file}: ${h.label} ('${h.match}')`).join('; ')}).`
                  }]
                };
              }
            }
          }
        }

        const rawModifiedTestFiles = sharedVcsStatus ? extractModifiedTestFilesFromStatus(sharedVcsStatus) : null;
        const modifiedTestFiles = Array.isArray(rawModifiedTestFiles)
          ? rawModifiedTestFiles.filter(tf => !isSiblingLeasedPath(tf))
          : null;
        const diffIntegrity = auditTestDiffIntegrity(vcsRoot, modifiedTestFiles);
        if (!diffIntegrity.ok) {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_ANTI_FALSIFICATION_GATE**: Step ${stepNum} test diff integrity audit failed (${diffIntegrity.flags.join(', ')}): ${diffIntegrity.details.join('; ')}.\n\n*Remediation*: Remove silent empty catch blocks, skipped/tautological checks, or weakened test assertions before stamping VERIFIED_PASS.`
            }]
          };
        }

        const wsKey = vcsRoot.toLowerCase().replace(/\\/g, '/');
        const exactWsKey = entry.workspaceRoot.toLowerCase().replace(/\\/g, '/');
        const candKeys = exactWsKey === wsKey ? [wsKey] : [exactWsKey, wsKey];
        const normVerifyCmd = cmdToVerify ? (normalizeVerifyCmdForShell(cmdToVerify) || cmdToVerify.trim()) : '';
        const planCreatedTsEarly = state.plan && state.plan.created_at ? Date.parse(state.plan.created_at) : 0;
        const isReusableValidReceipt = (rec) => {
          if (!rec || rec.status !== 'VERIFIED_PASS') return false;
          if (!rec.working_tree_hash || !acceptedReceiptHashes.has(rec.working_tree_hash)) return false;
          if (Array.isArray(rec.overrides_used) && rec.overrides_used.some(o => o === 'allow_test_edits' || o === 'allow_empty_tests' || o === 'reset_baseline')) return false;
          if (typeof rec.overrides_used === 'string' && /allow_test_edits|allow_empty_tests|reset_baseline/.test(rec.overrides_used)) return false;
          const rTs = rec.timestamp ? Date.parse(rec.timestamp) : (rec.created_at ? Date.parse(rec.created_at) : 0);
          if (!isMockWs && planCreatedTsEarly > 0 && rTs > 0 && rTs + 2000 < planCreatedTsEarly) return false;
          return true;
        };
        const verifiedSubCmdReceipts = new Map();
        const registerVerifiedReceiptSubs = (rec) => {
          const recCmd = String((rec && rec.command) || '').trim();
          if (!recCmd) return;
          for (const sub of splitSafeVerifyAndChain(recCmd)) {
            const sTrim = sub.trim();
            const sNorm = normalizeVerifyCmdForShell(sTrim) || sTrim;
            if (sNorm && !verifiedSubCmdReceipts.has(sNorm)) verifiedSubCmdReceipts.set(sNorm, rec);
            if (sTrim && !verifiedSubCmdReceipts.has(sTrim)) verifiedSubCmdReceipts.set(sTrim, rec);
          }
        };
        // Reuse any cryptographically verified VERIFIED_PASS receipt in RECEIPTS_FILE or SQLite matching current working tree and normalised command
        let reusedDuplicateReceipt = null;
        if (cmdToVerify && RECEIPTS_FILE && fs.existsSync(RECEIPTS_FILE)) {
          try {
            const rStore = JSON.parse(fs.readFileSync(RECEIPTS_FILE, 'utf8')) || {};
            for (const candKey of candKeys) {
              const candRec = rStore[candKey];
              if (!isReusableValidReceipt(candRec)) continue;
              if (!verifyReceiptSignature(candKey, candRec)) continue;
              registerVerifiedReceiptSubs(candRec);
              const recRaw = String(candRec.command || '').trim();
              const recNorm = normalizeVerifyCmdForShell(recRaw) || recRaw;
              if (!reusedDuplicateReceipt && (recRaw === cmdToVerify.trim() || recNorm === normVerifyCmd)) {
                reusedDuplicateReceipt = { rec: candRec, key: candKey };
              }
            }
          } catch (recErr) { void recErr; }
        }
        if (cmdToVerify && pgDb && typeof pgDb.getLatestReceiptFromSqlite === 'function') {
          try {
            const verifySqlRecSig = (rec) => {
              if (!isReusableValidReceipt(rec)) return null;
              const sqlRootKey = rec.workspace_root ? String(rec.workspace_root).toLowerCase().replace(/\\/g, '/') : null;
              const sqlKeys = [];
              for (const k of [sqlRootKey, ...candKeys]) {
                if (k && !sqlKeys.includes(k)) sqlKeys.push(k);
              }
              if (typeof pgDb.verifySqliteReceiptHmac === 'function' && pgDb.verifySqliteReceiptHmac(sqlKeys, rec, { workspaceRoot: entry.workspaceRoot })) {
                return sqlKeys[0];
              }
              for (const sqlKey of sqlKeys) {
                if (verifyReceiptSignature(sqlKey, rec)) return sqlKey;
              }
              return null;
            };
            const sqlRec = pgDb.getLatestReceiptFromSqlite(entry.workspaceRoot, {
              candidateRoots: [entry.workspaceRoot, vcsRoot],
              laneId: entry.laneId
            }) || (entry.laneId !== 'default'
              ? pgDb.getLatestReceiptFromSqlite(entry.workspaceRoot, { candidateRoots: [entry.workspaceRoot, vcsRoot], laneId: 'default' })
              : null);
            if (sqlRec) {
              const verifiedKey = verifySqlRecSig(sqlRec);
              if (verifiedKey) {
                registerVerifiedReceiptSubs(sqlRec);
                const recRaw = String(sqlRec.command || '').trim();
                const recNorm = normalizeVerifyCmdForShell(recRaw) || recRaw;
                if (!reusedDuplicateReceipt && (recRaw === cmdToVerify.trim() || recNorm === normVerifyCmd)) {
                  reusedDuplicateReceipt = { rec: sqlRec, key: verifiedKey };
                }
              }
            }
            if (!reusedDuplicateReceipt && currHash && currHash !== 'untracked' && typeof pgDb.openPlansDb === 'function') {
              const dbR = pgDb.openPlansDb({ readonly: true });
              if (dbR) {
                try {
                  const progIds = [];
                  for (const rRoot of [entry.workspaceRoot, vcsRoot]) {
                    if (!rRoot) continue;
                    const lanePid = typeof pgDb.computeProgramId === 'function'
                      ? pgDb.computeProgramId(rRoot, entry.laneId)
                      : `PRG-${computeLanePartitionKey(rRoot, entry.laneId)}`;
                    if (!progIds.includes(lanePid)) progIds.push(lanePid);
                    const wsNormR = path.resolve(rRoot).replace(/\\/g, '/').toLowerCase();
                    const pid = `PRG-${crypto.createHash('sha256').update(wsNormR).digest('hex').slice(0, 16)}`;
                    if (!progIds.includes(pid)) progIds.push(pid);
                  }
                  const placeholders = progIds.map(() => '?').join(', ');
                  const hashList = Array.from(acceptedReceiptHashes).filter(h => h && h !== 'untracked');
                  const hashPlaceholders = hashList.map(() => '?').join(', ');
                  if (placeholders && hashPlaceholders) {
                    const rows = dbR.prepare(
                      `SELECT r.*, p.workspace_root FROM receipts r JOIN programs p ON p.program_id = r.program_id WHERE r.program_id IN (${placeholders}) AND r.working_tree_hash IN (${hashPlaceholders}) AND r.status = 'VERIFIED_PASS' ORDER BY r.created_at DESC, r.rowid DESC LIMIT 25`
                    ).all(...progIds, ...hashList);
                    for (const rRow of rows) {
                      const rowObj = {
                        ...rRow,
                        exit_code: 0,
                        passed_count: Number(rRow.passed_count || 0),
                        failed_count: Number(rRow.failed_count || 0),
                        command: rRow.command || 'default',
                        working_tree_hash: rRow.working_tree_hash || '',
                        receipt_sig: rRow.receipt_sig || '',
                        timestamp: rRow.created_at || '',
                        created_at: rRow.created_at || ''
                      };
                      const rowKey = verifySqlRecSig(rowObj);
                      if (rowKey) {
                        registerVerifiedReceiptSubs(rowObj);
                        const recRaw = String(rowObj.command || '').trim();
                        const recNorm = normalizeVerifyCmdForShell(recRaw) || recRaw;
                        if (!reusedDuplicateReceipt && (recRaw === cmdToVerify.trim() || recNorm === normVerifyCmd)) {
                          reusedDuplicateReceipt = { rec: rowObj, key: rowKey };
                        }
                      }
                    }
                  }
                } catch (sqlQueryErr) { void sqlQueryErr; }
                finally { pgDb.closePlansDb(dbR); }
              }
            }
          } catch (sqlRecErr) { void sqlRecErr; }
        }

        // In-process hygiene (BOM unless BOM=1/BOM=keep/preserve or pre-existing baseline BOM, U+2014 em-dash, opt-in !NONASCII) & workspace-default regex SWEEP checks (<2ms)
        const wsDefForAutoVerify = wsDefForStep;
        const wsBomOpt = readWsDefaultOpt(wsDefForAutoVerify, planWsDef, ['bom', 'BOM']);
        const wsAllowsBom = wsBomOpt === true || /^(?:1|keep|required|preserve|true)$/i.test(String(wsBomOpt || '').trim());
        const wsDefHygieneStr = wsDefForAutoVerify && wsDefForAutoVerify.hygiene
          ? (Array.isArray(wsDefForAutoVerify.hygiene) ? wsDefForAutoVerify.hygiene.join(' | ') : String(wsDefForAutoVerify.hygiene))
          : '';
        const collectHygieneRawForTarget = (relTarget, includeAllStepsForBom = false, includeWsDefaults = true) => {
          const normRel = String(relTarget || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
          const matches = [];
          if (includeWsDefaults && wsDefHygieneStr) matches.push(wsDefHygieneStr);
          const stepMap = (state.plan && state.plan.step_hygiene) || {};
          const stepKeys = includeAllStepsForBom ? Object.keys(stepMap) : batchSteps;
          for (const sN of stepKeys) {
            const rules = stepMap[sN] || [];
            if (!Array.isArray(rules)) continue;
            for (const r of rules) {
              const rawStr = String((r && r.raw) || r || '');
              if (!rawStr) continue;
              const fMatch = rawStr.match(/\bfile\s*=\s*["']?([^"'\s|]+)/i);
              if (!fMatch) {
                matches.push(rawStr);
              } else {
                const ruleRel = fMatch[1].replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
                if (ruleRel === normRel || path.basename(ruleRel) === path.basename(normRel)) {
                  matches.push(rawStr);
                }
              }
            }
          }
          return matches.join(' | ');
        };
        const inProcHygieneFailures = [];
        const isTextHygieneFile = (rel) => /\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|css|html|sql|py|cs|xml|yml|yaml)$/i.test(String(rel || '')) && !QUICK_FIX_MINIFIED_FILE_REGEX.test(String(rel || ''));
        const isMarkdownDocFile = (rel) => /\.(?:md|markdown)$/i.test(String(rel || '').trim());
        for (const relTarget of stepRelTargets) {
          if (!isTextHygieneFile(relTarget)) continue;
          const fullTarget = path.isAbsolute(relTarget) ? path.resolve(relTarget) : path.resolve(verifyCwd, relTarget);
          if (!fs.existsSync(fullTarget) || !fs.statSync(fullTarget).isFile()) continue;
          const isMdDoc = isMarkdownDocFile(relTarget);
          const bomRuleStr = collectHygieneRawForTarget(relTarget, true, true);
          const stepRuleStr = collectHygieneRawForTarget(relTarget, false, !isMdDoc);
          const ruleAllowsBom = /\bBOM\s*=\s*(?:1|keep|required|preserve|true)\b/i.test(bomRuleStr);
          const explicitStepForbidsBom = /(?:^|[\s|])(?:!BOM|BOM\s*=\s*(?:0|false|none))(?=$|[\s|])/i.test(stepRuleStr);
          const baseEntry = findStepBaselineEntry(stepBaselinesMap, verifyCwd, relTarget);
          const baselineHadBom = Boolean(baseEntry && baseEntry.hasBom === true);
          const allowBom = !explicitStepForbidsBom && (wsAllowsBom || ruleAllowsBom || baselineHadBom);
          const parsedStepHygiene = stepRuleStr ? parseHygieneDirective(stepRuleStr, stepNum) : null;
          const hasSpaceTokenNonAscii = Boolean(stepRuleStr)
            && /(?:^|[\s|])(?:!NONASCII|NO_NONASCII|ASCII_ONLY|ASCII(?:_ONLY)?\s*[:=]\s*(?:1|true)|NO_NONASCII\s*[:=]\s*(?:1|true)|NONASCII\s*[:=]\s*(?:0|false))(?=$|[\s|])/i.test(stepRuleStr)
            && !/(?:^|[\s|])(?:ASCII(?:_ONLY)?\s*[:=]\s*(?:0|false)|NONASCII\s*[:=]\s*(?:1|true)|NO_NONASCII\s*[:=]\s*(?:0|false))(?=$|[\s|])/i.test(stepRuleStr);
          const requireNonAsciiAuto = Boolean(parsedStepHygiene && (parsedStepHygiene.noNonAscii || hasSpaceTokenNonAscii));
          const rawBuf = fs.readFileSync(fullTarget);
          if (!allowBom && rawBuf.length >= 3 && rawBuf[0] === 0xEF && rawBuf[1] === 0xBB && rawBuf[2] === 0xBF) {
            inProcHygieneFailures.push(`UTF-8 BOM detected in "${relTarget}"`);
          }
          const utf8Text = rawBuf.toString('utf8');
          if (utf8Text.indexOf('\u2014') !== -1) {
            const pos = findOffendingCharPositions(utf8Text, ch => ch === '\u2014', 5);
            const coords = pos.hits.map(h => `${relTarget}:${h.line}:${h.col} (U+${h.hex})`).join(', ');
            const rem = pos.total > pos.hits.length ? ` (+${pos.total - pos.hits.length} more)` : '';
            inProcHygieneFailures.push(`U+2014 em-dash detected in "${relTarget}"${coords ? ` at ${coords}${rem}` : ''}`);
          }
          const textForNonAscii = (allowBom && utf8Text.charCodeAt(0) === 0xFEFF) ? utf8Text.slice(1) : utf8Text;
          if (requireNonAsciiAuto && /[^\x00-\x7F]/.test(textForNonAscii)) {
            const pos = findOffendingCharPositions(textForNonAscii, ch => ch.codePointAt(0) > 0x7F, 5);
            const coords = pos.hits.map(h => `${relTarget}:${h.line}:${h.col} (U+${h.hex})`).join(', ');
            const rem = pos.total > pos.hits.length ? ` (+${pos.total - pos.hits.length} more)` : '';
            inProcHygieneFailures.push(`Non-ASCII byte(s) detected in "${relTarget}"${coords ? ` at ${coords}${rem}` : ''}`);
          }
        }
        if (inProcHygieneFailures.length > 0) {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_AUTO_VERIFY_HYGIENE**: Step ${stepNum} in-process hygiene gate failed:\n- ${inProcHygieneFailures.join('\n- ')}\n\n*Remediation*: Remove UTF-8 BOM, U+2014 em-dash, or disallowed non-ASCII characters before completing Step ${stepNum}.`
            }]
          };
        }
        if (wsDefForAutoVerify && wsDefForAutoVerify.sweep && (!Array.isArray(stepSweepRules) || stepSweepRules.length === 0)) {
          const wsSweepRawList = Array.isArray(wsDefForAutoVerify.sweep) ? wsDefForAutoVerify.sweep : [wsDefForAutoVerify.sweep];
          const parsedWsSweeps = wsSweepRawList.map(r => parseSweepDirective(String(r || ''))).filter(Boolean);
          if (parsedWsSweeps.length > 0) {
            const wsSwpRes = evaluateStepSweepChecks(parsedWsSweeps, entry.workspaceRoot);
            if (!wsSwpRes.ok) {
              return {
                isError: true,
                content: [{
                  type: 'text',
                  text: `[BLOCKED] **BLOCKED_BY_AUTO_VERIFY_SWEEP**: Step ${stepNum} workspace-default regex sweep failed:\n- ${wsSwpRes.failures.join('\n- ')}`
                }]
              };
            }
          }
        }

        if (reusedDuplicateReceipt) {
          autoVerifyExecuted = true;
          autoVerifiedReceipt = reusedDuplicateReceipt.rec;
          autoVerifiedKey = reusedDuplicateReceipt.key;
          if (isSqliteOnlyMode()) {
            const activeWaveNumEarly = (state.plan && Number(state.plan.wave_num)) || (state.wave_program && Number(state.wave_program.active_wave)) || 1;
            try {
              for (const sNum of batchSteps) {
                const sqlRecSave = pgDb.recordReceiptInSqlite(entry.workspaceRoot, { ...autoVerifiedReceipt, receipt_id: undefined, step_num: sNum }, { waveNum: activeWaveNumEarly, laneId: entry.laneId });
                if (sqlRecSave && sqlRecSave.ok) receiptPersistedToSqlite = true;
              }
            } catch (saveRecErr) { void saveRecErr; }
          }
          verifyReceiptLine = `\n[VERIFY:PASS | DEDUP_REUSED | passed=${Number(autoVerifiedReceipt.passed_count || 1)} | post_checks=${postCheckPassedCount} | cmd=${cmdToVerify.slice(0, 64)} | sig=${autoVerifiedReceipt.receipt_sig}]`;
        } else if (cmdToVerify) {
          const requestedTimeoutMs = args.verify_timeout_ms !== undefined ? Number(args.verify_timeout_ms) : undefined;
          const adaptiveTimeoutRes = (pgDb && typeof pgDb.getAdaptiveVerifyTimeoutMs === 'function')
            ? pgDb.getAdaptiveVerifyTimeoutMs(entry.workspaceRoot, cmdToVerify, { requestedTimeoutMs, maxMs: MAX_AUTO_VERIFY_TIMEOUT_MS })
            : null;
          const rawTimeoutMs = (adaptiveTimeoutRes && Number.isFinite(adaptiveTimeoutRes.timeoutMs))
            ? adaptiveTimeoutRes.timeoutMs
            : (requestedTimeoutMs !== undefined ? requestedTimeoutMs : 60000);
          const effectiveTimeoutMs = Number.isFinite(rawTimeoutMs) ? Math.max(5000, Math.min(MAX_AUTO_VERIFY_TIMEOUT_MS, Math.round(rawTimeoutMs))) : 60000;

          const splitSubs = splitSafeVerifyAndChain(cmdToVerify);
          const pendingSubs = [];
          let strippedNodeCheckCount = 0;
          let reusedSubCount = 0;
          let subReusedPassSum = 0;
          const cacheableHash = currHash && currHash !== 'untracked' ? currHash : null;

          for (const subRaw of splitSubs) {
            if (isRedundantNodeCheckSubCmd(subRaw, verifyCwd, checkedJsTargets)) {
              strippedNodeCheckCount++;
              continue;
            }
            const subNorm = normalizeVerifyCmdForShell(subRaw) || subRaw.trim();
            let hitSub = false;
            if (cacheableHash) {
              for (const cKey of candKeys) {
                const cachedVal = VERIFIED_SUBCMD_CACHE.get(`${cKey}::${cacheableHash}::${subNorm}`);
                if (cachedVal) {
                  hitSub = true;
                  subReusedPassSum += Number(cachedVal.passedCount || 1);
                  break;
                }
              }
              if (!hitSub) {
                const recHit = verifiedSubCmdReceipts.get(subNorm) || verifiedSubCmdReceipts.get(subRaw.trim());
                if (recHit) {
                  hitSub = true;
                  subReusedPassSum += Math.max(1, Number(recHit.passed_count || 1));
                }
              }
            }
            if (hitSub) {
              reusedSubCount++;
            } else {
              pendingSubs.push({ rawCmd: subRaw, normCmd: subNorm });
            }
          }

          const verifyStartMs = Date.now();
          let out = '';
          let passedCountTotal = 0;
          let executedCount = 0;
          const setSubCache = (normSub, pCount) => {
            if (!cacheableHash || !normSub) return;
            if (VERIFIED_SUBCMD_CACHE.size > 500) {
              const firstK = VERIFIED_SUBCMD_CACHE.keys().next().value;
              if (firstK !== undefined) VERIFIED_SUBCMD_CACHE.delete(firstK);
            }
            for (const cKey of candKeys) {
              VERIFIED_SUBCMD_CACHE.set(`${cKey}::${cacheableHash}::${normSub}`, { passedCount: pCount, ts: Date.now() });
            }
          };
          const parseOutPassCount = (txt) => {
            const m = String(txt || '').match(/PASSED:\s*(\d+)/i) || String(txt || '').match(/(\d+)\s+pass(?:ed|ing)/i);
            return m ? Math.max(1, parseInt(m[1], 10)) : 1;
          };

          if (pendingSubs.length > 0) {
            const execGroups = [];
            let idx = 0;
            while (idx < pendingSubs.length) {
              const job0 = extractParallelNodeScriptJob(pendingSubs[idx].rawCmd, verifyCwd);
              if (!job0) {
                execGroups.push({ type: 'seq', sub: pendingSubs[idx] });
                idx++;
                continue;
              }
              const batch = [{ ...job0, sub: pendingSubs[idx] }];
              const seenScripts = new Set([job0.scriptKey]);
              let j = idx + 1;
              while (j < pendingSubs.length) {
                const jobNext = extractParallelNodeScriptJob(pendingSubs[j].rawCmd, verifyCwd);
                if (!jobNext || seenScripts.has(jobNext.scriptKey)) break;
                seenScripts.add(jobNext.scriptKey);
                batch.push({ ...jobNext, sub: pendingSubs[j] });
                j++;
              }
              if (batch.length >= 2) {
                execGroups.push({ type: 'par', items: batch });
                idx = j;
              } else {
                execGroups.push({ type: 'seq', sub: pendingSubs[idx] });
                idx++;
              }
            }

            try {
              for (const grp of execGroups) {
                const elapsedSoFar = Date.now() - verifyStartMs;
                const remainingMs = effectiveTimeoutMs - elapsedSoFar;
                if (remainingMs <= 0) {
                  const dlErr = new Error(`AUTO_VERIFY_TIMEOUT: deadline exceeded (${effectiveTimeoutMs}ms)`);
                  dlErr.code = 'ETIMEDOUT';
                  dlErr.killed = true;
                  dlErr.elapsedMs = elapsedSoFar;
                  dlErr.timeoutMs = effectiveTimeoutMs;
                  dlErr.failedSubCmd = grp.type === 'par' ? grp.items.map(it => it.rawCmd).join(' && ') : grp.sub.rawCmd;
                  throw dlErr;
                }
                if (grp.type === 'par') {
                  const parRes = runParallelNodeVerifyBatch(grp.items, verifyCwd, remainingMs);
                  for (let k = 0; k < grp.items.length; k++) {
                    const rItem = parRes[k] || {};
                    const subTxt = `${rItem.stdout || ''}\n${rItem.stderr || ''}`;
                    const subPass = parseOutPassCount(subTxt);
                    passedCountTotal += subPass;
                    executedCount++;
                    setSubCache(grp.items[k].sub.normCmd, subPass);
                    out += (out ? '\n' : '') + (rItem.stdout || '');
                  }
                } else {
                  const subItem = grp.sub;
                  const shellVerifyCmd = normalizeVerifyCmdForShell(subItem.rawCmd) || subItem.rawCmd;
                  const subStartMs = Date.now();
                  let subOut = '';
                  try {
                    subOut = execSync(shellVerifyCmd, {
                      cwd: verifyCwd,
                      stdio: ['ignore', 'pipe', 'pipe'],
                      timeout: remainingMs,
                      windowsHide: true
                    }).toString();
                  } catch (subExecErr) {
                    if (subExecErr && (subExecErr.code === 'ETIMEDOUT' || subExecErr.killed === true || subExecErr.signal === 'SIGTERM')) {
                      subExecErr.code = 'ETIMEDOUT';
                      subExecErr.killed = true;
                      subExecErr.elapsedMs = Date.now() - subStartMs;
                      subExecErr.timeoutMs = remainingMs;
                      subExecErr.failedSubCmd = subItem.rawCmd;
                    }
                    throw subExecErr;
                  }
                  const subPass = parseOutPassCount(subOut);
                  passedCountTotal += subPass;
                  executedCount++;
                  setSubCache(subItem.normCmd, subPass);
                  out += (out ? '\n' : '') + subOut;
                }
              }
            } catch (execErr) {
              const failElapsedMs = Date.now() - verifyStartMs;
              recordKpiVerifyTiming(state, failElapsedMs);
              if (pgDb && typeof pgDb.recordVerifyTimingInSqlite === 'function') {
                try {
                  pgDb.recordVerifyTimingInSqlite(entry.workspaceRoot, cmdToVerify, failElapsedMs, {
                    exitCode: Number.isFinite(Number(execErr && execErr.status)) ? Number(execErr.status) : 1
                  });
                } catch (timingErr) { void timingErr; }
              }
              throw execErr;
            }
            const verifyElapsedMs = Date.now() - verifyStartMs;
            stepVerifyElapsedMs = verifyElapsedMs;
            recordKpiVerifyTiming(state, verifyElapsedMs);
            if (pgDb && typeof pgDb.recordVerifyTimingInSqlite === 'function') {
              try {
                pgDb.recordVerifyTimingInSqlite(entry.workspaceRoot, cmdToVerify, verifyElapsedMs, { exitCode: 0 });
              } catch (timingOkErr) { void timingOkErr; }
            }
          }

          const passedCount = executedCount > 0
            ? (executedCount === 1 && splitSubs.length === 1 ? parseOutPassCount(out) : Math.max(1, passedCountTotal + subReusedPassSum))
            : Math.max(1, subReusedPassSum);
          const signedAt = new Date().toISOString();
          const sig = computeReceiptSignature(wsKey, currHash, 'VERIFIED_PASS', 0, passedCount, 0, cmdToVerify.trim(), [], signedAt);
          const signedRec = {
            status: 'VERIFIED_PASS',
            exit_code: 0,
            passed_count: passedCount,
            failed_count: 0,
            command: cmdToVerify.trim(),
            working_tree_hash: currHash,
            receipt_sig: sig,
            timestamp: signedAt
          };
          const activeWaveNumEarly = (state.plan && Number(state.plan.wave_num)) || (state.wave_program && Number(state.wave_program.active_wave)) || 1;
          const sqliteOnlyAutoVerify = isSqliteOnlyMode();
          if (sqliteOnlyAutoVerify) {
            try {
              for (const sNum of batchSteps) {
                const sqlRecSave = pgDb.recordReceiptInSqlite(entry.workspaceRoot, { ...signedRec, step_num: sNum }, { waveNum: activeWaveNumEarly, laneId: entry.laneId });
                if (sqlRecSave && sqlRecSave.ok) receiptPersistedToSqlite = true;
              }
            } catch (sqlSaveErr) {
              void sqlSaveErr;
            }
          }
          if ((!sqliteOnlyAutoVerify || !receiptPersistedToSqlite) && RECEIPTS_FILE) {
            fs.mkdirSync(path.dirname(RECEIPTS_FILE), { recursive: true });
            let store = {};
            if (fs.existsSync(RECEIPTS_FILE)) {
              try {
                store = JSON.parse(fs.readFileSync(RECEIPTS_FILE, 'utf8')) || {};
              } catch (receiptReadErr) {
                void receiptReadErr;
              }
            }
            const laneRecKey = entry.laneId === 'default' ? wsKey : `${wsKey}::${entry.laneId}`;
            store[laneRecKey] = signedRec;
            fs.writeFileSync(RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
          }
          autoVerifyExecuted = true;
          autoVerifiedReceipt = signedRec;
          autoVerifiedKey = wsKey;
          const adaptiveTag = (adaptiveTimeoutRes && adaptiveTimeoutRes.source === 'adaptive_p95')
            ? ` | adaptive_timeout=${effectiveTimeoutMs}ms`
            : '';
          const reuseTag = executedCount === 0
            ? (reusedSubCount > 0 ? ' | SUBCMD_CACHE_REUSED' : (strippedNodeCheckCount > 0 ? ' | IN_PROCESS_SYNTAX_REUSED' : ''))
            : (reusedSubCount > 0 || strippedNodeCheckCount > 0 ? ` | subcmds_skipped=${reusedSubCount + strippedNodeCheckCount}` : '');
          const verifySummary = formatCompactVerifySummary(out, passedCount, 160);
          verifyReceiptLine = `\n[VERIFY:PASS | passed=${passedCount} | summary=${verifySummary} | post_checks=${postCheckPassedCount} | cmd=${cmdToVerify.slice(0, 64)} | sig=${sig}${adaptiveTag}${reuseTag}]`;
        } else {
          autoVerifyExecuted = true;
          verifyReceiptLine = `\n[VERIFY:PASS | IN_PROCESS_ONLY | syntax+firewall+diff=OK | post_checks=${postCheckPassedCount}]`;
        }
      } catch (vErr) {
        const diag = formatAutoVerifyFailureDiagnostic(vErr, 2000);
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_AUTO_VERIFY_FAILURE**: auto_verify command ("${cmdToVerify || 'in-process'}") failed:\n${diag}`
          }]
        };
      }
    }

    // Anti-Falsification Execution Receipt Gate
    let activeReceipt = autoVerifiedReceipt;
    const exactKeyForReceipt = entry.workspaceRoot.toLowerCase().replace(/\\/g, '/');
    const vcsRootForReceipt = (isMockWs || isSyntheticTestWorkspace(entry.workspaceRoot))
      ? entry.workspaceRoot
      : (findVcsRootUpwards(entry.workspaceRoot) || entry.workspaceRoot);
    const vcsKeyForReceipt = vcsRootForReceipt.toLowerCase().replace(/\\/g, '/');
    let receiptKey = autoVerifiedKey || exactKeyForReceipt;
    const laneExactRecKey = entry.laneId === 'default' ? exactKeyForReceipt : `${exactKeyForReceipt}::${entry.laneId}`;
    const laneVcsRecKey = entry.laneId === 'default' ? vcsKeyForReceipt : `${vcsKeyForReceipt}::${entry.laneId}`;
    const readReceiptFromFileStore = (store) => {
      if (!store || typeof store !== 'object') return null;
      if (isMockWs || isSyntheticTestWorkspace(entry.workspaceRoot)) {
        if (store[laneExactRecKey]) { receiptKey = exactKeyForReceipt; return store[laneExactRecKey]; }
        receiptKey = exactKeyForReceipt;
        return store[exactKeyForReceipt] || null;
      }
      if (store[laneExactRecKey]) { receiptKey = exactKeyForReceipt; return store[laneExactRecKey]; }
      if (store[laneVcsRecKey]) { receiptKey = vcsKeyForReceipt; return store[laneVcsRecKey]; }
      receiptKey = store[exactKeyForReceipt] ? exactKeyForReceipt : vcsKeyForReceipt;
      return store[receiptKey] || null;
    };

    if (!activeReceipt && !isSqliteOnlyMode() && RECEIPTS_FILE && fs.existsSync(RECEIPTS_FILE)) {
      try {
        const store = JSON.parse(fs.readFileSync(RECEIPTS_FILE, 'utf8')) || {};
        activeReceipt = readReceiptFromFileStore(store);
      } catch (activeReceiptErr) {
        void activeReceiptErr;
      }
    }
    if (!activeReceipt && pgDb && typeof pgDb.getLatestReceiptFromSqlite === 'function') {
      try {
        const sqlRec = pgDb.getLatestReceiptFromSqlite(entry.workspaceRoot, {
          candidateRoots: [entry.workspaceRoot, vcsRootForReceipt],
          laneId: entry.laneId
        }) || (entry.laneId !== 'default'
          ? pgDb.getLatestReceiptFromSqlite(entry.workspaceRoot, { candidateRoots: [entry.workspaceRoot, vcsRootForReceipt], laneId: 'default' })
          : null);
        if (sqlRec) {
          activeReceipt = sqlRec;
          receiptKey = sqlRec.workspace_root
            ? String(sqlRec.workspace_root).toLowerCase().replace(/\\/g, '/')
            : exactKeyForReceipt;
        }
      } catch (sqlLatestErr) {
        void sqlLatestErr;
      }
    }
    if (!activeReceipt && isSqliteOnlyMode() && RECEIPTS_FILE && fs.existsSync(RECEIPTS_FILE)) {
      try {
        const store = JSON.parse(fs.readFileSync(RECEIPTS_FILE, 'utf8')) || {};
        activeReceipt = readReceiptFromFileStore(store);
      } catch (activeReceiptErr) {
        void activeReceiptErr;
      }
    }

    if (activeReceipt) {
      if (activeReceipt.status === 'VERIFIED_FAIL' || activeReceipt.status === 'PARTIAL') {
        const reason = (activeReceipt.falsification_flags && activeReceipt.falsification_flags.length > 0)
          ? activeReceipt.falsification_flags.join(', ')
          : `Receipt status is ${activeReceipt.status} (exit ${activeReceipt.exit_code})`;
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_ANTI_FALSIFICATION_GATE**: Step ${stepNum} failed verification receipt audit (${reason}).\n\n*Remediation*: Fix failing tests or reset baseline with reset_baseline: true, then re-run test suite.`
          }]
        };
      }
      const mustCheckFreshness = args.ignore_stale_receipt !== true || (completedList.length + batchSteps.length >= (state.plan ? (state.plan.total_steps || state.plan.steps.length) : 1));
      if (mustCheckFreshness && (args.require_verified_receipt === true || claimsTestSuccess)) {
        const receiptSigValid = activeReceipt._fromSqlite
          ? pgDb.verifySqliteReceiptHmac([receiptKey, exactKeyForReceipt, vcsKeyForReceipt], activeReceipt, { workspaceRoot: entry.workspaceRoot })
          : verifyReceiptSignature(receiptKey, activeReceipt);
        if (activeReceipt.status === 'VERIFIED_PASS' && !receiptSigValid) {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_FORGED_RECEIPT_SIGNATURE**: Step ${stepNum} cites a VERIFIED_PASS receipt whose cryptographic HMAC signature is missing or invalid.\n\n*Remediation*: Execute tests via \`workbench_run_tests\` to generate an authentic v2 signed receipt.`
            }]
          };
        }
        if (activeReceipt.working_tree_hash && currHash !== 'untracked' && !acceptedReceiptHashes.has(activeReceipt.working_tree_hash)) {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_STALE_RECEIPT_GATE**: Step ${stepNum} cites test verification, but workspace receipt hash (${activeReceipt.working_tree_hash}) is stale vs current tree (${currHash}). Code was modified after the last test run.\n\n*Remediation*: Re-run \`workbench_run_tests\` on the current working tree before completing this step.`
            }]
          };
        }
        const untrackedRecTs = activeReceipt.timestamp ? Date.parse(activeReceipt.timestamp) : 0;
        if (activeReceipt.working_tree_hash === 'untracked' && untrackedRecTs > 0 && !isMockWs) {
          const currentStepObj = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps[stepNum - 1] : null;
          const stepBaselineKeys = (state.step_file_baselines && state.step_file_baselines[stepNum])
            ? Object.keys(state.step_file_baselines[stepNum])
            : [];
          const declaredTargets = Array.from(new Set([
            ...stepRelTargetsEarly,
            ...((currentStepObj && Array.isArray(currentStepObj.target_files)) ? currentStepObj.target_files : []),
            ...((state.plan && Array.isArray(state.plan.target_files)) ? state.plan.target_files : []),
            ...stepBaselineKeys
          ].map(f => String(f || '').trim()).filter(Boolean)));
          const staleUntrackedTargets = [];
          for (const relTarget of declaredTargets) {
            const fullTarget = path.isAbsolute(relTarget) ? path.resolve(relTarget) : path.resolve(entry.workspaceRoot, relTarget);
            try {
              const targetStat = fs.statSync(fullTarget);
              if (targetStat.isFile() && targetStat.mtimeMs > untrackedRecTs + 250) {
                staleUntrackedTargets.push(relTarget);
              }
            } catch (statErr) {
              void statErr;
            }
          }
          if (staleUntrackedTargets.length > 0) {
            return {
              isError: true,
              content: [{
                type: 'text',
                text: `[BLOCKED] **BLOCKED_BY_STALE_EXECUTION_RECEIPT**: Step ${stepNum} cites a non-VCS (\`untracked\`) receipt (${activeReceipt.timestamp}), but declared target file(s) were modified after the receipt (${staleUntrackedTargets.join(', ')}).\n\n*Remediation*: Re-run \`workbench_run_tests\` after final target edits before completing Step ${stepNum}.`
              }]
            };
          }
        }
        const planCreatedTs = state.plan && state.plan.created_at ? Date.parse(state.plan.created_at) : 0;
        const recTs = activeReceipt.timestamp ? Date.parse(activeReceipt.timestamp) : 0;
        if (!isMockWs && planCreatedTs > 0 && recTs > 0 && recTs + 2000 < planCreatedTs) {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_PRE_PLAN_RECEIPT**: Step ${stepNum} cites test verification, but the workspace receipt (${activeReceipt.timestamp}) predates the active blueprint (${state.plan.created_at}).\n\n*Remediation*: Run \`workbench_run_tests\` during the current execution session before claiming test completion.`
            }]
          };
        }
      }
    }

    const planTargets = (state.plan && (state.plan.blast_radius || state.plan.target_files || (state.plan.steps && state.plan.steps.flatMap(s => s.target_files || [])))) || [];
    const hasCodeTargets = planTargets.some(f => /\.(?:js|py|ts|cs|sql)$/i.test(f));
    const willBeAllDone = (completedList.length + batchSteps.filter(s => !completedList.some(c => c.step === s)).length) >= (state.plan ? (state.plan.total_steps || state.plan.steps.length) : 1);
    const isFinalCodeStep = hasCodeTargets && willBeAllDone && state.require_grounding !== false && currHash !== 'untracked' && !isMockWs;
    if ((args.require_verified_receipt === true || claimsTestSuccess || isFinalCodeStep) && activeReceipt && Array.isArray(activeReceipt.overrides_used) && (activeReceipt.overrides_used.includes('allow_test_edits') || activeReceipt.overrides_used.includes('allow_empty_tests') || activeReceipt.overrides_used.includes('reset_baseline'))) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_RECEIPT_OVERRIDE_TAINT**: Step ${stepNum} cites a receipt generated with permissive override flags (${activeReceipt.overrides_used.join(', ')}).\n\n*Remediation*: Re-run \`workbench_run_tests\` without \`allow_test_edits\`, \`allow_empty_tests\`, or \`reset_baseline\` before completing verification.`
        }]
      };
    }

    if (args.require_verified_receipt === true || claimsTestSuccess || isFinalCodeStep) {
      const treeMatches = !activeReceipt || !activeReceipt.working_tree_hash || currHash === 'untracked' || acceptedReceiptHashes.has(activeReceipt.working_tree_hash);
      if (!activeReceipt || activeReceipt.status !== 'VERIFIED_PASS' || !treeMatches) {
        const errCode = isFinalCodeStep && !claimsTestSuccess && args.require_verified_receipt !== true
          ? 'BLOCKED_BY_MISSING_FINAL_CODE_RECEIPT'
          : (claimsTestSuccess && args.require_verified_receipt !== true
          ? 'BLOCKED_BY_UNBACKED_VERIFICATION_CLAIM'
          : 'BLOCKED_BY_ANTI_FALSIFICATION_GATE');
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **${errCode}**: Step ${stepNum} claims verification success ("${combinedClaimText.trim()}"), but no active VERIFIED_PASS receipt matches working tree ${currHash} (current receipt status: ${activeReceipt ? activeReceipt.status : 'NONE'}).\n\n*Remediation*: Execute tests via \`workbench_run_tests\` so a signed VERIFIED_PASS receipt is recorded before claiming test completion.`
          }]
        };
      }

      const transcriptPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
      if (transcriptPath && fs.existsSync(transcriptPath)) {
        try {
          const stat = fs.statSync(transcriptPath);
          const readSize = Math.min(stat.size, 128 * 1024);
          const buf = Buffer.alloc(readSize);
          const fd = fs.openSync(transcriptPath, 'r');
          fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
          fs.closeSync(fd);
          const chunkLines = buf.toString('utf8').split(/\r?\n/).filter(l => l.trim().length > 0);
          let lastTestStep = -1;
          let lastWriteStep = -1;
          for (const cl of chunkLines) {
            try {
              const obj = JSON.parse(cl);
              const idx = typeof obj.step_index === 'number' ? obj.step_index : 0;
              if (obj.tool_calls && Array.isArray(obj.tool_calls)) {
                for (const tc of obj.tool_calls) {
                  const name = tc.name || (tc.function && tc.function.name) || '';
                  if (name === 'workbench_run_tests') {
                    if (idx > lastTestStep) lastTestStep = idx;
                  } else if (name === 'edit_file' || name === 'write_file' || name === 'planning_safe_write_file') {
                    const rawP = String((tc.args && (tc.args.Path || tc.args.file_path || tc.args.target_file)) || '');
                    const normWs = String(entry.workspaceRoot || '').replace(/\\/g, '/').replace(/\/+$/, '');
                    const normP = rawP.replace(/\\/g, '/');
                    const relP = (normWs && normP.toLowerCase().startsWith((normWs + '/').toLowerCase()))
                      ? normP.slice(normWs.length + 1)
                      : normP;
                    if (!/(?:(?:^|\/)(?:scratch\/|temp\/|\.system_generated)|\.tmp)/i.test(relP)) {
                      if (idx > lastWriteStep) lastWriteStep = idx;
                    }
                  }
                }
              }
            } catch (lineParseErr) {
              void lineParseErr;
            }
          }
          if (!autoVerifyExecuted && lastTestStep !== -1 && lastWriteStep !== -1 && lastWriteStep > lastTestStep && claimsTestSuccess) {
            return {
              isError: true,
              content: [{
                type: 'text',
                text: `[BLOCKED] **BLOCKED_BY_CAUSAL_TEST_ORDER_GATE**: Step ${stepNum} claims test verification, but transcript records a repository file edit (step ${lastWriteStep}) occurring AFTER the latest test execution (step ${lastTestStep}).\n\n*Remediation*: Re-run \`workbench_run_tests\` on the current working tree before completing this step.`
              }]
            };
          }
        } catch (txCausalErr) {
          void txCausalErr;
        }
      }
    }

    // IP-3 & OPT-2: Idempotent Step Deduplication, Batch Completion & In-Place Failure Upgrade
    let isDuplicateCompletion = false;
    for (const sNum of batchSteps) {
      const existingIdx = completedList.findIndex(s => s.step === sNum);
      if (existingIdx !== -1) {
        if (completedList[existingIdx].status === 'COMPLETED') {
          isDuplicateCompletion = true;
          completedList[existingIdx].summary = summary;
          if (verificationProof) completedList[existingIdx].verification_proof = verificationProof;
          completedList[existingIdx].completed_at = new Date().toISOString();
        } else {
          completedList[existingIdx] = {
            step: sNum,
            summary: summary,
            status: 'COMPLETED',
            verification_proof: verificationProof,
            previous_failures: (completedList[existingIdx].previous_failures || 0) + 1,
            completed_at: new Date().toISOString()
          };
          state.executed_steps = (state.executed_steps || 0) + 1;
        }
      } else {
        state.executed_steps = (state.executed_steps || 0) + 1;
        completedList.push({
          step: sNum,
          summary: summary,
          status: 'COMPLETED',
          verification_proof: verificationProof,
          completed_at: new Date().toISOString()
        });
      }
      if (state.plan && state.plan.plan_path) {
        syncPlanMarkdownStep(state.plan.plan_path, sNum, 'EXECUTED');
      }
    }
    for (const sNum of batchSteps) clearStepGateBlocks(state, sNum);
    state.completed_steps = completedList;

    const plannedSteps = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [];
    const completedCount = completedList.filter(s => s.status !== 'FAILED').length;
    const allPlannedStepsDone = plannedSteps.length > 0 && completedCount >= plannedSteps.length;

    const stepLabel = batchSteps.length > 1 ? `Steps ${batchSteps.join(', ')}` : `Step ${stepNum}`;
    let receiptBadge = 'NONE';
    if (activeReceipt) {
      const sigOk = verifyReceiptSignature(receiptKey, activeReceipt);
      const treeOk = !activeReceipt.working_tree_hash || currHash === 'untracked' || acceptedReceiptHashes.has(activeReceipt.working_tree_hash);
      if (!sigOk) receiptBadge = `INVALID_SIG:${activeReceipt.receipt_sig || 'none'}`;
      else if (!treeOk) receiptBadge = `STALE(${activeReceipt.working_tree_hash}):${activeReceipt.receipt_sig || 'v1'}`;
      else receiptBadge = `${activeReceipt.status}:${activeReceipt.receipt_sig || 'v1'}`;
    }
    let outputText = `[OK] **${stepLabel} Completed**${isDuplicateCompletion ? ' [IDEMPOTENT UPDATE]' : ''}: ${summary}\n[TRUTH_ATTESTATION: tree=${currHash} | modified_targets=${modifiedTargetCount} | receipt=${receiptBadge}]${verifyReceiptLine}${dbHotfixNotice}\n`;
    if (currHash && currHash !== 'untracked') { state.working_tree_hash = currHash; if (state.plan) state.plan.working_tree_hash = currHash; }

    const stepTPath = subagentTPath || resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
    const detectedStepTel = (stepTPath && stepTPath === subagentTPath && detectedSubTel)
      ? detectedSubTel
      : detectModelTelemetryFromTranscript(stepTPath);
    const stepTelemetry = (detectedStepTel && detectedStepTel.modelFamily !== 'unknown')
      ? detectedStepTel
      : (state.approved_executor_model || detectedStepTel);
    const stepBloat = scanTranscriptBloatTelemetry(stepTPath);
    if (state.step_fail_counts && state.step_fail_counts[stepNum]) {
      delete state.step_fail_counts[stepNum];
    }
    const remainingCount = plannedSteps.length > completedCount ? (plannedSteps.length - completedCount) : 0;

    if (allPlannedStepsDone) {
      state.next_step = null;
      state.next_step_model = null;
    } else if (remainingCount > 0) {
      const upcomingStepNum = Math.min(plannedSteps.length, findLowestUncompletedStepNum(plannedSteps, completedList));
      const upcomingOps = (state.plan && state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[upcomingStepNum]) || [];
      const refreshedBaseline = snapshotStepTargetFiles(entry.workspaceRoot, upcomingOps);
      const refreshedScopeBaseline = snapshotWorkspaceCodeStatus(entry.workspaceRoot);
      if (!state.step_file_baselines) state.step_file_baselines = {};
      state.step_file_baselines[upcomingStepNum] = refreshedBaseline;
      if (!state.step_scope_baselines) state.step_scope_baselines = {};
      state.step_scope_baselines[upcomingStepNum] = refreshedScopeBaseline;
      if (state.cplan_file_baselines) {
        state.cplan_file_baselines[upcomingStepNum] = refreshedBaseline;
      }
      const upcomingEscalated = state.step_fail_counts && state.step_fail_counts[upcomingStepNum];
      state.next_step = upcomingStepNum;
      state.next_step_model = (upcomingEscalated && upcomingEscalated.escalated_tier) || classifyStepModelTier(plannedSteps[upcomingStepNum - 1] || '', activeProfile);
    }

    const postSprintResetBanner = (allPlannedStepsDone && (stepTelemetry.isHydrogen || stepTelemetry.isNeon || stepTelemetry.isRetiredModel))
      ? (stepBloat.effectiveBytes >= HEAVY_HYDROGEN_UPSHIFT_BYTES
        ? `\n[POST_SPRINT_DROPDOWN_RESET | UP:MIGRATE]: Blueprint finished on "${stepTelemetry.rawLabel}" at ${Math.round(stepBloat.effectiveBytes / 1024)} KB (>= 160 KB upshift shield). Start a fresh chat or run "/migrate" BEFORE switching back to "Gemini 4 Neon (High)".`
        : (stepTelemetry.isNeon && stepTelemetry.effortTier !== 'xhigh'
          ? `\n[POST_SPRINT_STATUS: READY]: Blueprint finished on "${stepTelemetry.rawLabel}" (${Math.round(stepBloat.effectiveBytes / 1024)} KB < 160 KB). STAY on "Gemini 4 Neon (High)" (zero dropdown reset needed before the next Stage 1 task).`
          : `\n[POST_SPRINT_DROPDOWN_RESET]: Blueprint finished on "${stepTelemetry.rawLabel}". Reset model dropdown to "Gemini 4 Neon (High)" before the next Stage 1 task.`))
      : '';

    const currentStepText = plannedSteps[stepNum - 1] || '';
    const nextStepNumVal = state.next_step || (stepNum + 1);
    const nextStepText = (!allPlannedStepsDone && nextStepNumVal <= plannedSteps.length) ? (plannedSteps[nextStepNumVal - 1] || '') : '';
    const currentTier = classifyStepModelTier(currentStepText, activeProfile);
    const nextTier = (!allPlannedStepsDone && nextStepText) ? (state.next_step_model || classifyStepModelTier(nextStepText, activeProfile)) : null;
    const hasPhaseTransition = Boolean(!allPlannedStepsDone && nextTier && currentTier !== nextTier);
    const isCrossFamilyTransition = Boolean(hasPhaseTransition && ((currentTier === 'NEON_HIGH') !== (nextTier === 'NEON_HIGH')));
    const nextTierMeta = nextTier ? (MODEL_TIER_DROPDOWN_MAP[nextTier] || MODEL_TIER_DROPDOWN_MAP.HYDROGEN_HIGH) : null;
    const phaseSwitchDirective = hasPhaseTransition && nextTierMeta
      ? (isCrossFamilyTransition
        ? `\n[PHASE_MODEL_SWITCH_DIRECTIVE: REQUIRED | Step ${nextStepNumVal} transitions ${currentTier} -> ${nextTier}. Switch model dropdown to "${nextTierMeta.primaryDropdown}" before executing Step ${nextStepNumVal}.]`
        : `\n[PHASE_MODEL_SWITCH_DIRECTIVE: Step ${nextStepNumVal} transitions ${currentTier} -> ${nextTier}. Switch model dropdown to "${nextTierMeta.primaryDropdown}" at your discretion (Hydrogen sprint may continue).]`)
      : '';

    // Continuous Zero-Overhead Sprint Manifest Persistence (RFC-003 v3.7.0)
    let activeManifest = readSprintManifest(entry.workspaceRoot, { laneId: entry.laneId });
    if (!activeManifest || (state.plan_nonce && activeManifest.plan_nonce && activeManifest.plan_nonce !== state.plan_nonce)) {
      activeManifest = initSprintManifest(entry.workspaceRoot, state, { laneId: entry.laneId }).manifest;
    }
    const normaliseMutatedPaths = (items) => {
      const seen = new Set();
      const out = [];
      for (const raw of (Array.isArray(items) ? items : [])) {
        for (const part of String(raw || '').split(',')) {
          const cleaned = part.trim().replace(/^['"`]+|['"`]+$/g, '').trim().replace(/\\/g, '/');
          if (!cleaned) continue;
          const key = cleaned.toLowerCase();
          if (!seen.has(key)) { seen.add(key); out.push(cleaned); }
        }
      }
      return out;
    };
    const vcsDirtyAutoCompanions = [];
    if (sharedVcsStatus && typeof sharedVcsStatus.rawStatus === 'string' && defaultRelFiles.length > 0) {
      const candidateAutoCompanions = new Map();
      for (const rel of defaultRelFiles) {
        const companions = [
          ...resolvePackageCompanionFiles(rel),
          ...resolveCompanionBundleSiblings(rel)
        ];
        for (const comp of companions) {
          const cleanComp = String(comp || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
          if (!cleanComp) continue;
          const key = cleanComp.toLowerCase();
          if (!candidateAutoCompanions.has(key)) candidateAutoCompanions.set(key, cleanComp);
        }
      }
      if (candidateAutoCompanions.size > 0) {
        const vcsRootAbs = sharedVcsStatus.root ? path.resolve(sharedVcsStatus.root) : path.resolve(entry.workspaceRoot);
        const wsRootAbs = path.resolve(entry.workspaceRoot);
        for (const rawLine of sharedVcsStatus.rawStatus.split(/\r?\n/)) {
          if (!rawLine || !rawLine.trim()) continue;
          const rawRel = sharedVcsStatus.isSvn
            ? rawLine.slice(8).trim()
            : rawLine.slice(3).trim().replace(/^.*->\s*/, '').replace(/^"|"$/g, '');
          if (!rawRel) continue;
          let wsRel = rawRel.replace(/\\/g, '/').replace(/^\.\//, '');
          if (vcsRootAbs.toLowerCase() !== wsRootAbs.toLowerCase()) {
            const absFromVcs = path.resolve(vcsRootAbs, rawRel);
            const relFromWs = path.relative(wsRootAbs, absFromVcs).replace(/\\/g, '/').replace(/^\.\//, '');
            if (!relFromWs || relFromWs.startsWith('..') || path.isAbsolute(relFromWs)) continue;
            wsRel = relFromWs;
          }
          const matched = candidateAutoCompanions.get(wsRel.toLowerCase());
          if (matched) vcsDirtyAutoCompanions.push(matched);
        }
      }
    }
    const normStepMutated = normaliseMutatedPaths([...defaultRelFiles, ...vcsDirtyAutoCompanions]);
    const stepManifestEntry = {
      step: stepNum,
      summary,
      mutated_files: normStepMutated,
      modified_target_count: modifiedTargetCount,
      tree_hash: currHash,
      auto_verify: Boolean(autoVerifyExecuted),
      receipt_sig: (activeReceipt && activeReceipt.receipt_sig) || null,
      assertions_passed: Array.isArray(stepMachineAsserts) ? stepMachineAsserts.length : 0,
      hygiene_checked: hygieneCheckedCount,
      sweep_checked: sweepCheckedCount,
      post_check_checked: postCheckPassedCount,
      shift_left_passed: shiftLeftCleanPass,
      verify_ms: stepVerifyElapsedMs,
      completed_at: new Date().toISOString()
    };
    const existingMIdx = (activeManifest.steps || []).findIndex(s => s && s.step === stepNum);
    if (existingMIdx !== -1) activeManifest.steps[existingMIdx] = stepManifestEntry;
    else activeManifest.steps.push(stepManifestEntry);
    activeManifest.mutated_files = normaliseMutatedPaths([
      ...(Array.isArray(activeManifest.mutated_files) ? activeManifest.mutated_files : []),
      ...normStepMutated
    ]);
    if (activeReceipt && activeReceipt.receipt_sig) {
      if (!Array.isArray(activeManifest.receipts)) activeManifest.receipts = [];
      if (!activeManifest.receipts.some(r => r && r.receipt_sig === activeReceipt.receipt_sig && r.step === stepNum)) {
        activeManifest.receipts.push({ step: stepNum, status: activeReceipt.status, receipt_sig: activeReceipt.receipt_sig, tree: currHash });
      }
    }
    activeManifest.assertions_passed = (activeManifest.steps || []).reduce((acc, s) => acc + (s.assertions_passed || 0), 0);
    activeManifest.hygiene_checks_passed = (activeManifest.steps || []).reduce((acc, s) => acc + (s.hygiene_checked || 0), 0);
    activeManifest.sweep_checks_passed = (activeManifest.steps || []).reduce((acc, s) => acc + (s.sweep_checked || 0), 0);
    activeManifest.post_checks_passed = (activeManifest.steps || []).reduce((acc, s) => acc + (s.post_check_checked || 0), 0);

    let waveArchiveBanner = '';
    const isFastPathMode = state.execution_mode === 'QUICK_FIX_FAST_PATH' || state.execution_mode === 'DB_HOTFIX_FAST_PATH';
    const compConvId = (allPlannedStepsDone && !isFastPathMode)
      ? (resolveIncomingConversationId(args, state && state.plan && state.plan.plan_path, stepTPath) || state.owner_conversation_id || null)
      : null;
    const activeWaveNum = (state.plan && Number(state.plan.wave_num)) || (state.wave_program && Number(state.wave_program.active_wave)) || 1;
    if (allPlannedStepsDone && !isFastPathMode) {
      if (compConvId) activeManifest.conversation_id = compConvId;
      activeManifest.wave_num = activeWaveNum;
    }
    const savedManifestPath = writeSprintManifest(entry.workspaceRoot, activeManifest, { laneId: entry.laneId });

    if (allPlannedStepsDone && !isFastPathMode) {
      syncWaveProgramState(state, {
        waveNum: activeWaveNum,
        status: 'EXECUTED_UNAUDITED',
        planPath: (state.plan && state.plan.plan_path) || undefined,
        planNonce: state.plan_nonce || undefined,
        conversationId: compConvId || undefined,
        mutatedFiles: Array.isArray(activeManifest.mutated_files) ? activeManifest.mutated_files : undefined
      });
      try {
        if (typeof pgDb.markWaveStatusInSqlite === 'function') {
          pgDb.markWaveStatusInSqlite(entry.workspaceRoot, activeWaveNum, 'EXECUTED_UNAUDITED', { laneId: entry.laneId });
        }
      } catch (waveStatusErr) {
        void waveStatusErr;
      }
      const archivedWavePath = archiveWaveManifest(entry.workspaceRoot, {
        wave_num: activeWaveNum,
        lane_id: entry.laneId,
        conversation_id: compConvId,
        plan_nonce: state.plan_nonce || activeManifest.plan_nonce || null,
        feature: state.active_feature || activeManifest.feature || undefined,
        plan_path: (state.plan && state.plan.plan_path) || activeManifest.plan_path || null,
        manifest: activeManifest
      });
      if (archivedWavePath) {
        waveArchiveBanner = `\n[WAVE_ARCHIVED: W${activeWaveNum} | STATUS=EXECUTED_UNAUDITED | ${archivedWavePath}]`;
      }
    }

    let stepRecordedDefects = [];
    if (args.defects_observed) {
      const stepDefRes = pgDefects.recordDefects(args.defects_observed, {
        workspaceRoot: entry.workspaceRoot,
        laneId: entry.laneId,
        step: stepNum,
        source: 'planning_step_complete'
      });
      if (stepDefRes && Array.isArray(stepDefRes.entries)) {
        stepRecordedDefects = stepDefRes.entries;
      }
    }
    try {
      const batchTouchTargets = [];
      const seenTouch = new Set();
      const addTouch = (tf) => {
        const clean = String(tf || '').trim();
        if (!clean) return;
        const key = clean.toLowerCase();
        if (!seenTouch.has(key)) {
          seenTouch.add(key);
          batchTouchTargets.push(clean);
        }
      };
      for (const mf of normStepMutated) addTouch(mf);
      if (normStepMutated.length === 0 || (Array.isArray(batchSteps) && batchSteps.length > 1)) {
        const targetSteps = (Array.isArray(batchSteps) && batchSteps.length > 0) ? batchSteps : [stepNum];
        for (const sNum of targetSteps) {
          for (const tf of extractTargetFilesForStep(state, sNum)) addTouch(tf);
        }
      }
      if (batchTouchTargets.length > 0 && typeof pgDb.recordFileRiskEventInSqlite === 'function') {
        pgDb.recordFileRiskEventInSqlite(entry.workspaceRoot, {
          eventType: 'touch',
          targetFiles: batchTouchTargets
        });
      }
      if (stepRecordedDefects.length > 0 && typeof pgDb.recordFileRiskEventInSqlite === 'function') {
        for (const defEnt of stepRecordedDefects) {
          const defTargets = (defEnt && (defEnt.target_file || defEnt.file))
            ? [defEnt.target_file || defEnt.file]
            : batchTouchTargets;
          if (defTargets.length > 0) {
            pgDb.recordFileRiskEventInSqlite(entry.workspaceRoot, {
              eventType: 'defect',
              severity: defEnt && defEnt.severity,
              targetFiles: defTargets
            });
          }
        }
      }
    } catch (riskErr) {
      void riskErr;
    }
    try {
      if (activeReceipt && !receiptPersistedToSqlite) {
        for (const sNum of batchSteps) {
          pgDb.recordReceiptInSqlite(entry.workspaceRoot, { ...activeReceipt, step_num: sNum }, { waveNum: activeWaveNum, laneId: entry.laneId });
        }
      }
      for (const sNum of batchSteps) {
        pgDb.markStepStatusInSqlite(entry.workspaceRoot, sNum, 'COMPLETED', {
          summary,
          tree_hash_after: currHash || state.working_tree_hash || null,
          completed_at: new Date().toISOString()
        }, { waveNum: activeWaveNum, laneId: entry.laneId });
      }
      if (args.defects_observed) {
        pgDb.syncDefectsToSqlite(entry.workspaceRoot, pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId }), { laneId: entry.laneId });
      }
    } catch (sqlSyncErr) {
      void sqlSyncErr;
    }
    safeRecordAuditEvent(entry.workspaceRoot, {
      eventType: 'STEP_COMPLETE',
      actor: 'planning_step_complete',
      waveNum: activeWaveNum,
      stepNum,
      payload: {
        steps: batchSteps,
        summary: summary.slice(0, 200),
        tree_hash: currHash,
        receipt_sig: (activeReceipt && activeReceipt.receipt_sig) || null
      }
    }, entry.laneId);
    const openDefectsFinal = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
    const openDefectsCount = openDefectsFinal.length;
    const defectFinalLine = openDefectsCount > 0 ? `\n${pgDefects.formatDefectLedgerAnir(openDefectsFinal)}` : '';
    const xplanVerdict = (allPlannedStepsDone || state.execution_mode === 'QUICK_FIX_FAST_PATH')
      ? evaluateXplanGate(activeManifest, state, { openDefectsCount })
      : null;
    const codeFilesWithoutShiftLeft = (activeManifest.steps || []).some(s =>
      s && Array.isArray(s.mutated_files) &&
      s.mutated_files.some(f => /\.(?:js|mjs|cjs|ts|cs|sql|py|json)$/i.test(f)) &&
      s.shift_left_passed !== true
    );
    if (xplanVerdict && (openDefectsCount > 0 || codeFilesWithoutShiftLeft) && xplanVerdict.decision !== 'RUN_XPLAN') {
      xplanVerdict.decision = 'RUN_XPLAN';
      if (openDefectsCount > 0 && !xplanVerdict.reasons.some(r => r.startsWith('OPEN_DEFECTS='))) {
        xplanVerdict.reasons.push(`OPEN_DEFECTS=${openDefectsCount}`);
      }
      if (codeFilesWithoutShiftLeft && !xplanVerdict.reasons.includes('SHIFT_LEFT_UNVERIFIED')) {
        xplanVerdict.reasons.push('SHIFT_LEFT_UNVERIFIED');
      }
    }
    const xplanGateBanner = xplanVerdict
      ? `\n[XPLAN_GATE: ${xplanVerdict.decision} | REASONS: ${xplanVerdict.reasons.join(',')} | MANIFEST: ${savedManifestPath || 'none'}]`
      : '';

    const activeStepModelLabel = (stepTelemetry && stepTelemetry.rawLabel) || 'current';
    if (state.execution_mode === 'STEP_BY_STEP' || state.execution_mode === 'DB_HOTFIX_FAST_PATH' || state.execution_mode === 'QUICK_FIX_FAST_PATH') {
      const wasQuickFix = state.execution_mode === 'QUICK_FIX_FAST_PATH';
      state.stage = 'STAGE_1_DISCUSSION';
      state.allowed_steps = 0;
      if (state.execution_mode === 'DB_HOTFIX_FAST_PATH' || wasQuickFix) state.execution_mode = null;
      const qfGateDec = xplanVerdict ? xplanVerdict.decision : (openDefectsCount > 0 ? 'RUN_XPLAN' : 'SKIP_SAFE');
      const qfGateReasons = (xplanVerdict && Array.isArray(xplanVerdict.reasons) && xplanVerdict.reasons.length > 0)
        ? xplanVerdict.reasons.join(',')
        : (openDefectsCount > 0 ? `OPEN_DEFECTS=${openDefectsCount}` : 'QUICK_FIX_FAST_PATH');
      const nextPhaseAfterStep = wasQuickFix
        ? (qfGateDec === 'RUN_XPLAN' ? 'AWAITING_XPLAN' : 'XPLAN_PASSED')
        : (allPlannedStepsDone ? (xplanVerdict && xplanVerdict.decision === 'RUN_XPLAN' ? 'AWAITING_XPLAN' : 'XPLAN_PASSED') : 'EXECUTING');
      setWorkflowPhase(state, nextPhaseAfterStep);
      saveWorkspaceState(entry);
      if (wasQuickFix) {
        outputText += `\n[LOCKED] **QUICK_FIX_FAST_PATH COMPLETE** -> STAGE_1_DISCUSSION.${defectFinalLine}\n[XPLAN_GATE: ${qfGateDec} | REASONS: ${qfGateReasons} | MANIFEST: ${savedManifestPath || 'none'}]${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: nextPhaseAfterStep, workspaceRoot: entry.workspaceRoot, activeModel: activeStepModelLabel, targetModel: 'Gemini 4 Neon (High)', isQuickFix: true, xplanGate: qfGateDec, effectiveBytes: stepBloat.effectiveBytes })}`;
      } else {
        outputText += `\n[LOCKED] **AUTOMATIC STEP RATCHET**: Execution gate has automatically re-locked to **STAGE_1_DISCUSSION**.\nTo execute the next step, developer must issue the command: **go** (or **proceed**).`;
        if (allPlannedStepsDone) {
          const xGateDec = xplanVerdict ? xplanVerdict.decision : 'SKIP_SAFE';
          outputText += `\n[GOAL ACHIEVED] **100% BLUEPRINT EXECUTION COMPLETE** (${completedCount} / ${plannedSteps.length} steps).\n[ENCYCLOPEDIA_COMPOUND_CHECK: If this sprint forged a reusable cross-project pattern or root-cause vaccine, persist it via workbench_encyclopedia_learn.]${defectFinalLine}${postSprintResetBanner}${waveArchiveBanner}${xplanGateBanner}${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: xGateDec === 'RUN_XPLAN' ? 'AWAITING_XPLAN' : 'XPLAN_PASSED', workspaceRoot: entry.workspaceRoot, activeModel: activeStepModelLabel, targetModel: 'Gemini 4 Neon (High)', isPostSprint: true, xplanGate: xGateDec, effectiveBytes: stepBloat.effectiveBytes })}`;
        } else if (state.next_step && state.next_step_model) {
          const nextMeta = MODEL_TIER_DROPDOWN_MAP[state.next_step_model] || MODEL_TIER_DROPDOWN_MAP.HYDROGEN_HIGH;
          outputText += `\n[NEXT_STEP_MODEL: Step ${state.next_step} -> ${state.next_step_model} (${nextMeta.primaryDropdown})]${phaseSwitchDirective}${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: 'EXECUTING', workspaceRoot: entry.workspaceRoot, activeModel: activeStepModelLabel, targetModel: nextMeta.primaryDropdown, hasRemainingSteps: true, effectiveBytes: stepBloat.effectiveBytes })}`;
        }
      }
    } else if (allPlannedStepsDone) {
      // IP-8 & BS-10: 100% Goal Completion Auto-Lock (preserves completed_steps lineage)
      const xGateDec = xplanVerdict ? xplanVerdict.decision : 'SKIP_SAFE';
      state.stage = 'STAGE_1_DISCUSSION';
      setWorkflowPhase(state, xGateDec === 'RUN_XPLAN' ? 'AWAITING_XPLAN' : 'XPLAN_PASSED');
      state.allowed_steps = 0;
      state.execution_mode = null;
      saveWorkspaceState(entry);
      outputText += `\n[LOOP] Continuing BATCH_EXECUTION mode.\n[GOAL ACHIEVED] **100% BLUEPRINT EXECUTION COMPLETE** (${completedCount} / ${plannedSteps.length} steps). Gate automatically re-locked to **STAGE_1_DISCUSSION**.\n[ENCYCLOPEDIA_COMPOUND_CHECK: If this sprint forged a reusable cross-project pattern or root-cause vaccine, persist it via workbench_encyclopedia_learn.]${defectFinalLine}${postSprintResetBanner}${waveArchiveBanner}${xplanGateBanner}${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: state.workflow_phase, workspaceRoot: entry.workspaceRoot, activeModel: activeStepModelLabel, targetModel: 'Gemini 4 Neon (High)', isPostSprint: true, xplanGate: xGateDec, effectiveBytes: stepBloat.effectiveBytes })}`;
    } else {
      if (state.execution_mode === 'BOUNDED_SPRINT' && state.executed_steps >= state.allowed_steps) {
        state.stage = 'STAGE_1_DISCUSSION';
        setWorkflowPhase(state, 'EXECUTING');
        state.allowed_steps = 0;
        state.execution_mode = null;
        saveWorkspaceState(entry);
        const boundedTargetMeta = MODEL_TIER_DROPDOWN_MAP[state.next_step_model || 'HYDROGEN_HIGH'] || MODEL_TIER_DROPDOWN_MAP.HYDROGEN_HIGH;
        outputText += `\n[LOCKED] **SPRINT BOUNDARY REACHED** (${state.executed_steps} steps completed in sprint). Gate automatically re-locked to **STAGE_1_DISCUSSION**.\nTo continue, developer must issue: **go**, **go <N>**, or **go all**.${phaseSwitchDirective}${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: 'EXECUTING', workspaceRoot: entry.workspaceRoot, activeModel: activeStepModelLabel, targetModel: boundedTargetMeta.primaryDropdown, hasRemainingSteps: true, effectiveBytes: stepBloat.effectiveBytes })}`;
      } else if (isCrossFamilyTransition) {
        // Cross-family transition (NEON_HIGH <-> HYDROGEN_*) requires human dropdown change before next step
        state.stage = 'STAGE_1_DISCUSSION';
        setWorkflowPhase(state, 'CROSS_FAMILY_PAUSE');
        state.allowed_steps = 0;
        saveWorkspaceState(entry);
        outputText += `\n[LOCKED] **CROSS-FAMILY MODEL SWITCH PAUSE**: Gate paused for mandatory dropdown transition (${currentTier} -> ${nextTier}).${phaseSwitchDirective}\nSwitch Model Selection to "${nextTierMeta.primaryDropdown}", then type "sprint" or "go" to execute Step ${nextStepNumVal}.${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: 'CROSS_FAMILY_PAUSE', workspaceRoot: entry.workspaceRoot, activeModel: activeStepModelLabel, targetModel: nextTierMeta.primaryDropdown, isCrossFamilyPause: true, nextDropdown: nextTierMeta.primaryDropdown, effectiveBytes: stepBloat.effectiveBytes })}`;
      } else {
        // RFC-003 v3.5.0: Uninterrupted sprint auto-backups & auto-applies Step k+1 compiled patches
        const nextStepNum = state.next_step || (stepNum + 1);
        const nextOps = (state.plan && state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[nextStepNum]) || [];
        backupStepTargetFiles(
          entry.workspaceRoot,
          nextStepNum,
          nextOps,
          state.plan && state.plan.compiled_patches,
          { laneId: entry.laneId }
        );
        try {
          const nextSnapTargets = extractStepTargetRelPaths(nextOps, state.plan && state.plan.compiled_patches, nextStepNum);
          pgDb.captureStepSnapshotsToSqlite(entry.workspaceRoot, nextStepNum, nextSnapTargets, { preserveExisting: true, waveNum: activeWaveNum, laneId: entry.laneId });
        } catch (snapErr) {
          void snapErr;
        }
        if (!state.auto_applied_patches || typeof state.auto_applied_patches !== 'object') state.auto_applied_patches = {};
        const nextAutoMeta = state.auto_applied_patches[nextStepNum] || { appliedKeys: [], appliedOpIds: [] };
        let nextPatchNotice = '';
        if (args.apply_compiled_patches !== false && state.plan && Array.isArray(state.plan.compiled_patches) && state.plan.compiled_patches.length > 0) {
          const nextHasPatches = state.plan.compiled_patches.some(p => p.stepNum === nextStepNum);
          if (nextHasPatches) {
            const npRes = applyCompiledPatches(state.plan.compiled_patches, entry.workspaceRoot, nextStepNum, {
              alreadyAppliedKeys: nextAutoMeta.appliedKeys || []
            });
            if (!npRes.ok) {
              return {
                isError: true,
                content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_PATCH_APPLICATION_FAILURE**: ${npRes.error}` }]
              };
            }
            invalidateTreeHashCache(entry.workspaceRoot);
            if (npRes.applied > 0) {
              nextAutoMeta.appliedKeys = Array.from(new Set([...(nextAutoMeta.appliedKeys || []), ...(npRes.appliedKeys || [])]));
              nextAutoMeta.appliedOpIds = Array.from(new Set([...(nextAutoMeta.appliedOpIds || []), ...(npRes.appliedOpIds || [])]));
              state.auto_applied_patches[nextStepNum] = nextAutoMeta;
              nextPatchNotice = `\n- Applied Pre-Compiled Patches (Step ${nextStepNum}): ${npRes.applied} slice(s)`;
            }
          }
        }
        saveWorkspaceState(entry);
        const nextPatchesMeta = (state.plan && Array.isArray(state.plan.compiled_patches))
          ? state.plan.compiled_patches.filter(p => p.stepNum === nextStepNum)
          : [];
        const { remainingOps: remNextOps, dedupBanner: nextDedupBanner } = deduplicateStepOpsWithAutoApplied(
          nextOps,
          nextAutoMeta.appliedOpIds || [],
          nextPatchesMeta
        );
        const advisoryPhaseNote = hasPhaseTransition
          ? `${phaseSwitchDirective}\n[ADVISORY_MODEL_PHASE: Step ${nextStepNum} tagged ${nextTier}; continuing uninterrupted ${stepTelemetry.rawLabel || 'Hydrogen'} sprint]`
          : '';
        const nextDedupLine = nextDedupBanner ? `\n${nextDedupBanner}` : '';
        const allNextOpsAutoApplied = Boolean(nextOps.length > 0 && remNextOps.length === 0 && (nextAutoMeta.appliedOpIds || []).length > 0);
        const nextAllOpsLine = allNextOpsAutoApplied ? `\n[ALL_OPS_AUTO_APPLIED | CALL_STEP_COMPLETE_DIRECTLY]` : '';
        const nextOpsBlock = remNextOps.length > 0 ? `\n[NEXT_STEP_${nextStepNum}_OPS]:\n` + remNextOps.join('\n') : '';
        if (!(entry.sentSliceHashes instanceof Set)) entry.sentSliceHashes = new Set();
        const nextOpLineRanges = buildDeclaredStepOpLineRanges(state.plan, nextStepNum, nextAutoMeta.appliedOpIds || []);
        const nextPreCached = preLoadDiskTargets(remNextOps, entry.workspaceRoot, activeProfile || 'hydrogen', {
          includeNextContext: args.include_next_context !== false,
          sentSliceHashes: entry.sentSliceHashes,
          sliceCacheAdapter: createSliceCacheAdapter(entry.workspaceRoot, state),
          opLineRanges: nextOpLineRanges
        });
        const nextDirectiveBlock = formatStepDirectiveBlock(state.plan, nextStepNum);
        const nextStepMicroBanner = resolveStepMicroBanner(entry.workspaceRoot, nextStepNum, state);
        outputText += `\n[LOOP] Continuing BATCH_EXECUTION mode.${advisoryPhaseNote}${nextPatchNotice}${nextDedupLine}${nextAllOpsLine}${nextOpsBlock}${nextPreCached}${nextDirectiveBlock}${nextStepMicroBanner}`;
      }
    }

    const radarBytes = (stepBloat && typeof stepBloat.effectiveBytes === 'number') ? stepBloat.effectiveBytes : 0;
    const isNeonRadarStep = (activeProfile === 'neon_high' || currentTier === 'NEON_HIGH');
    const effectiveWarnBytes = isNeonRadarStep ? NEON_CONTEXT_RADAR_WARN_BYTES : CONTEXT_RADAR_WARN_BYTES;
    if (radarBytes >= CONTEXT_RADAR_PAUSE_BYTES) {
      outputText += `\n[CONTEXT_RADAR: PAUSE_SPRINT_NOW | KB=${Math.round(radarBytes / 1024)}>=${Math.round(CONTEXT_RADAR_PAUSE_BYTES / 1024)} | Recommend /migrate -> /resume before continuing next step to prevent context compaction.]`;
    } else if (radarBytes >= effectiveWarnBytes) {
      outputText += `\n[CONTEXT_RADAR: WARN | KB=${Math.round(radarBytes / 1024)}>=${Math.round(effectiveWarnBytes / 1024)} | Approaching compaction zone; plan /migrate at next clean boundary.]`;
    }
    if (stepBloat && Number(stepBloat.recentEofCount || 0) >= 2) {
      outputText += `\n[API_EOF_STORM: COUNT=${Number(stepBloat.recentEofCount)} | Split edits to <=2/turn, switch to Hydrogen or /migrate -> /resume]`;
    }

    return {
      content: [{
        type: 'text',
        text: capStepCompleteOutput(outputText, 10240)
      }]
    };
  }

  return {
    MAX_AUTO_VERIFY_TIMEOUT_MS,
    formatAutoVerifyFailureDiagnostic,
    formatCompactVerifySummary,
    splitSafeVerifyAndChain,
    parseVerifyArgvTokens,
    normaliseCheckedTargetKey,
    isRedundantNodeCheckSubCmd,
    extractParallelNodeScriptJob,
    runParallelNodeVerifyBatch,
    truncateUtf8ToBytes,
    capStepCompleteOutput,
    buildDeclaredStepOpLineRanges,
    resolveStepMicroBanner,
    recordStepGateBlock,
    clearStepGateBlocks,
    findStepBaselineEntry,
    extractAddedLinesFromBaseline,
    isMinifyScriptCmd,
    handleStepComplete,
    executeStepCompleteCore
  };
}

module.exports = {
  createStepCompleteHandler,
  MAX_AUTO_VERIFY_TIMEOUT_MS
};
