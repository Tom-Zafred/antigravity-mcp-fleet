'use strict';

/**
 * planning-guard v7.0.1 - L0 Server CQRS Tool Definitions (pg_server_tools.js)
 * Architecture: Flat Acyclic DAG (L0: zero local imports)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Pure 7-bit ASCII, LF line endings, no BOM.
 */

const WAVE_ITEM_SCHEMA = { type: 'object' };

const TOOLS = [
  {
    name: 'planning_get_status',
    _meta: { 'antigravity/alwaysLoad': true },
    description: '[PG:STATUS] Gate state & defects.',
    inputSchema: {
      type: 'object',
      properties: {
        verbose: { type: 'boolean' },
        mark_ccplan_passed: { type: 'boolean' },
        mark_xplan_verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
        diff_hunk_digest: { type: 'string' },
        expected_diff_hunk_digest: { type: 'string' },
        force: { type: 'boolean' },
        verify_blueprint: { type: 'boolean' },
        verify_audit_chain: { type: 'boolean' },
        probe_baseline: { type: 'boolean' },
        list_defects: { type: 'boolean' },
        log_defect: { type: 'string' },
        resolve_defect: { type: 'string' },
        resolve_defects: { type: 'array', items: { type: 'string' } },
        defects_observed: { type: 'array', items: { type: 'string' } },
        resume: { type: 'boolean' },
        health_only: { type: 'boolean' },
        compact: { type: 'boolean' },
        format: { type: 'string', enum: ['anir', 'compact', 'markdown', 'json'] },
        desk_mode: { type: 'string', enum: ['standard', 'advisory'] },
        conversation_id: { type: 'string' },
        lane: { type: 'string' },
        workspace_path: { type: 'string' }
      },
      required: []
    }
  },
  {
    name: 'planning_cplan',
    _meta: { 'antigravity/alwaysLoad': true },
    description: '[PG:CPLAN] Lock plan/steps (lock|propose_tradeoffs|request_approval|reset).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['lock', 'propose_tradeoffs', 'request_approval', 'reset'] },
        feature: { type: 'string' },
        plan_path: { type: 'string' },
        steps: { type: 'array', items: { type: 'object' } },
        approaches: { type: 'array', items: { type: 'object' } },
        recommendation: { type: 'string' },
        reason: { type: 'string' },
        auto_ccplan: { type: 'boolean' },
        executor_profile: { type: 'string', enum: ['helium_high', 'helium_xhigh', 'neon_high', 'helium'] },
        xplan_remediation: { type: 'boolean' },
        wave_num: { type: 'integer' },
        wave_queue: { type: 'array', items: WAVE_ITEM_SCHEMA },
        program_slug: { type: 'string' },
        preserve_progress: { type: 'boolean' },
        force_takeover: { type: 'boolean' },
        lane: { type: 'string' },
        workspace_path: { type: 'string' }
      },
      required: []
    }
  },
  {
    name: 'planning_approve_execution',
    _meta: { 'antigravity/alwaysLoad': true },
    description: '[PG:UNLOCK] Unlock Stage 2 or fast_path.',
    inputSchema: {
      type: 'object',
      properties: {
        developer_confirmation: { type: 'string', description: 'go|go <N>|go all|sprint' },
        fast_path: { type: 'string', enum: ['db_error_log', 'quick_fix'] },
        target_files: { type: 'array', items: { type: 'string' } },
        error_summary: { type: 'string' },
        action_summary: { type: 'string' },
        lane: { type: 'string' },
        workspace_path: { type: 'string' }
      },
      required: []
    }
  },
  {
    name: 'planning_step_complete',
    _meta: { 'antigravity/alwaysLoad': true },
    description: '[PG:STEP] Complete step(s) + auto_verify.',
    inputSchema: {
      type: 'object',
      properties: {
        step_number: { type: 'integer' },
        steps_completed: { type: 'array', items: { type: 'integer' } },
        step_summary: { type: 'string' },
        auto_verify: { type: 'boolean' },
        verify_cmd: { type: 'string' },
        verify_tree_change: { type: 'boolean' },
        skip_delta_check: { type: 'boolean' },
        verify_timeout_ms: { type: 'integer' },
        defects_observed: { type: 'array', items: { type: 'string' } },
        lane: { type: 'string' },
        workspace_path: { type: 'string' }
      },
      required: []
    }
  },
  {
    name: 'planning_step_control',
    description: '[PG:STEP_CTL] Unified step/gate control: amend, fail, rollback, safe_write, or reset.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['amend', 'fail', 'rollback', 'safe_write', 'reset'], description: 'Control action' },
        step_number: { type: 'integer', description: 'Target step number (1-indexed)' },
        step: { type: 'integer', description: 'Alias for step_number' },
        reason: { type: 'string', description: 'Audit reason (amend/reset)' },
        failure_reason: { type: 'string', description: 'Failure reason (fail)' },
        diagnostic_log: { type: 'string', description: 'Diagnostic excerpt (fail)' },
        rollback_action_taken: { type: 'string', description: 'Revert action taken (fail)' },
        add_target_files: { type: 'array', items: { type: 'string' } },
        remove_target_files: { type: 'array', items: { type: 'string' } },
        replace_target_files: { type: 'array', items: { type: 'string' } },
        replace_sweeps: { type: 'array', items: { type: 'string' } },
        replace_hygiene: { type: 'array', items: { type: 'string' } },
        replace_asserts: { type: 'array', items: { type: 'string' } },
        replace_verify_cmd: { type: 'string' },
        defects_observed: { type: 'array', items: { type: 'string' } },
        target_file: { type: 'string', description: 'Absolute path (safe_write)' },
        content: { type: 'string', description: 'File contents (safe_write)' },
        lane: { type: 'string' },
        transcript_path: { type: 'string' },
        workspace_path: { type: 'string' }
      },
      required: ['action']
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
        include_slices: { type: 'boolean', description: 'Opt-in: append bounded live [TARGET_SLICE] disk context for this step ops (default: false)' },
        lane: { type: 'string', description: 'Optional multi-chat lane ID' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: []
    }
  },
  {
    name: 'planning_archive',
    description: '[PG:ARCHIVE] Manage plan archives, permanent collections, precision browser verification plans & storage metrics.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'get', 'pin', 'delete', 'browser_plan', 'export', 'metrics', 'prune_legacy', 'release_lane', 'help'],
          description: 'Archive operation to execute'
        },
        archive_id: { type: 'string', description: 'Target archive ID (e.g. ARC-...)' },
        collection: { type: 'string', description: 'Named collection (e.g. LibDiary)' },
        confirm: { type: 'boolean', description: 'Explicit confirmation for destructive delete (default: false dry-run preview)' },
        out_path: { type: 'string', description: 'Target Markdown export path inside workspace or brain directory' },
        limit: { type: 'integer', description: 'Maximum rows to return (default: 50)' },
        lane: { type: 'string', description: 'Optional multi-chat lane ID (for release_lane)' },
        workspace_path: { type: 'string', description: 'Workspace root path' }
      },
      required: ['action']
    }
  },
  {
    name: 'planning_session',
    description: '[PG:SESSION] Session handoffs, resume, lineage & reanchor (action: export|resume|lineage|reanchor).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['export', 'resume', 'lineage', 'reanchor'], description: 'Session action' },
        conversation_id: { type: 'string' },
        resuming_conversation_id: { type: 'string' },
        module_name: { type: 'string' },
        completed_milestones: { type: 'array', items: { type: 'string' } },
        pending_tasks: { type: 'array', items: { type: 'string' } },
        active_constraints: { type: 'array', items: { type: 'string' } },
        format: { type: 'string', enum: ['anir', 'json', 'compact', 'markdown'] },
        channel_name: { type: 'string' },
        ledger_path: { type: 'string' },
        index_path: { type: 'string' },
        checkpoint_step: { type: 'integer' },
        force: { type: 'boolean' },
        lane: { type: 'string' },
        workspace_path: { type: 'string' }
      },
      required: ['action']
    }
  },
  {
    name: 'planning_cockpit',
    _meta: { ui: { resourceUri: 'ui://planning-guard/cockpit.html' } },
    description: '[PG:COCKPIT] Zero-token SEP-1865 live session & planning cockpit UI (action: open|refresh).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'refresh'] },
        conversation_id: { type: 'string' },
        lane: { type: 'string' },
        workspace_path: { type: 'string' }
      },
      required: []
    }
  }
];

const SESSION_HEALTH_TOOL = {
  name: 'planning_get_status',
  _meta: { 'antigravity/alwaysLoad': true },
  description: '[SG2] Session health, radar & 1-call resume.',
  inputSchema: {
    type: 'object',
    properties: {
      resume: { type: 'boolean' },
      health_only: { type: 'boolean' },
      compact: { type: 'boolean' },
      format: { type: 'string', enum: ['anir', 'compact', 'markdown', 'json'] },
      desk_mode: { type: 'string', enum: ['standard', 'advisory'] },
      channel_name: { type: 'string' },
      conversation_id: { type: 'string' },
      resuming_conversation_id: { type: 'string' },
      lane: { type: 'string' },
      workspace_path: { type: 'string' }
    },
    required: []
  }
};

const SESSION_PROFILE_TOOLS = [
  SESSION_HEALTH_TOOL,
  TOOLS[7],
  TOOLS[8]
];

function resolvePlanningProfile(argv = [], env = process.env) {
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const token = String(args[i] || '').trim().toLowerCase();
    if (token === '--profile=session') return 'session';
    if (token === '--profile' && String(args[i + 1] || '').trim().toLowerCase() === 'session') return 'session';
  }
  const envVal = env && env.AGY_PLANNING_PROFILE ? String(env.AGY_PLANNING_PROFILE).trim().toLowerCase() : '';
  return envVal === 'session' ? 'session' : 'full';
}

function getToolsForProfile(profile) {
  return String(profile || '').trim().toLowerCase() === 'session' ? SESSION_PROFILE_TOOLS : TOOLS;
}

module.exports = {
  WAVE_ITEM_SCHEMA,
  TOOLS,
  SESSION_HEALTH_TOOL,
  SESSION_PROFILE_TOOLS,
  resolvePlanningProfile,
  getToolsForProfile
};
