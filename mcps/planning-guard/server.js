#!/usr/bin/env node
/**
 * planning-guard: Reference Implementation of RFC-AGY-2026-TWO-STAGE-PLANNING
 * An MCP server enforcing two-stage planning, physical execution gates, and high-performance RAM caching.
 * Zero-dependency pure Node.js stdio JSON-RPC 2.0 server (Flat 8-File Modular Facade).
 *
 * @license MIT
 * @author Tom Zafred
 * @sponsor Biomed Systems Limited (UK)
 * @copyright 2026 Tom Zafred & Biomed Systems Limited
 * SPDX-License-Identifier: MIT
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const pgState = require('./pg_state');
const pgTelemetry = require('./pg_telemetry');
const pgDefects = require('./pg_defects');
const pgVerifier = require('./pg_verifier');
const pgDb = require('./pg_db');
const pgCompiler = require('./pg_compiler');
const pgHandlers = require('./pg_handlers');

const SERVER_VERSION = '5.1.0';
const RUNTIME_MODULE_FILES = Object.freeze([
  'pg_state.js',
  'pg_telemetry.js',
  'pg_defects.js',
  'pg_verifier.js',
  'pg_db.js',
  'pg_compiler.js',
  'pg_handlers.js',
  'server.js'
]);

const { handleToolCall } = pgHandlers;

// --- TOOL DEFINITIONS (tools/list) ---
const TOOLS = [
  {
    name: 'planning_get_status',
    _meta: { 'antigravity/alwaysLoad': true },
    description: '[PG:STATUS] Current planning gate state, workflow phase, step progress, deterministic blueprint verifier & defect ledger.',
    inputSchema: {
      type: 'object',
      properties: {
        verbose: { type: 'boolean', description: 'Include protocol prose (default: false)' },
        mark_ccplan_passed: { type: 'boolean', description: 'Record CCPLAN_PASSED for active plan nonce' },
        mark_xplan_verdict: { type: 'string', enum: ['PASS', 'FAIL'], description: 'Record post-sprint xplan verdict' },
        verify_blueprint: { type: 'boolean', description: 'Run deterministic blueprint verifier and auto-promote CCPLAN_PASSED if 0 blockers' },
        probe_baseline: { type: 'boolean', description: 'Execute read-only [PROBE_k] commands during verify_blueprint' },
        list_defects: { type: 'boolean', description: 'List open workspace defects from defect_ledger.jsonl' },
        log_defect: { type: 'string', description: 'Append a defect summary to defect_ledger.jsonl' },
        resolve_defect: { type: 'string', description: 'Resolve an open defect ID in defect_ledger.jsonl' },
        defects_observed: { type: 'array', items: { type: 'string' }, description: 'Defects observed during xplan FAIL' },
        register_waves: { description: 'Register or update wave queue (array or [WAVE_PROGRAM: ...] string)' },
        wave_num: { type: 'integer', description: 'Target wave number (1-indexed)' },
        transcript_path: { type: 'string', description: 'Explicit transcript.jsonl path' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: []
    }
  },
  {
    name: 'planning_propose_tradeoffs',
    description: 'Logs candidate approaches with Pros/Cons matrix in Stage 1.',
    inputSchema: {
      type: 'object',
      properties: {
        feature: { type: 'string', description: 'Feature title' },
        title: { type: 'string', description: 'Alias for feature' },
        topic: { type: 'string', description: 'Alias for feature' },
        candidate_approaches: {
          type: 'array',
          description: 'Candidate approaches',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Approach title' },
              pros: { type: 'array', items: { type: 'string' }, description: 'Benefits' },
              cons: { type: 'array', items: { type: 'string' }, description: 'Trade-offs' },
              is_recommended: { type: 'boolean', description: 'Recommended flag' },
              recommended: { type: 'boolean', description: 'Alias for is_recommended' }
            },
            required: ['name']
          }
        },
        approaches: { type: 'array', description: 'Alias for candidate_approaches' },
        tradeoffs: { type: 'array', description: 'Alias for candidate_approaches' },
        options: { type: 'array', description: 'Alias for candidate_approaches' },
        recommendation_rationale: { type: 'string', description: 'Architectural rationale' },
        rationale: { type: 'string', description: 'Alias for recommendation_rationale' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: []
    }
  },
  {
    name: 'planning_request_approval',
    description: 'Requests explicit human approval and sets AWAITING_APPROVAL.',
    inputSchema: {
      type: 'object',
      properties: {
        summary_of_consensus: { type: 'string', description: 'Agreed design summary' },
        action_plan: { type: 'array', items: { type: 'string' }, description: 'Ordered steps' },
        blast_radius: {
          type: 'object',
          description: 'Risk & blast radius',
          properties: {
            affected_files: { type: 'array', items: { type: 'string' }, description: 'Target files' },
            risk_level: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH'], description: 'Risk level' },
            rollback_strategy: { type: 'string', description: 'Revert procedure' }
          }
        },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: ['summary_of_consensus', 'action_plan']
    }
  },
  {
    name: 'planning_cplan',
    _meta: { 'antigravity/alwaysLoad': true },
    description: '[PG:CPLAN] Records Phase 2 blueprint (disk-first plan_path; omit redundant plan_content) and sets AWAITING_APPROVAL (never executes).',
    inputSchema: {
      type: 'object',
      properties: {
        feature: { type: 'string', description: 'Feature title' },
        plan_path: { type: 'string', description: 'Plan markdown path (optional when ir_ops is provided)' },
        steps: { type: 'array', items: { type: 'string' }, description: 'Planned steps' },
        preserve_progress: { type: 'boolean', description: 'Preserve completed_steps' },
        require_grounding: { type: 'boolean', description: 'Require [GROUNDING: VERIFIED]' },
        enforce_preflight_audit: { type: 'boolean', description: 'Force preflight audit' },
        skip_preflight_audit: { type: 'boolean', description: 'Bypass preflight audit' },
        plan_content: { type: 'string', description: 'ANIR-Plan v4.1/v4.2/v5.0 pure bytecode / Markdown content' },
        ir_ops: { type: 'array', items: { type: 'object' }, description: 'Structured ANIR-ISA v5.0 operations' },
        step_deps: { description: 'Step dependency DAG map or edge list (e.g. {"2":[1]})' },
        executor_profile: { type: 'string', enum: ['hydrogen', 'neon_high'], description: 'Executor profile' },
        auto_ccplan: { type: 'boolean', description: 'Auto-verify and promote 0-blocker v4.1/v4.2/v5.0 blueprints to CCPLAN_PASSED (default: true)' },
        xplan_remediation: { type: 'boolean', description: 'xplan NEON_HIGH carry-over' },
        wave_queue: { description: 'Wave queue specification (array or [WAVE_PROGRAM: ...] string)' },
        wave_num: { type: 'integer', description: 'Target wave number (1-indexed)' },
        collection: { type: 'string', description: 'Optional permanent archive collection name (e.g. LibDiary)' },
        bypass_model_gate: { type: 'boolean', description: 'Bypass planner model sentry' },
        force_takeover: { type: 'boolean', description: 'Override active concurrent sprint lock' },
        transcript_path: { type: 'string', description: 'Explicit transcript.jsonl path' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: ['feature']
    }
  },
  {
    name: 'planning_approve_execution',
    _meta: { 'antigravity/alwaysLoad': true },
    description: '[PG:UNLOCK] Unlocks Stage 2 on human command ("go", "go <N>", "go all"/"sprint") or fast_path ("db_error_log"|"quick_fix").',
    inputSchema: {
      type: 'object',
      properties: {
        developer_confirmation: { type: 'string', description: 'Human command (go, go <N>, go all, sprint)' },
        approved_by: { type: 'string', description: 'Alias for developer_confirmation' },
        fast_path: { type: 'string', enum: ['db_error_log', 'quick_fix'], description: 'Bounded fast-path (db_error_log | quick_fix)' },
        target_files: { type: 'array', items: { type: 'string' }, description: 'Hotfix (<=3) or quick-fix (<=5 source, .min.* excluded) target files' },
        error_summary: { type: 'string', description: 'DB error log summary' },
        action_summary: { type: 'string', description: 'Quick-fix action summary' },
        bypass_compaction_barrier: { type: 'boolean', description: 'Override compaction barrier' },
        bypass_model_gate: { type: 'boolean', description: 'Bypass step model sentry' },
        apply_compiled_patches: { type: 'boolean', description: 'Apply compiled ANIR patches' },
        transcript_path: { type: 'string', description: 'Explicit transcript.jsonl path' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: []
    }
  },
  {
    name: 'planning_step_complete',
    _meta: { 'antigravity/alwaysLoad': true },
    description: '[PG:STEP] Marks step(s) complete with tree-hash, batching, auto_verify HMAC receipt & Goal Auto-Lock.',
    inputSchema: {
      type: 'object',
      properties: {
        step_number: { type: 'integer', description: 'Step number (1-indexed)' },
        step: { type: 'integer', description: 'Alias for step_number' },
        steps_completed: { type: 'array', items: { type: 'integer' }, description: 'Batch completed step numbers' },
        step_summary: { type: 'string', description: 'Brief action summary' },
        summary: { type: 'string', description: 'Alias for step_summary' },
        description: { type: 'string', description: 'Alias for step_summary' },
        verification_proof: { type: 'string', description: 'Verification proof' },
        verify_tree_change: { type: 'boolean', description: 'Require tree delta' },
        require_verified_receipt: { type: 'boolean', description: 'Require VERIFIED_PASS receipt' },
        skip_delta_check: { type: 'boolean', description: 'Bypass target file delta check' },
        ignore_stale_receipt: { type: 'boolean', description: 'Ignore stale receipt check' },
        auto_verify: { type: 'boolean', description: 'Run verify_cmd & sign HMAC v2 receipt' },
        verify_cmd: { type: 'string', description: 'Command for auto_verify' },
        verify_timeout_ms: { type: 'integer', description: 'Auto-verify command timeout in ms (5000..120000, default: 60000)' },
        defects_observed: { type: 'array', items: { type: 'string' }, description: 'Defects observed during step execution' },
        transcript_path: { type: 'string', description: 'Explicit transcript.jsonl path' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: []
    }
  },
  {
    name: 'planning_step_fail',
    description: 'Records step failure with 2-strike escalation advice and relocks gate to STAGE_1_DISCUSSION.',
    inputSchema: {
      type: 'object',
      properties: {
        step_number: { type: 'integer', description: 'Failed step number' },
        step: { type: 'integer', description: 'Alias for step_number' },
        failure_reason: { type: 'string', description: 'Failure explanation' },
        diagnostic_log: { type: 'string', description: 'Diagnostic output excerpt' },
        rollback_action_taken: { type: 'string', description: 'Revert action taken' },
        recoverable: { type: 'boolean', description: 'Keep Stage 2 unlocked on Strike #1 for 1 bounded self-heal retry' },
        transcript_path: { type: 'string', description: 'Explicit transcript.jsonl path' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: ['failure_reason']
    }
  },
  {
    name: 'planning_step_rollback',
    description: 'Rolls back a completed step without wiping earlier progress.',
    inputSchema: {
      type: 'object',
      properties: {
        step_number: { type: 'integer', description: 'Step number to roll back' },
        step: { type: 'integer', description: 'Alias for step_number' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: []
    }
  },
  {
    name: 'planning_reset_discussion',
    description: 'Resets gate to STAGE_1_DISCUSSION.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Reset reason' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: []
    }
  },
  {
    name: 'planning_safe_write_file',
    description: 'Stage-2 guarded file writer (blocks writes in STAGE_1_DISCUSSION).',
    inputSchema: {
      type: 'object',
      properties: {
        target_file: { type: 'string', description: 'Absolute target file path' },
        content: { type: 'string', description: 'File contents' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: ['target_file', 'content']
    }
  },
  {
    name: 'planning_amend_step',
    description: 'Bounded mid-sprint step amendment (STAGE_2_EXECUTION, non-completed step, max 3 amendments & +3 files/sprint).',
    inputSchema: {
      type: 'object',
      properties: {
        step_number: { type: 'integer', description: 'Non-completed step number (1-indexed)' },
        step: { type: 'integer', description: 'Alias for step_number' },
        add_target_files: { type: 'array', items: { type: 'string' }, description: 'Extra workspace-relative target files (max +3/sprint)' },
        replace_sweeps: { type: 'array', items: { type: 'string' }, description: 'Replacement SWEEP directive bodies for this step' },
        replace_hygiene: { type: 'array', items: { type: 'string' }, description: 'Replacement HYGIENE directive bodies for this step' },
        replace_asserts: { type: 'array', items: { type: 'string' }, description: 'Replacement ASSERT directive bodies for this step' },
        replace_verify_cmd: { type: 'string', description: 'Replacement VERIFY command for this step' },
        defects_observed: { type: 'array', items: { type: 'string' }, description: 'Defects observed prompting this amendment' },
        reason: { type: 'string', description: 'Audit reason for the bounded amendment' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: ['step_number', 'reason']
    }
  },
  {
    name: 'planning_get_step',
    description: '[PG:STEP_MICRO] Returns compact ~400B ANIR step micro-payload (ops, companions, verify cmd, open defects) from SQLite plans.db.',
    inputSchema: {
      type: 'object',
      properties: {
        step_number: { type: 'integer', description: 'Step number (1-indexed)' },
        step: { type: 'integer', description: 'Alias for step_number' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: []
    }
  },
  {
    name: 'planning_archive',
    description: '[PG:ARCHIVE] Manage plan archives, permanent collections, module invariants, UI baselines, precision browser verification plans & storage metrics.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'get', 'pin', 'delete', 'browser_plan', 'baseline', 'invariant', 'export', 'metrics', 'help'],
          description: 'Archive operation to execute'
        },
        archive_id: { type: 'string', description: 'Target archive ID (e.g. ARC-...)' },
        collection: { type: 'string', description: 'Named collection (e.g. LibDiary)' },
        confirm: { type: 'boolean', description: 'Explicit confirmation for destructive delete (default: false dry-run preview)' },
        out_path: { type: 'string', description: 'Target Markdown export path inside workspace or brain directory' },
        route_or_modal: { type: 'string', description: 'UI baseline route or modal identifier' },
        viewport: { type: 'string', description: 'Viewport geometry tag (e.g. 1920x1080 or 1366x768)' },
        geometry: { description: 'DOM geometry metrics object or JSON string for baseline save/diff' },
        target_pattern: { type: 'string', description: 'File or module glob/substring pattern for module_invariants' },
        rule_text: { type: 'string', description: 'Invariant rule text enforced on matching future blueprints' },
        severity: { type: 'string', enum: ['P0', 'P1', 'P2'], description: 'Invariant severity (default: P1)' },
        invariant_id: { type: 'string', description: 'Target invariant ID for update or delete' },
        sub_action: { type: 'string', enum: ['save', 'list', 'delete', 'diff'], description: 'Sub-action for baseline (save|list|diff) or invariant (save|list|delete)' },
        limit: { type: 'integer', description: 'Maximum rows to return (default: 50)' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: ['action']
    }
  }
];

// --- MODULE EXPORTS (103 v3.11.0 Symbols + 9 v4.0.0/v5.0.0 SQLite/Companion/Step Symbols = 112) ---
module.exports = {
  TOOLS,
  handleToolCall,
  SERVER_VERSION,
  RUNTIME_MODULE_FILES,
  ANIR_PLAN_VERSION: pgState.ANIR_PLAN_VERSION,
  BLOAT_THRESHOLD_BYTES: pgState.BLOAT_THRESHOLD_BYTES,
  HEAVY_HYDROGEN_UPSHIFT_BYTES: pgState.HEAVY_HYDROGEN_UPSHIFT_BYTES,
  normaliseConfirmationCommand: pgState.normaliseConfirmationCommand,
  normaliseStepNumber: pgState.normaliseStepNumber,
  normaliseStepsArray: pgState.normaliseStepsArray,
  normalisePlanBritishEnglish: pgCompiler.normalisePlanBritishEnglish,
  compilePlanToAnir: pgCompiler.compilePlanToAnir,
  auditBlueprintPreflight: pgCompiler.auditBlueprintPreflight,
  auditTestDiffIntegrity: pgState.auditTestDiffIntegrity,
  snapshotRootEntries: pgState.snapshotRootEntries,
  checkNewRootPollution: pgState.checkNewRootPollution,
  simulateFplanDryRun: pgCompiler.simulateFplanDryRun,
  detectProfileFromPlanContent: pgCompiler.detectProfileFromPlanContent,
  extractStepsFromAnirContent: pgCompiler.extractStepsFromAnirContent,
  detectActiveModelFromTranscript: pgTelemetry.detectActiveModelFromTranscript,
  detectModelTelemetryFromTranscript: pgTelemetry.detectModelTelemetryFromTranscript,
  detectStage1PlannerResearchClone: pgTelemetry.detectStage1PlannerResearchClone,
  detectStage1CarbonResearchClone: pgTelemetry.detectStage1PlannerResearchClone,
  scanTranscriptBloatTelemetry: pgTelemetry.scanTranscriptBloatTelemetry,
  classifyStepModelTier: pgTelemetry.classifyStepModelTier,
  buildModelPhases: pgTelemetry.buildModelPhases,
  evaluatePlannerModelCompatibility: pgTelemetry.evaluatePlannerModelCompatibility,
  evaluateStepModelCompatibility: pgTelemetry.evaluateStepModelCompatibility,
  verifyTranscriptDbErrorSignature: pgTelemetry.verifyTranscriptDbErrorSignature,
  verifyExplicitNeonProfileIntent: pgTelemetry.verifyExplicitNeonProfileIntent,
  verifyQuickFixOperatorIntent: pgTelemetry.verifyQuickFixOperatorIntent,
  auditQuickFixDestructiveGuardrails: pgTelemetry.auditQuickFixDestructiveGuardrails,
  formatOperatorOptionsFooter: pgTelemetry.formatOperatorOptionsFooter,
  normalizeVerifyCmd: pgCompiler.normalizeVerifyCmd,
  EXPLICIT_NEON_PROFILE_REGEX: pgState.EXPLICIT_NEON_PROFILE_REGEX,
  auditDbHotfixDiffGuardrails: pgTelemetry.auditDbHotfixDiffGuardrails,
  formatFlightDeckHud: pgTelemetry.formatFlightDeckHud,
  isSyntheticTestWorkspace: pgState.isSyntheticTestWorkspace,
  resolveLiveOrExplicitTranscript: pgTelemetry.resolveLiveOrExplicitTranscript,
  extractConversationIdFromBrainPath: pgTelemetry.extractConversationIdFromBrainPath,
  resolveIncomingConversationId: pgTelemetry.resolveIncomingConversationId,
  isConversationLineageHandoff: pgTelemetry.isConversationLineageHandoff,
  AWAITING_APPROVAL_GUARD_TTL_MS: pgState.AWAITING_APPROVAL_GUARD_TTL_MS,
  extractModifiedTestFilesFromStatus: pgState.extractModifiedTestFilesFromStatus,
  buildStage1TelemetryAlerts: pgTelemetry.buildStage1TelemetryAlerts,
  isSvnOnlyWorkspace: pgTelemetry.isSvnOnlyWorkspace,
  hasDisallowedSvnSwarmOrWorktreeCall: pgTelemetry.hasDisallowedSvnSwarmOrWorktreeCall,
  preLoadDiskTargets: pgCompiler.preLoadDiskTargets,
  applyCompiledPatches: pgCompiler.applyCompiledPatches,
  deduplicateStepOpsWithAutoApplied: pgCompiler.deduplicateStepOpsWithAutoApplied,
  getStepBackupDir: pgState.getStepBackupDir,
  backupStepTargetFiles: pgState.backupStepTargetFiles,
  restoreStepTargetFiles: pgState.restoreStepTargetFiles,
  clearWorkspaceBackups: pgState.clearWorkspaceBackups,
  resolveSymbolOrTextAnchor: pgCompiler.resolveSymbolOrTextAnchor,
  resolveSymbolAnchor: pgCompiler.resolveSymbolAnchor,
  formatStepDirectiveBlock: pgCompiler.formatStepDirectiveBlock,
  parseMachineAssertionsFromLine: pgCompiler.parseMachineAssertionsFromLine,
  evaluateStepMachineAsserts: pgCompiler.evaluateStepMachineAsserts,
  parseHygieneDirective: pgCompiler.parseHygieneDirective,
  splitAnirSegments: pgCompiler.splitAnirSegments,
  parseSweepDirective: pgCompiler.parseSweepDirective,
  parseNoCollisionDirective: pgCompiler.parseNoCollisionDirective,
  evaluateStepHygieneChecks: pgCompiler.evaluateStepHygieneChecks,
  evaluateStepSweepChecks: pgCompiler.evaluateStepSweepChecks,
  getSprintManifestPath: pgState.getSprintManifestPath,
  readSprintManifest: pgState.readSprintManifest,
  evaluateXplanGate: pgState.evaluateXplanGate,
  queryEncyclopediaKnownTraps: pgCompiler.queryEncyclopediaKnownTraps,
  snapshotWorkspaceCodeStatus: pgState.snapshotWorkspaceCodeStatus,
  checkStepScopeBoundaryFence: pgState.checkStepScopeBoundaryFence,
  detectUnversionedRootFiles: pgState.detectUnversionedRootFiles,
  runAnirV4CcplanLinter: pgCompiler.runAnirV4CcplanLinter,
  stripBlindspotSections: pgCompiler.stripBlindspotSections,
  getSanitisedTreeHash: pgState.getSanitisedTreeHash,
  invalidateTreeHashCache: pgState.invalidateTreeHashCache,
  fileSha256Cache: pgState.fileSha256Cache,
  verifyReceiptSignature: pgState.verifyReceiptSignature,
  snapshotStepTargetFiles: pgState.snapshotStepTargetFiles,
  verifyStepTargetDeltas: pgState.verifyStepTargetDeltas,
  RECEIPTS_FILE: pgState.RECEIPTS_FILE,
  recordDefects: pgDefects.recordDefects,
  listOpenDefects: pgDefects.listOpenDefects,
  resolveDefect: pgDefects.resolveDefect,
  checkMcpProcessStaleness: pgDefects.checkMcpProcessStaleness,
  validatePatchedBuffersSyntax: pgVerifier.validatePatchedBuffersSyntax,
  validateHygieneDirectiveStrict: pgVerifier.validateHygieneDirectiveStrict,
  validateSweepDirectiveStrict: pgVerifier.validateSweepDirectiveStrict,
  verifyBlueprintDeterministic: pgVerifier.verifyBlueprintDeterministic,
  RUNNERS_DIR: pgState.RUNNERS_DIR,
  WAVE_MANIFESTS_DIR: pgState.WAVE_MANIFESTS_DIR,
  QUICK_FIX_NATURAL_FIX_REGEX: pgState.QUICK_FIX_NATURAL_FIX_REGEX,
  CROSS_MODEL_HANDOFF_BYTES: pgTelemetry.CROSS_MODEL_HANDOFF_BYTES,
  resolveCompanionBundleSiblings: pgState.resolveCompanionBundleSiblings,
  detectNewShellDebrisRootFiles: pgState.detectNewShellDebrisRootFiles,
  getWorkspaceRunnerDir: pgState.getWorkspaceRunnerDir,
  listWorkspaceRunners: pgState.listWorkspaceRunners,
  getWaveManifestDir: pgState.getWaveManifestDir,
  archiveWaveManifest: pgState.archiveWaveManifest,
  listWaveManifests: pgState.listWaveManifests,
  syncWaveProgramState: pgState.syncWaveProgramState,
  formatWaveQueueAnir: pgState.formatWaveQueueAnir,
  normalizeVerifyCmdForShell: pgCompiler.normalizeVerifyCmdForShell,
  PLANS_DB_FILE: pgState.PLANS_DB_FILE,
  resolvePackageCompanionFiles: pgState.resolvePackageCompanionFiles,
  openPlansDb: pgDb.openPlansDb,
  syncPlanToSqlite: pgDb.syncPlanToSqlite,
  renderPlanViewMarkdown: pgDb.renderPlanViewMarkdown,
  getStepMicroPayload: pgDb.getStepMicroPayload,
  cleanupCompletedJob: pgDb.cleanupCompletedJob,
  countOpenDefectsInSqlite: pgDb.countOpenDefectsInSqlite,
  handleGetStep: pgHandlers.handleGetStep
};

// --- CLI ENGINE & JSON-RPC 2.0 PROTOCOL ENGINE ---
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

if (require.main === module) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.includes('--version') || cliArgs.includes('-v')) {
    console.log(`planning-guard v${SERVER_VERSION}`);
    process.exit(0);
  }
  if (cliArgs.includes('--help') || cliArgs.includes('-h')) {
    console.log(`planning-guard v${SERVER_VERSION} - Two-Stage Planning & Bounded Sprint Gate MCP Server`);
    console.log('Usage: node server.js [--version] [--status [workspace]] [--reset [workspace]] [--help]');
    console.log('Execution Modes: "go" (1 step) | "go <N>" (Bounded N-step sprint) | "go all" / "sprint" (Batch Goal Mode)');
    process.exit(0);
  }
  if (cliArgs.includes('--status')) {
    const wsIdx = cliArgs.indexOf('--status') + 1;
    const wsArg = (cliArgs[wsIdx] && !cliArgs[wsIdx].startsWith('-')) ? cliArgs[wsIdx] : process.cwd();
    const res = handleToolCall('planning_get_status', { workspace_path: wsArg, verbose: false });
    console.log(res.content[0].text);
    process.exit(0);
  }
  if (cliArgs.includes('--reset')) {
    const wsIdx = cliArgs.indexOf('--reset') + 1;
    const wsArg = (cliArgs[wsIdx] && !cliArgs[wsIdx].startsWith('-')) ? cliArgs[wsIdx] : process.cwd();
    const res = handleToolCall('planning_reset_discussion', { workspace_path: wsArg });
    console.log(res.content[0].text);
    process.exit(0);
  }

  global.__PLANNING_GUARD_STDIO_ACTIVE__ = true;
  try {
    if (pgDb && typeof pgDb.ensurePlansDbMigrated === 'function') {
      pgDb.ensurePlansDbMigrated();
    }
  } catch (_) {}

  function getMaxRuntimeMtimeMs() {
    let maxMtime = 0;
    for (const relFile of RUNTIME_MODULE_FILES) {
      try {
        const st = fs.statSync(path.join(__dirname, relFile));
        if (st && st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      } catch (_) {}
    }
    return maxMtime;
  }

  let activeModule = { TOOLS, handleToolCall, SERVER_VERSION };
  let lastLoadedMtimeMs = getMaxRuntimeMtimeMs();

  function getHotModule() {
    try {
      const currentMtime = getMaxRuntimeMtimeMs();
      if (currentMtime > lastLoadedMtimeMs) {
        for (const relFile of RUNTIME_MODULE_FILES) {
          try {
            const resolved = require.resolve(path.join(__dirname, relFile));
            delete require.cache[resolved];
          } catch (_) {}
        }
        const reloaded = require(__filename);
        if (reloaded && typeof reloaded.handleToolCall === 'function') {
          activeModule = reloaded;
          lastLoadedMtimeMs = currentMtime;
          try {
            const reloadedDb = require('./pg_db');
            if (reloadedDb && typeof reloadedDb.ensurePlansDbMigrated === 'function') {
              reloadedDb.ensurePlansDbMigrated();
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
    return activeModule;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false
  });

  rl.on('close', () => process.exit(0));

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let request;
    try {
      request = JSON.parse(trimmed);
    } catch (err) {
      console.error('[PlanningGuard] Invalid JSON received:', trimmed);
      return;
    }

    const { id, method, params } = request;

    if (id === undefined || id === null) {
      if (method === 'notifications/initialized') {
        console.error('[PlanningGuard] Client initialized successfully.');
      }
      return;
    }

    const mod = getHotModule();
    switch (method) {
      case 'initialize': {
        const clientName = String(params?.clientInfo?.name || '').trim();
        global.__PLANNING_GUARD_TEST_CLIENT__ = !clientName || /(?:test|mock|stress|benchmark|harness)/i.test(clientName);
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: {
              name: 'planning-guard',
              version: mod.SERVER_VERSION || SERVER_VERSION
            }
          }
        });
        break;
      }

      case 'tools/list':
        send({
          jsonrpc: '2.0',
          id,
          result: { tools: mod.TOOLS || TOOLS }
        });
        break;

      case 'tools/call': {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const toolResult = (mod.handleToolCall || handleToolCall)(toolName, toolArgs);
          send({
            jsonrpc: '2.0',
            id,
            result: toolResult
          });
        } catch (err) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: `Internal tool error: ${err.message}` }]
            }
          });
        }
        break;
      }

      case 'ping':
        send({ jsonrpc: '2.0', id, result: {} });
        break;

      default:
        send({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: `Method not found: ${method}`
          }
        });
        break;
    }
  });

  console.error(`[PlanningGuard] MCP Server v${SERVER_VERSION} running on stdio.`);
}
