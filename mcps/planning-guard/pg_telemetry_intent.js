/**
 * planning-guard v7.0.1 - L1 Telemetry Operator Intent Verification Module (pg_telemetry_intent.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: Node builtins, ./pg_state, ./pg_telemetry_nonce)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  EXPLICIT_NEON_PROFILE_REGEX,
  QUICK_FIX_COMMIT_ACTION_REGEX,
  QUICK_FIX_DESTRUCTIVE_REGEX,
  QUICK_FIX_EXPLICIT_FLAG_REGEX,
  QUICK_FIX_GIST_APPLY_REGEX,
  QUICK_FIX_LEADING_FLAG_REGEX,
  QUICK_FIX_NATURAL_FIX_REGEX,
  QUICK_FIX_PLAN_CMD_REGEX,
  QUICK_FIX_QUESTION_MARK_REGEX,
  QUICK_FIX_TRAILING_CLI_LINE_REGEX,
  QUICK_FIX_USER_COMMIT_INTENT_REGEX,
  QUICK_FIX_USER_SYNC_INTENT_REGEX
} = require('./pg_state');
const {
  stripTranscriptSettingsAndMetadata,
  preferCompactTranscriptPath
} = require('./pg_telemetry_nonce');

function isAskQuestionReply(rawContent, userText) {
  if (/ask_question|<USER_ANSWERS>|"answers"\s*:/i.test(rawContent)) return true;
  if (/^\s*(?:The user answered|Selected option|Answer(?:s)?\s*:|Q\d+:|Option\s+\d+)/i.test(userText)) return true;
  return false;
}

function scanNeonIntentLines(lines, sourceFile) {
  let sawJsonLine = false;
  let sawAskQuestionBefore = false;
  let inspectedUserTurns = 0;

  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith('{')) continue;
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
          return { decided: true, sawJsonLine, result: { ok: true, matchedCommand: match[0], sourceFile } };
        }
        // Skip ask_question replies and look back further in the active Stage 1 cycle
        if (isAskQuestionReply(rawContent, userText) || sawAskQuestionBefore) {
          sawAskQuestionBefore = false;
          inspectedUserTurns++;
          continue;
        }
        // Explicit non-neon cplan command overrides any older nplan
        if (/\bcplan\b/i.test(userText)) {
          return {
            decided: true,
            sawJsonLine,
            result: { ok: false, reason: 'Latest USER_INPUT requested default "cplan" (not "nplan" / "cplan neon").' }
          };
        }
        inspectedUserTurns++;
        if (inspectedUserTurns >= 6) break;
      }
    } catch (parseErr) { void parseErr; }
  }
  return { decided: false, sawJsonLine, result: null };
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
  try {
    const stat = fs.statSync(candidatePath);
    if (stat.size === 0) return { ok: false, reason: 'Transcript is empty.' };
    const tailSize = Math.min(stat.size, 1024 * 1024);
    const buf = Buffer.alloc(tailSize);
    const fd = fs.openSync(candidatePath, 'r');
    try {
      fs.readSync(fd, buf, 0, tailSize, Math.max(0, stat.size - tailSize));
    } finally {
      try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
    }
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
    const sourceFile = path.basename(candidatePath);
    const scanned = scanNeonIntentLines(lines, sourceFile);
    if (scanned.decided) return scanned.result;
    if (!scanned.sawJsonLine) {
      const strippedPlain = stripTranscriptSettingsAndMetadata(text);
      const plainMatch = strippedPlain.match(EXPLICIT_NEON_PROFILE_REGEX);
      if (plainMatch) {
        return { ok: true, matchedCommand: plainMatch[0], sourceFile };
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

const QUICK_FIX_AFFIRMATIVE_REGEX = /^\s*(?:yes|yep|yeah|sure|ok|okay|fix\s+it|fix\s+that|go\s+ahead|do\s+it|please\s+fix(?:\s+(?:it|that|this))?|apply\s+it|proceed|take\s+it)\b[.!]*\s*$/i;
const QUICK_FIX_QUOTED_GO_REGEX = /^\s*(?:"go"|'go'|go)[.!]*\s*$/i;
const QUICK_FIX_PROPOSAL_SIGNAL_REGEX = /\b(?:quick_fix|QUICK_FIX_P2|P2_BACKLOG_DEFERRED|DEFERRED_P2|same[\s-]chat|bounded\s+(?:1|2|<=?\s*2)[\s-]file|shall\s+we\s+fix|fix\s+(?:this|the)\s+(?:deferred\s+)?P2)\b/i;

function readLatestTranscriptUserText(transcriptPath) {
  let latestUserText = '';
  let prevAssistantText = '';
  let sourceFile = 'action_summary';
  if (!transcriptPath) return { ok: true, latestUserText, prevAssistantText, sourceFile };
  const candidatePath = preferCompactTranscriptPath(transcriptPath);
  if (!fs.existsSync(candidatePath)) return { ok: true, latestUserText, prevAssistantText, sourceFile };
  try {
    const stat = fs.statSync(candidatePath);
    if (stat.size <= 0) return { ok: true, latestUserText, prevAssistantText, sourceFile };
    const tailSize = Math.min(stat.size, 262144);
    const buf = Buffer.alloc(tailSize);
    const fd = fs.openSync(candidatePath, 'r');
    try {
      fs.readSync(fd, buf, 0, tailSize, Math.max(0, stat.size - tailSize));
    } finally {
      try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
    }
    const lines = buf.toString('utf8').split(/\r?\n/).filter(l => l.trim().length > 0);
    let sawJson = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed.startsWith('{')) continue;
      sawJson = true;
      try {
        const obj = JSON.parse(trimmed);
        if (!obj || obj.type === 'USER_SETTINGS_CHANGE') continue;
        if (!latestUserText) {
          if (obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT') {
            const stripped = stripTranscriptSettingsAndMetadata(String(obj.content || obj.text || ''));
            if (stripped) {
              latestUserText = stripped;
              sourceFile = path.basename(candidatePath);
            }
          }
          continue;
        }
        if (obj.type === 'USER_INPUT' || obj.source === 'USER_EXPLICIT') {
          break;
        }
        if (obj.type === 'PLANNER_RESPONSE') {
          const assistantRaw = String(obj.content || obj.text || obj.response || obj.message || '').trim();
          if (assistantRaw) {
            prevAssistantText = assistantRaw;
            break;
          }
        }
      } catch (parseErr) { void parseErr; }
    }
    if (!sawJson) {
      latestUserText = stripTranscriptSettingsAndMetadata(buf.toString('utf8'));
      sourceFile = path.basename(candidatePath);
    }
    return { ok: true, latestUserText, prevAssistantText, sourceFile };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function evaluateQuickFixPromptPolicy(probeText, summaryStr, sourceFile, prevAssistantText = '') {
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
  const hasProposalSignal = QUICK_FIX_PROPOSAL_SIGNAL_REGEX.test(String(prevAssistantText || ''));
  const hasAffirmativeFollowup = !hasExplicitFixFlag && !hasNaturalFixImperative &&
    QUICK_FIX_AFFIRMATIVE_REGEX.test(probeText) &&
    hasProposalSignal;
  const hasQuotedGoFollowup = !hasExplicitFixFlag && !hasNaturalFixImperative && !hasAffirmativeFollowup &&
    QUICK_FIX_QUOTED_GO_REGEX.test(probeText) &&
    hasProposalSignal;
  if (!hasExplicitFixFlag && !hasNaturalFixImperative && !hasAffirmativeFollowup && !hasQuotedGoFollowup) {
    return {
      ok: false,
      code: 'BLOCKED_BY_QUICK_FIX_INTENT',
      reason: `Operator prompt ("${probeText.slice(0, 100)}") does not include an explicit "--fix" (or "qfix" / "quick-fix" / anchored natural fix imperative) directive. Stay in Stage 1 discussion or author a cplan.`
    };
  }
  const destructiveM = `${probeText}\n${summaryStr}`.match(QUICK_FIX_DESTRUCTIVE_REGEX);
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
    matchedIntent: hasQuotedGoFollowup
      ? 'quoted_go_quick_fix'
      : (hasAffirmativeFollowup
        ? 'affirmative_followup_quick_fix'
        : (hasNaturalFixImperative ? 'natural_fix_imperative' : 'explicit_fix_flag')),
    isOperational: true,
    allowCommit,
    allowGistApply,
    operatorText: probeText.slice(0, 200),
    sourceFile
  };
}

function verifyQuickFixOperatorIntent(transcriptPath, actionSummary = '') {
  const summaryStr = String(actionSummary || '').trim();
  const readRes = readLatestTranscriptUserText(transcriptPath);
  if (!readRes.ok) {
    return { ok: false, code: 'BLOCKED_BY_QUICK_FIX_INTENT', reason: `Transcript read error: ${readRes.error}` };
  }
  return evaluateQuickFixPromptPolicy(readRes.latestUserText, summaryStr, readRes.sourceFile, readRes.prevAssistantText);
}

module.exports = {
  verifyExplicitNeonProfileIntent,
  verifyQuickFixOperatorIntent
};
