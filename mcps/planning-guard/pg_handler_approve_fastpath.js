'use strict';

/**
 * planning-guard v7.0.1 - L3 Approval Fast-Paths: DB Hotfix & Quick-Fix (pg_handler_approve_fastpath.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_state, ./pg_telemetry, ./pg_db, ./pg_handler_common, ./pg_handler_lanes)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  QUICK_FIX_MAX_SOURCE_FILES,
  QUICK_FIX_MINIFIED_FILE_REGEX,
  backupStepTargetFiles,
  invalidateTreeHashCache,
  isTestOrDocOnlyPath,
  snapshotRootEntries,
  snapshotStepTargetFiles,
  snapshotWorkspaceCodeStatus
} = require('./pg_state');
const {
  auditQuickFixDestructiveGuardrails,
  buildModelPhases,
  resolveIncomingConversationId,
  verifyQuickFixOperatorIntent,
  verifyTranscriptDbErrorSignature
} = require('./pg_telemetry');
const pgDb = require('./pg_db');
const { safeRecordAuditEvent, saveWorkspaceState } = require('./pg_handler_common');
const { computeLaneAwareTreeHash, formatTargetFileConflictError } = require('./pg_handler_lanes');

function validateDbHotfixInputs(args, entry, tPath, validateFastPathModelGate) {
  const sigRes = verifyTranscriptDbErrorSignature(tPath);
  if (!sigRes.ok) {
    return {
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_MISSING_DB_ERROR_SIGNATURE**: \`fast_path: "db_error_log"\` refused because no authentic database error signature was found in the latest USER_INPUT (${sigRes.reason}).\n\n*Remediation*: Author a Stage 1 \`cplan\` blueprint and wait for human "go".`
        }]
      }
    };
  }
  const dbModelCheck = validateFastPathModelGate(args, tPath, 'DB_HOTFIX_FAST_PATH');
  if (!dbModelCheck.ok) return { errorResult: dbModelCheck.errorResult };
  const targetFiles = Array.isArray(args.target_files)
    ? args.target_files.map(f => String(f || '').trim()).filter(Boolean)
    : [];
  if (targetFiles.length > 3) {
    return {
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_HOTFIX_SCOPE_EXCEEDED**: \`fast_path: "db_error_log"\` allows at most 3 files (requested ${targetFiles.length}). Escalate to Stage 1 \`cplan\`.`
        }]
      }
    };
  }
  if (targetFiles.length > 0 && pgDb && typeof pgDb.findTargetFileConflictsInSqlite === 'function') {
    const dbConf = pgDb.findTargetFileConflictsInSqlite(entry.workspaceRoot, entry.laneId, targetFiles);
    if (dbConf && Array.isArray(dbConf.hardConflicts) && dbConf.hardConflicts.length > 0) {
      return { errorResult: formatTargetFileConflictError(dbConf.hardConflicts) };
    }
  }
  return { sigRes, targetFiles };
}

function handleDbHotfixFastPath(args, entry, state, tPath, validateFastPathModelGate) {
  const val = validateDbHotfixInputs(args, entry, tPath, validateFastPathModelGate);
  if (val.errorResult) return val.errorResult;
  const { sigRes, targetFiles } = val;
  invalidateTreeHashCache(entry.workspaceRoot);
  const { currHash: baselineHash } = computeLaneAwareTreeHash(entry.workspaceRoot, targetFiles);
  const errSummary = String(args.error_summary || `DB Error Fast-Path (${sigRes.matchedSignature})`).trim();
  const syntheticOps = targetFiles.map((f, idx) => `[OP_1.${idx + 1}:EDIT:${f}]`);
  const s1Baseline = snapshotStepTargetFiles(entry.workspaceRoot, syntheticOps);
  const nowIso = new Date().toISOString();
  const hotfixSteps = [`Step 1: Repair and upload DB hotfix (${errSummary})`];

  state.lane_id = entry.laneId;
  state.lane_status = 'ACTIVE';
  state.leased_files = targetFiles;
  state.stage = 'STAGE_2_EXECUTION';
  state.execution_mode = 'DB_HOTFIX_FAST_PATH';
  state.allowed_steps = 1;
  state.executed_steps = 0;
  state.active_feature = errSummary;
  state.working_tree_hash = baselineHash;
  state.completed_steps = [];
  state.next_step = 1;
  state.next_step_model = 'HELIUM_XHIGH';
  state.bypass_compaction_barrier = true;
  state.step_file_baselines = { 1: s1Baseline };
  state.cplan_file_baselines = { 1: s1Baseline };
  state.blast_radius = targetFiles.length > 0
    ? { risk_level: 'MEDIUM', rollback_strategy: 'svn revert -R .', affected_files: targetFiles }
    : null;
  state.plan = {
    plan_path: '__db_hotfix_fast_path__',
    steps: hotfixSteps,
    model_phases: buildModelPhases(hotfixSteps),
    plan_nonce: 'db_hotfix',
    working_tree_hash: baselineHash,
    executor_profile: 'helium',
    verify_cmd: null,
    compiled_patches: [],
    anir_ops_by_step: { 1: syntheticOps },
    created_at: nowIso
  };
  state.approval = {
    confirmation: 'fast_path:db_error_log',
    mode: 'DB_HOTFIX_FAST_PATH',
    matched_signature: sigRes.matchedSignature,
    source_transcript: sigRes.sourceFile,
    approved_at: nowIso
  };
  state.stage2_unlocked_at = nowIso;
  const dbFastConvId = resolveIncomingConversationId(args, '', tPath);
  if (dbFastConvId) {
    state.owner_conversation_id = dbFastConvId;
    if (!state.origin_conversation_id) state.origin_conversation_id = dbFastConvId;
    if (pgDb && typeof pgDb.bindConversationToLaneInSqlite === 'function') {
      try { pgDb.bindConversationToLaneInSqlite(dbFastConvId, entry.workspaceRoot, entry.laneId); } catch (err) { void err; }
    }
  }
  saveWorkspaceState(entry);
  safeRecordAuditEvent(entry.workspaceRoot, {
    eventType: 'APPROVE',
    actor: 'planning_approve_execution',
    payload: { mode: 'DB_HOTFIX_FAST_PATH', files: targetFiles, signature: sigRes.matchedSignature }
  }, entry.laneId);

  const uploadScope = targetFiles.some(f => /\.cs(?:proj)?$/i.test(f))
    ? 'RELEASE_BINARIES_AND_SQL'
    : 'SQL_ONLY_NO_APP_OFFLINE';
  return {
    content: [{
      type: 'text',
      text: `[OK] **DB_HOTFIX_FAST_PATH UNLOCKED** (Zero-cplan incident repair)\n- Signature Verified: \`${sigRes.matchedSignature}\` (${sigRes.sourceFile})\n- Tree Baseline: \`${baselineHash}\` | Tracked Targets: ${targetFiles.length > 0 ? targetFiles.join(', ') : 'Dynamic'}\n[DB_HOTFIX_UPLOAD_CONTRACT: MODE=${uploadScope} | PRESERVE_REMOTE=Web.config,*.lic,db_update_completed.txt | NO_AUTO_DBUPDATE | NO_AUTO_SVN_COMMIT | ESCALATE_CPLAN_ON_DESTRUCTIVE_OR_GT_3_FILES]`
    }]
  };
}

function validateQuickFixInputs(args, entry, tPath, validateFastPathModelGate) {
  const actionSummary = String(args.action_summary || args.error_summary || '').trim();
  const qfIntent = verifyQuickFixOperatorIntent(tPath, actionSummary);
  if (!qfIntent.ok) {
    return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **${qfIntent.code}**: ${qfIntent.reason}` }] } };
  }
  const targetFiles = Array.isArray(args.target_files)
    ? args.target_files.map(f => String(f || '').trim()).filter(Boolean)
    : [];
  const sourceTargetFiles = targetFiles.filter(f => !QUICK_FIX_MINIFIED_FILE_REGEX.test(f));
  if (qfIntent.matchedIntent === 'quoted_go_quick_fix') {
    let autonomyTier = 2;
    if (entry && entry.workspaceRoot && pgDb && typeof pgDb.getWorkspaceDefaultsInSqlite === 'function') {
      try {
        const wdRes = pgDb.getWorkspaceDefaultsInSqlite(entry.workspaceRoot);
        const rawTier = wdRes && wdRes.found && wdRes.defaults && wdRes.defaults.extras
          ? wdRes.defaults.extras.autonomy_tier
          : undefined;
        const numTier = (typeof rawTier === 'number' || (typeof rawTier === 'string' && rawTier.trim() !== '')) ? Number(rawTier) : NaN;
        if (Number.isInteger(numTier) && numTier >= 0 && numTier <= 3) {
          autonomyTier = numTier;
        }
      } catch (err) {
        void err;
      }
    }
    if (autonomyTier < 2) {
      return {
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_AUTONOMY_TIER**: \`quoted_go_quick_fix\` requires workspace \`autonomy_tier >= 2\` (current=${autonomyTier}). Escalate to Stage 1 \`cplan\` or explicit \`--fix\`.`
          }]
        }
      };
    }
  }
  const maxSourceFiles = qfIntent.matchedIntent === 'quoted_go_quick_fix'
    ? Math.min(QUICK_FIX_MAX_SOURCE_FILES, 3)
    : QUICK_FIX_MAX_SOURCE_FILES;
  if (sourceTargetFiles.length > maxSourceFiles) {
    return {
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_QUICK_FIX_SCOPE**: \`fast_path: "quick_fix"\` allows at most ${maxSourceFiles} source files (.min.* companions excluded; requested ${sourceTargetFiles.length}). Escalate to Stage 1 \`cplan\`.`
        }]
      }
    };
  }
  const qfModelCheck = validateFastPathModelGate(args, tPath, 'QUICK_FIX_FAST_PATH');
  if (!qfModelCheck.ok) return { errorResult: qfModelCheck.errorResult };
  const qfDestructCheck = auditQuickFixDestructiveGuardrails(entry.workspaceRoot, null, targetFiles, actionSummary, qfIntent);
  if (!qfDestructCheck.ok) {
    return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **${qfDestructCheck.code}**: ${qfDestructCheck.reason}` }] } };
  }
  if (targetFiles.length > 0 && pgDb && typeof pgDb.findTargetFileConflictsInSqlite === 'function') {
    const qfConf = pgDb.findTargetFileConflictsInSqlite(entry.workspaceRoot, entry.laneId, targetFiles);
    if (qfConf && Array.isArray(qfConf.hardConflicts) && qfConf.hardConflicts.length > 0) {
      return { errorResult: formatTargetFileConflictError(qfConf.hardConflicts) };
    }
  }
  return { actionSummary, qfIntent, targetFiles, qfTelemetry: qfModelCheck.telemetry };
}

function applyQuickFixStateMutation(entry, state, ctx) {
  const { qfTitle, targetFiles, baselineHash, syntheticOps, s1Baseline, s1ScopeBaseline, nowIso, qfSteps, isNeonQf, qfIntent } = ctx;
  state.lane_id = entry.laneId;
  state.lane_status = 'ACTIVE';
  state.leased_files = targetFiles;
  state.stage = 'STAGE_2_EXECUTION';
  state.execution_mode = 'QUICK_FIX_FAST_PATH';
  state.allowed_steps = 1;
  state.executed_steps = 0;
  state.active_feature = qfTitle;
  state.working_tree_hash = baselineHash;
  state.completed_steps = [];
  state.next_step = 1;
  state.next_step_model = isNeonQf ? 'NEON_HIGH' : 'HELIUM_HIGH';
  state.bypass_compaction_barrier = true;
  state.step_file_baselines = { 1: s1Baseline };
  state.cplan_file_baselines = { 1: s1Baseline };
  state.step_scope_baselines = { 1: s1ScopeBaseline };
  state.cplan_root_entries = snapshotRootEntries(entry.workspaceRoot);
  state.blast_radius = targetFiles.length > 0
    ? { risk_level: 'LOW', rollback_strategy: 'svn revert -R .', affected_files: targetFiles }
    : null;
  state.plan = {
    plan_path: '__quick_fix_fast_path__',
    steps: qfSteps,
    model_phases: buildModelPhases(qfSteps, isNeonQf ? 'neon_high' : 'helium'),
    plan_nonce: 'quick_fix',
    working_tree_hash: baselineHash,
    executor_profile: isNeonQf ? 'neon_high' : 'helium',
    verify_cmd: null,
    compiled_patches: [],
    anir_ops_by_step: { 1: syntheticOps },
    created_at: nowIso
  };
  state.approval = {
    confirmation: 'fast_path:quick_fix',
    mode: 'QUICK_FIX_FAST_PATH',
    matched_intent: qfIntent.matchedIntent,
    allow_commit: qfIntent.allowCommit,
    allow_gist_apply: qfIntent.allowGistApply,
    source_transcript: qfIntent.sourceFile,
    approved_at: nowIso
  };
  state.stage2_unlocked_at = nowIso;
}

function handleQuickFixFastPath(args, entry, state, tPath, validateFastPathModelGate) {
  const val = validateQuickFixInputs(args, entry, tPath, validateFastPathModelGate);
  if (val.errorResult) return val.errorResult;
  const { actionSummary, qfIntent, targetFiles, qfTelemetry } = val;
  invalidateTreeHashCache(entry.workspaceRoot);
  const { currHash: baselineHash } = computeLaneAwareTreeHash(entry.workspaceRoot, targetFiles);
  const qfTitle = actionSummary || `Quick-Fix (${qfIntent.operatorText.slice(0, 60)})`;
  const syntheticOps = targetFiles.map((f, idx) => `[OP_1.${idx + 1}:EDIT:${f}]`);
  const s1Baseline = snapshotStepTargetFiles(entry.workspaceRoot, syntheticOps);
  const s1ScopeBaseline = snapshotWorkspaceCodeStatus(entry.workspaceRoot);
  backupStepTargetFiles(entry.workspaceRoot, 1, syntheticOps, [], { laneId: entry.laneId });
  applyQuickFixStateMutation(entry, state, {
    qfTitle, targetFiles, baselineHash, syntheticOps, s1Baseline, s1ScopeBaseline,
    nowIso: new Date().toISOString(), qfSteps: [`Step 1: ${qfTitle}`],
    isNeonQf: Boolean(qfTelemetry && qfTelemetry.isNeon), qfIntent
  });
  const qfConvId = resolveIncomingConversationId(args, '', tPath);
  if (qfConvId) {
    state.owner_conversation_id = qfConvId;
    if (!state.origin_conversation_id) state.origin_conversation_id = qfConvId;
    if (pgDb && typeof pgDb.bindConversationToLaneInSqlite === 'function') {
      try { pgDb.bindConversationToLaneInSqlite(qfConvId, entry.workspaceRoot, entry.laneId); } catch (err) { void err; }
    }
  }
  saveWorkspaceState(entry);
  safeRecordAuditEvent(entry.workspaceRoot, {
    eventType: 'APPROVE',
    actor: 'planning_approve_execution',
    payload: { mode: 'QUICK_FIX_FAST_PATH', files: targetFiles, intent: qfIntent.matchedIntent }
  }, entry.laneId);
  const qfXplanGate = (targetFiles.length === 0 || (targetFiles.length < 4 && targetFiles.every(isTestOrDocOnlyPath))) ? 'SKIP_SAFE' : 'RUN_XPLAN';
  return {
    content: [{
      type: 'text',
      text: `[QUICK_FIX_FAST_PATH | UNLOCKED | INTENT=${qfIntent.matchedIntent} | FILES=${targetFiles.length > 0 ? targetFiles.join(',') : 'OPERATIONAL_0_FILES'} | TREE=${baselineHash} | AUTO_LOCK_1_STEP | XPLAN_GATE=${qfXplanGate}]`
    }]
  };
}

function tryHandleApproveFastPath(args, entry, state, tPath, deps = {}) {
  const fastPath = String(args.fast_path || '').trim().toLowerCase();
  const validateFastPathModelGate = deps.validateFastPathModelGate;
  if (fastPath === 'db_error_log') {
    return { handled: true, result: handleDbHotfixFastPath(args, entry, state, tPath, validateFastPathModelGate) };
  }
  if (fastPath === 'quick_fix') {
    return { handled: true, result: handleQuickFixFastPath(args, entry, state, tPath, validateFastPathModelGate) };
  }
  return { handled: false };
}

module.exports = {
  tryHandleApproveFastPath
};
