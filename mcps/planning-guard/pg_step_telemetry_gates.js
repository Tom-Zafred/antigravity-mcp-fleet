'use strict';

/**
 * planning-guard v7.0.1 - Step Telemetry, Model Sentry & Fast-Path Gates (pg_step_telemetry_gates.js)
 * Architecture: Flat 185-File Acyclic DAG (imports only node:fs and ./pg_telemetry)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const {
  auditDbHotfixDiffGuardrails,
  auditQuickFixDestructiveGuardrails,
  classifyStepModelTier,
  detectModelTelemetryFromTranscript,
  evaluateStepModelCompatibility,
  hasDisallowedStage2SubagentCall,
  hasDisallowedSvnSwarmOrWorktreeCall,
  isSvnOnlyWorkspace,
  resolveLiveOrExplicitTranscript,
  scanTranscriptBloatTelemetry
} = require('./pg_telemetry');

function resolveStepSubagentTelemetry(args, entry, state) {
  const subagentTPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
  const detectedSubTel = subagentTPath ? detectModelTelemetryFromTranscript(subagentTPath) : null;
  const subagentTel = (detectedSubTel && detectedSubTel.modelFamily !== 'unknown')
    ? detectedSubTel
    : (state.approved_executor_model || detectedSubTel);
  return { subagentTPath, detectedSubTel, subagentTel };
}

function formatModelBlockDetail(stepCompat, bs) {
  if (stepCompat.code === 'BLOCKED_BY_CARBON_IN_EXECUTION_SENTRY') {
    return `Stage 2 model ("${stepCompat.actualLabel}") is strictly a Stage 1 Architect model and is hard-blocked in Stage 2 execution for Step ${bs} (${stepCompat.requiredTier}).`;
  }
  if (stepCompat.code === 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY') {
    return `Stage 2 model ("${stepCompat.actualLabel}") is not permitted for Step ${bs} (${stepCompat.requiredTier}).`;
  }
  if (stepCompat.code === 'BLOCKED_BY_STEP_EFFORT_UNDERPROVISION') {
    return `Step ${bs} requires **${stepCompat.requiredTier}** ("${stepCompat.expectedPrimary}"), but active selector is under-provisioned ("${stepCompat.actualLabel}").`;
  }
  if (stepCompat.code === 'BLOCKED_BY_STEP_EFFORT_OVERPROVISION') {
    return `Step ${bs} requires **${stepCompat.requiredTier}** ("${stepCompat.expectedPrimary}"), but active selector is over-provisioned ("${stepCompat.actualLabel}").`;
  }
  if (stepCompat.code === 'BLOCKED_BY_STEP_MODEL_SENTRY') {
    return `Step ${bs} requires **${stepCompat.requiredTier}**, but active selector is "${stepCompat.actualLabel}".`;
  }
  return `Stage 2 model ("${stepCompat.actualLabel}") is retired or below the Neon/Helium execution threshold.`;
}

function enforceStage2ModelSentry(args, state, batchSteps, detectedSubTel, subagentTPath) {
  if (args.bypass_model_gate === true) return null;
  if (state.execution_mode === 'DB_HOTFIX_FAST_PATH' || state.execution_mode === 'QUICK_FIX_FAST_PATH') return null;
  if (!detectedSubTel || detectedSubTel.modelFamily === 'unknown') return null;

  const activeProfile = (state.plan && state.plan.executor_profile) || 'helium';
  const plannedStepsForSentry = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [];
  const sentryBloat = subagentTPath ? scanTranscriptBloatTelemetry(subagentTPath) : null;
  for (const bs of batchSteps) {
    const rawSentryTier = plannedStepsForSentry[bs - 1]
      ? classifyStepModelTier(plannedStepsForSentry[bs - 1], activeProfile)
      : (activeProfile === 'neon_high' ? 'NEON_HIGH' : 'HELIUM_HIGH');
    const escalatedSentry = state.step_fail_counts && state.step_fail_counts[bs];
    const stepTierForSentry = (escalatedSentry && escalatedSentry.escalated_tier) || rawSentryTier;
    const stepCompat = evaluateStepModelCompatibility(stepTierForSentry, detectedSubTel, {
      recentEofCount: sentryBloat ? sentryBloat.recentEofCount : 0
    });
    if (!stepCompat.ok) {
      const blockDetail = formatModelBlockDetail(stepCompat, bs);
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **${stepCompat.code}**: ${blockDetail}\n\n*Remediation*: Switch model dropdown to **${stepCompat.expectedPrimary}** before completing Step ${bs}.`
        }]
      };
    }
  }
  return null;
}

function readTranscriptDeltaTail(subagentTPath, state) {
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
  if (candidateOffset) {
    const fpLen = Math.min(64, state.last_approval_byte_offset);
    const fd = fs.openSync(subagentTPath, 'r');
    try {
      const fpBuf = Buffer.allocUnsafe(fpLen);
      fs.readSync(fd, fpBuf, 0, fpLen, state.last_approval_byte_offset - fpLen);
      if (fpBuf.toString('base64') === state.last_approval_tail_fingerprint) {
        const readLen = tStat.size - state.last_approval_byte_offset;
        if (readLen <= 0) return '';
        const buf = Buffer.allocUnsafe(readLen);
        fs.readSync(fd, buf, 0, readLen, state.last_approval_byte_offset);
        return buf.toString('utf8');
      }
    } finally {
      try { fs.closeSync(fd); } catch (err) { void err; }
    }
  }
  return fs.readFileSync(subagentTPath, 'utf8');
}

function enforceTranscriptSubagentAndSvnGates(workspaceRoot, state, subagentTPath, subagentTel) {
  if (!subagentTPath || !fs.existsSync(subagentTPath)) return null;
  try {
    const tText = readTranscriptDeltaTail(subagentTPath, state);
    if (tText && hasDisallowedStage2SubagentCall(tText, subagentTel, state.last_approval_step_index)) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_SUBAGENT_QUOTA_GATE**: Stage 2 transcript contains a disallowed non-browser invoke_subagent Model ("flash", "flash_lite", "pro", "neon", "carbon", "hydrogen", or "argon", or omitted off Helium/Neon).\n\n*Remediation*: Offload code/repo inspection to sub-millisecond MCP tools (\`workbench_fast_search\`, \`workbench_extract_signatures\`, \`sql_get_schema\`) or pass \`Model: "inherit"\` on Helium (only built-in \`TypeName: "browser"\` may use \`Model: "flash"\`).`
        }]
      };
    }
    if (tText && isSvnOnlyWorkspace(workspaceRoot)) {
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
  return null;
}

function enforceFastPathStepGuardrails(workspaceRoot, state, modifiedFiles, summary) {
  let dbHotfixNotice = '';
  if (state.execution_mode === 'DB_HOTFIX_FAST_PATH') {
    const dbAudit = auditDbHotfixDiffGuardrails(workspaceRoot, state, modifiedFiles || []);
    if (!dbAudit.ok) {
      return {
        block: {
          isError: true,
          content: [{ type: 'text', text: `[BLOCKED] **${dbAudit.code}**: ${dbAudit.reason}` }]
        },
        dbHotfixNotice
      };
    }
    const uploadMode = dbAudit.hasCsChange ? 'RELEASE_BINARIES_AND_SQL' : 'SQL_ONLY_NO_APP_OFFLINE';
    const warnLines = dbAudit.warnings.length > 0 ? `\n[SQL_RECURRENCE_ADVISORIES]: ${dbAudit.warnings.join(' | ')}` : '';
    dbHotfixNotice = `${warnLines}\n[DB_HOTFIX_UPLOAD_READY: MODE=${uploadMode} | FILES=${dbAudit.files.join(', ') || 'verified'}]`;
  }
  if (state.execution_mode === 'QUICK_FIX_FAST_PATH') {
    const qfAudit = auditQuickFixDestructiveGuardrails(workspaceRoot, state, modifiedFiles || [], summary);
    if (!qfAudit.ok) {
      return {
        block: {
          isError: true,
          content: [{ type: 'text', text: `[BLOCKED] **${qfAudit.code}**: ${qfAudit.reason}` }]
        },
        dbHotfixNotice
      };
    }
  }
  return { block: null, dbHotfixNotice };
}

module.exports = {
  resolveStepSubagentTelemetry,
  enforceStage2ModelSentry,
  enforceTranscriptSubagentAndSvnGates,
  enforceFastPathStepGuardrails
};
