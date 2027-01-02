#!/usr/bin/env node
/**
 * Governance Guard MCP Server
 * Protocol: Model Context Protocol (MCP) JSON-RPC 2.0 via stdio
 * 
 * Features:
 * - Zero external runtime dependencies (pure Node.js)
 * - Deterministic schema-enforced pre-commit governance
 * - Dual-pass redundancy & conflict validation
 * - Instant physical block sibling synchronisation
 * - 1-Click nuclear rollback engine
 * 
 * @license MIT
 * @author Tom Zafred
 * @sponsor Biomed Systems Limited (UK)
 * @copyright 2026 Tom Zafred & Biomed Systems Limited
 * SPDX-License-Identifier: MIT
 * Standard: British English (en-GB)
 */

const nodeModule = require('node:module');
if (typeof nodeModule.enableCompileCache === 'function') {
  try { nodeModule.enableCompileCache(); } catch (cacheErr) { void cacheErr; }
}

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const net = require('node:net');
const os = require('node:os');
const engine = require('./governance-engine.js');

const SERVER_INFO = {
  name: 'governance-guard',
  version: '1.8.0'
};

const GOV_RUNTIME_FILES = Object.freeze(Array.from(new Set([path.basename(__filename), 'governance-engine.js', 'policy_predicates.js'])));

function computeToolsHash(toolsList) {
  return crypto.createHash('sha256').update(JSON.stringify(Array.isArray(toolsList) ? toolsList : [])).digest('hex');
}

function getGovBootSnapshotsMap() {
  if (!(global.__GOVERNANCE_GUARD_BOOT_SNAPSHOTS__ instanceof Map)) {
    global.__GOVERNANCE_GUARD_BOOT_SNAPSHOTS__ = new Map();
  }
  return global.__GOVERNANCE_GUARD_BOOT_SNAPSHOTS__;
}

function captureGovBootSnapshot(baseDir = __dirname, moduleFiles = GOV_RUNTIME_FILES) {
  const dirKey = `${path.resolve(baseDir)}|${moduleFiles.join(',')}`;
  const map = getGovBootSnapshotsMap();
  if (!map.has(dirKey)) {
    const snap = new Map();
    for (const rel of moduleFiles) {
      const abs = path.join(baseDir, rel);
      try {
        const st = fs.statSync(abs);
        const sha256 = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
        snap.set(rel, { abs, mtimeMs: st.mtimeMs, size: st.size, sha256 });
      } catch (_) {
        snap.set(rel, { abs, mtimeMs: -1, size: -1, sha256: null });
      }
    }
    map.set(dirKey, snap);
  }
  return map.get(dirKey);
}

function resetGovBootSnapshot(baseDir = __dirname, moduleFiles = GOV_RUNTIME_FILES) {
  const dirKey = `${path.resolve(baseDir)}|${moduleFiles.join(',')}`;
  const map = getGovBootSnapshotsMap();
  const snap = new Map();
  for (const rel of moduleFiles) {
    const abs = path.join(baseDir, rel);
    try {
      const st = fs.statSync(abs);
      const sha256 = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      snap.set(rel, { abs, mtimeMs: st.mtimeMs, size: st.size, sha256 });
    } catch (_) {
      snap.set(rel, { abs, mtimeMs: -1, size: -1, sha256: null });
    }
  }
  map.set(dirKey, snap);
  return snap;
}

function checkMcpProcessStaleness(opts = {}) {
  const baseDir = opts.baseDir || __dirname;
  const moduleFiles = Array.isArray(opts.moduleFiles) && opts.moduleFiles.length > 0
    ? opts.moduleFiles
    : GOV_RUNTIME_FILES;
  const snap = captureGovBootSnapshot(baseDir, moduleFiles);
  const driftedFiles = [];
  for (const [rel, entry] of snap.entries()) {
    try {
      const st = fs.statSync(entry.abs);
      if (st.mtimeMs === entry.mtimeMs && st.size === entry.size) continue;
      const curHash = crypto.createHash('sha256').update(fs.readFileSync(entry.abs)).digest('hex');
      if (entry.sha256 && curHash !== entry.sha256) {
        driftedFiles.push(rel);
      } else {
        entry.mtimeMs = st.mtimeMs;
        entry.size = st.size;
      }
    } catch (_) {
      if (entry.sha256) driftedFiles.push(rel);
    }
  }
  return { stale: driftedFiles.length > 0, driftedFiles, checkedCount: moduleFiles.length };
}

try { captureGovBootSnapshot(__dirname, GOV_RUNTIME_FILES); } catch (bootErr) { void bootErr; }

let cleanServerPid = null;
let cleanupIpcServer = null;

if (require.main === module) {
  if (process.argv.includes('--version') || process.argv.includes('-v')) {
    console.log(SERVER_INFO.version);
    process.exit(0);
  }
  global.__GOVERNANCE_GUARD_STDIO_ACTIVE__ = true;

  // Lifecycle: Register daemon PID for instantaneous O(1) process termination
  try {
    const pidFile = path.join(engine.getGovernanceRoot(), 'server.pid');
    fs.writeFileSync(pidFile, String(process.pid), 'utf8');
    cleanServerPid = () => { try { fs.unlinkSync(pidFile); } catch (_) {} };
    process.on('exit', cleanServerPid);
    process.on('SIGINT', () => {
      if (typeof cleanupIpcServer === 'function') cleanupIpcServer();
      if (typeof cleanServerPid === 'function') cleanServerPid();
      process.exit(0);
    });
  } catch (_) {}
}

// 1. Tool Manifest Declarations (v1.8.0 Compact Schema)
const TOOLS = [
  {
    name: 'governance_inspect_workspace',
    description: 'Inspects workspace family registration, Turn-1 intent, link integrity, and active model compliance.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Workspace directory path.' },
        prompt_text: { type: 'string', description: 'Optional Turn-1 prompt for classification.' },
        compact_digest: { type: 'boolean', description: 'Include compact rule digest.' },
        max_tokens: { type: 'number', description: 'Digest token cap (default: 800).' },
        transcript_path: { type: 'string', description: 'Optional transcript.jsonl path for model sentry.' },
        verbose: { type: 'boolean', description: 'Return full metadata & pretty JSON.' }
      },
      required: ['workspace_path']
    }
  },
  {
    name: 'governance_propose_rule',
    description: 'Runs pre-commit dual-pass conflict & redundancy validation on a proposed rule.',
    inputSchema: {
      type: 'object',
      properties: {
        family_id: { type: 'string', description: 'Target family ID.' },
        rule_text: { type: 'string', description: 'Proposed rule text.' },
        phase: { type: 'string', enum: ['BEFORE', 'DURING', 'AFTER'], description: 'Lifecycle phase.' },
        auto_decompose: { type: 'boolean', description: 'Auto-split compound rules.' },
        scope: { type: 'string', enum: ['family', 'global'], description: 'Rule scope.' },
        predicate: { type: 'object', description: 'Optional RFC-004 Policy-as-Code predicate specification.' },
        predicate_only: { type: 'boolean', description: 'Validate predicate only without prose rule checks.' },
        allow_advisory_override: { type: 'boolean', description: 'Explicit override allowing unbacked advisory rules.' }
      },
      required: ['family_id', 'rule_text']
    }
  },
  {
    name: 'governance_commit_rule',
    description: 'Validates and commits a rule to a family master file and syncs linked workspaces.',
    inputSchema: {
      type: 'object',
      properties: {
        family_id: { type: 'string', description: 'Target family ID.' },
        rule_text: { type: 'string', description: 'Rule text to commit.' },
        phase: { type: 'string', enum: ['BEFORE', 'DURING', 'AFTER'], description: 'Lifecycle phase.' },
        ttl: { type: 'string', description: 'Optional TTL (e.g. 14d, 2026-12-01).' },
        tag: { type: 'string', description: 'Optional topic tag.' },
        auto_decompose: { type: 'boolean', description: 'Auto-split and commit sub-rules.' },
        scope: { type: 'string', enum: ['family', 'global'], description: 'Rule scope.' },
        workspace_path: { type: 'string', description: 'Optional workspace path for workspace-scoped predicates.' },
        predicate: { type: 'object', description: 'Optional RFC-004 Policy-as-Code predicate specification.' },
        predicate_only: { type: 'boolean', description: 'Persist predicate to policy_predicates.json only with zero GEMINI.md/AGENTS.md prose bloat.' },
        allow_advisory_override: { type: 'boolean', description: 'Explicit override allowing unbacked advisory rules.' },
        transcript_path: { type: 'string', description: 'Optional transcript.jsonl path for model sentry.' }
      },
      required: ['family_id', 'rule_text']
    }
  },
  {
    name: 'governance_explain',
    description: 'Decompiles family ANIR rules into British English prose.',
    inputSchema: {
      type: 'object',
      properties: {
        family_id: { type: 'string', description: 'Family ID.' }
      },
      required: ['family_id']
    }
  },
  {
    name: 'governance_create_family',
    description: 'Creates a new governance family with slug sanitisation.',
    inputSchema: {
      type: 'object',
      properties: {
        family_name: { type: 'string', description: 'Family display name.' },
        mode: { type: 'string', enum: ['machine', 'human'], description: 'Format mode.' },
        allow_legacy_prose_mode: { type: 'boolean', description: 'Explicit override allowing legacy human/prose mode.' },
        description: { type: 'string', description: 'Family domain description.' }
      },
      required: ['family_name']
    }
  },
  {
    name: 'governance_init_workspace',
    description: 'Initialises a new workspace directory under an existing family with hardlink or copy-hash sync.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'New workspace directory path.' },
        family_id: { type: 'string', description: 'Target family ID.' },
        target_file: { type: 'string', description: 'Target rules filename (default: AGENTS.md).' },
        sync_mode: { type: 'string', enum: ['auto', 'copy-hash'], description: 'Sync mode: auto (hardlink/symlink/atomic_copy fallback) or copy-hash (verified copy with SHA-256 drift check).' }
      },
      required: ['workspace_path', 'family_id']
    }
  },
  {
    name: 'governance_enrol_workspace',
    description: 'Enrols a workspace into a family with auto-backup and NTFS/POSIX hardlink or copy-hash sync.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Workspace path.' },
        family_id: { type: 'string', description: 'Target family ID.' },
        target_file: { type: 'string', description: 'Target rules filename (default: AGENTS.md).' },
        sync_mode: { type: 'string', enum: ['auto', 'copy-hash'], description: 'Sync mode: auto (hardlink/symlink/atomic_copy fallback) or copy-hash (verified copy with SHA-256 drift check).' }
      },
      required: ['workspace_path', 'family_id']
    }
  },
  {
    name: 'governance_rollback',
    description: 'Restores pre-migration workspace rules bit-for-bit from backup snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_or_snapshot: { type: 'string', description: 'Workspace name/slug or snapshot ID.' }
      }
    }
  },
  {
    name: 'governance_discover_workspaces',
    description: 'Discovers active workspaces across migration channels, transcripts, and local trees.',
    inputSchema: {
      type: 'object',
      properties: {
        search_roots: { type: 'array', items: { type: 'string' }, description: 'Parent directories to scan.' },
        auto_enrol: { type: 'boolean', description: 'Auto-enrol discovered workspaces.' },
        force_rescan: { type: 'boolean', description: 'Bypass cache and rescan disk.' }
      }
    }
  },
  {
    name: 'governance_onboard_hierarchy',
    description: 'Proposes and optionally provisions a semantic Family -> Workspace hierarchy.',
    inputSchema: {
      type: 'object',
      properties: {
        apply: { type: 'boolean', description: 'Create families, back up files, and enrol workspaces.' },
        search_roots: { type: 'array', items: { type: 'string' }, description: 'Parent directories to scan.' },
        auto_enrol: { type: 'boolean', description: 'Auto-enrol discovered workspaces.' },
        force_rescan: { type: 'boolean', description: 'Bypass cache and rescan disk.' }
      }
    }
  },
  {
    name: 'governance_revoke_rule',
    description: 'Revokes rules by index, query, tag, or TTL expiry and recompiles clean ANIR.',
    inputSchema: {
      type: 'object',
      properties: {
        family_id: { type: 'string', description: 'Target family ID.' },
        rule_index: { type: 'integer', description: '1-based rule index.' },
        rule_query: { type: 'string', description: 'Substring match for rule.' },
        tag: { type: 'string', description: 'Prune rules with tag.' },
        expired_only: { type: 'boolean', description: 'Prune expired TTL rules.' },
        predicate_id: { type: 'string', description: 'Optional RFC-004 policy predicate ID to remove.' },
        predicate_only: { type: 'boolean', description: 'Remove only the matching policy predicate without editing prose rule files.' }
      },
      required: ['family_id']
    }
  },
  {
    name: 'governance_edit_rule',
    description: 'Edits a family rule in-place with conflict validation and ANIR recompilation.',
    inputSchema: {
      type: 'object',
      properties: {
        family_id: { type: 'string', description: 'Target family ID.' },
        rule_index: { type: 'integer', description: '1-based rule index.' },
        rule_query: { type: 'string', description: 'Substring match for rule.' },
        new_rule_text: { type: 'string', description: 'Updated rule text or ANIR.' },
        phase: { type: 'string', enum: ['BEFORE', 'DURING', 'AFTER'], description: 'Optional phase override.' },
        predicate: { type: 'object', description: 'Optional RFC-004 Policy-as-Code predicate specification.' },
        predicate_only: { type: 'boolean', description: 'Upsert predicate only without editing prose rule files.' },
        allow_advisory_override: { type: 'boolean', description: 'Explicit override allowing unbacked advisory rules.' }
      },
      required: ['family_id', 'new_rule_text']
    }
  },
  {
    name: 'governance_switch_family',
    description: 'Reassigns an enrolled workspace to another family with pre-migration backup.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Workspace path.' },
        family_id: { type: 'string', description: 'Target family ID.' },
        target_file: { type: 'string', description: 'Target filename (default: AGENTS.md).' },
        sync_mode: { type: 'string', enum: ['auto', 'copy-hash'], description: 'Sync mode: auto (hardlink/symlink/atomic_copy fallback) or copy-hash (verified copy with SHA-256 drift check).' }
      },
      required: ['workspace_path', 'family_id']
    }
  },
  {
    name: 'governance_delete_family',
    description: 'Deletes an empty governance family (blocks if workspaces remain attached).',
    inputSchema: {
      type: 'object',
      properties: {
        family_id: { type: 'string', description: 'Family ID.' }
      },
      required: ['family_id']
    }
  },
  {
    name: 'governance_rename_family_display',
    description: 'Updates a family display title/description while keeping its slug ID invariant.',
    inputSchema: {
      type: 'object',
      properties: {
        family_id: { type: 'string', description: 'Target family ID.' },
        new_display_name: { type: 'string', description: 'New display title.' },
        new_description: { type: 'string', description: 'Optional new description.' }
      },
      required: ['family_id', 'new_display_name']
    }
  },
  {
    name: 'governance_set_unmanaged',
    description: 'Marks a workspace as an unmanaged sandbox exempt from Turn-1 intake gates.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Workspace path.' }
      },
      required: ['workspace_path']
    }
  },
  {
    name: 'governance_heal_link',
    description: 'Detects severed hardlinks (nlink === 1) and restores hardlink synchronisation.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Workspace path.' },
        target_file: { type: 'string', description: 'Target filename (default: AGENTS.md).' }
      },
      required: ['workspace_path']
    }
  },
  {
    name: 'governance_simulate_rule',
    description: 'Simulates committing a rule and returns a unified diff without mutating disk.',
    inputSchema: {
      type: 'object',
      properties: {
        family_id: { type: 'string', description: 'Target family ID.' },
        rule_text: { type: 'string', description: 'Proposed rule text.' },
        phase: { type: 'string', enum: ['BEFORE', 'DURING', 'AFTER'], description: 'Lifecycle phase.' },
        ttl: { type: 'string', description: 'Optional TTL.' },
        tag: { type: 'string', description: 'Optional tag.' }
      },
      required: ['family_id', 'rule_text']
    }
  },
  {
    name: 'governance_audit_hierarchy',
    description: 'Audits Global, Family, and Workspace tiers for redundancies, expired TTLs, and link drift.',
    inputSchema: {
      type: 'object',
      properties: {
        auto_heal: { type: 'boolean', description: 'Auto-prune shadowed rules and heal links.' },
        target_family: { type: 'string', description: 'Optional family filter.' },
        verbose: { type: 'boolean', description: 'Include full raw rules array & pretty JSON.' }
      }
    }
  },
  {
    name: 'governance_filter_rules',
    description: 'Filters active rules by workspace, family, phase, domain, or file paths.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_path: { type: 'string', description: 'Optional workspace path.' },
        family_id: { type: 'string', description: 'Target family ID.' },
        phase: { type: 'string', enum: ['BEFORE', 'DURING', 'AFTER'], description: 'Lifecycle phase.' },
        domain: { type: 'string', description: 'Domain tag (UI, VCS, ARCH, SQL, TEST).' },
        file_paths: { type: 'array', items: { type: 'string' }, description: 'Target file paths.' }
      }
    }
  },
  {
    name: 'governance_verify_action',
    description: 'Audits a proposed action, files, and active model tier against active governance rules.',
    inputSchema: {
      type: 'object',
      properties: {
        candidate_action: { type: 'string', description: 'Proposed tool call, command, or change summary.' },
        file_paths: { type: 'array', items: { type: 'string' }, description: 'Target file paths.' },
        workspace_path: { type: 'string', description: 'Workspace path.' },
        transcript_path: { type: 'string', description: 'Optional transcript.jsonl path for model sentry.' },
        verbose: { type: 'boolean', description: 'Return pretty-printed JSON.' }
      },
      required: ['candidate_action']
    }
  },
  {
    name: 'governance_upgrade_family_mode',
    description: 'Upgrades family rules from prose (rules.md) to machine-optimised ANIR (rules.anir).',
    inputSchema: {
      type: 'object',
      properties: {
        family_id: { type: 'string', description: 'Target family ID.' },
        all: { type: 'boolean', description: 'Upgrade all families to machine mode.' }
      }
    }
  }
];

const FACADE_TOOLS = [
  {
    name: 'governance_rules',
    description: 'Rule & Policy-as-Code facade (propose, commit, edit, revoke, simulate, filter, explain, list_predicates, remove_predicate).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['propose', 'commit', 'edit', 'revoke', 'simulate', 'filter', 'explain', 'list_predicates', 'remove_predicate'],
          description: 'Rule lifecycle action.'
        },
        family_id: { type: 'string', description: 'Target family ID.' },
        rule_text: { type: 'string', description: 'Rule text.' },
        new_rule_text: { type: 'string', description: 'Updated rule text for edit.' },
        phase: { type: 'string', enum: ['BEFORE', 'DURING', 'AFTER'], description: 'Lifecycle phase.' },
        scope: { type: 'string', enum: ['family', 'global'], description: 'Rule scope.' },
        ttl: { type: 'string', description: 'Optional TTL.' },
        tag: { type: 'string', description: 'Optional topic tag.' },
        rule_index: { type: 'integer', description: '1-based rule index.' },
        rule_query: { type: 'string', description: 'Substring rule query.' },
        expired_only: { type: 'boolean', description: 'Prune expired rules.' },
        auto_decompose: { type: 'boolean', description: 'Auto-split compound rules.' },
        domain: { type: 'string', description: 'Domain filter.' },
        workspace_path: { type: 'string', description: 'Workspace path.' },
        file_paths: { type: 'array', items: { type: 'string' }, description: 'Target file paths.' },
        predicate: { type: 'object', description: 'Optional RFC-004 Policy-as-Code predicate spec.' },
        predicate_id: { type: 'string', description: 'Predicate ID for removal.' },
        predicate_only: { type: 'boolean', description: 'Persist/remove predicate only without prose edits.' },
        allow_advisory_override: { type: 'boolean', description: 'Explicit override allowing unbacked advisory rules.' },
        active_only: { type: 'boolean', description: 'Filter to active predicates for workspace.' },
        transcript_path: { type: 'string', description: 'Optional transcript.jsonl path.' },
        verbose: { type: 'boolean', description: 'Verbose output.' }
      },
      required: ['action']
    }
  },
  {
    name: 'governance_families',
    description: 'Family & workspace lifecycle facade (create, delete, rename, upgrade_mode, init_workspace, enrol_workspace, switch_family, set_unmanaged, discover, onboard, rollback).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'delete', 'rename', 'upgrade_mode', 'init_workspace', 'enrol_workspace', 'switch_family', 'set_unmanaged', 'discover', 'onboard', 'rollback'],
          description: 'Family or workspace action.'
        },
        family_id: { type: 'string', description: 'Target family ID.' },
        family_name: { type: 'string', description: 'New family display name.' },
        new_display_name: { type: 'string', description: 'Renamed display title.' },
        new_description: { type: 'string', description: 'Updated family description.' },
        description: { type: 'string', description: 'Family description.' },
        mode: { type: 'string', enum: ['machine', 'human'], description: 'Family format mode.' },
        allow_legacy_prose_mode: { type: 'boolean', description: 'Explicit override allowing legacy human/prose mode.' },
        all: { type: 'boolean', description: 'Apply to all families (upgrade_mode).' },
        workspace_path: { type: 'string', description: 'Workspace path.' },
        target_file: { type: 'string', description: 'Target rules filename (default: AGENTS.md).' },
        sync_mode: { type: 'string', enum: ['auto', 'copy-hash'], description: 'Workspace sync mode.' },
        workspace_or_snapshot: { type: 'string', description: 'Workspace slug or snapshot ID for rollback.' },
        search_roots: { type: 'array', items: { type: 'string' }, description: 'Directories to scan.' },
        auto_enrol: { type: 'boolean', description: 'Auto-enrol discovered workspaces.' },
        force_rescan: { type: 'boolean', description: 'Force disk rescan.' },
        apply: { type: 'boolean', description: 'Apply hierarchy onboarding.' },
        verbose: { type: 'boolean', description: 'Verbose output.' }
      },
      required: ['action']
    }
  },
  {
    name: 'governance_audit',
    description: 'Inspection, compliance verification, hierarchy audit, and link healing facade (inspect, verify_action, audit_hierarchy, heal_link).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['inspect', 'verify_action', 'audit_hierarchy', 'heal_link'],
          description: 'Audit or inspection action.'
        },
        workspace_path: { type: 'string', description: 'Workspace path.' },
        prompt_text: { type: 'string', description: 'Optional Turn-1 prompt.' },
        compact_digest: { type: 'boolean', description: 'Include compact rule digest.' },
        max_tokens: { type: 'number', description: 'Digest token cap.' },
        candidate_action: { type: 'string', description: 'Candidate command or action summary.' },
        file_paths: { type: 'array', items: { type: 'string' }, description: 'Target file paths.' },
        target_file: { type: 'string', description: 'Target filename for heal_link.' },
        auto_heal: { type: 'boolean', description: 'Auto-heal during hierarchy audit.' },
        target_family: { type: 'string', description: 'Optional family filter.' },
        transcript_path: { type: 'string', description: 'Optional transcript.jsonl path.' },
        bypass_model_gate: { type: 'boolean', description: 'Skip model sentry in isolated verification.' },
        verbose: { type: 'boolean', description: 'Verbose output.' }
      },
      required: ['action']
    }
  }
];

function resolveGovernanceProfile(argv = process.argv.slice(2), env = process.env) {
  const list = Array.isArray(argv) ? argv : [];
  let cliProfile = null;
  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i] || '');
    if (arg === '--profile') {
      if (i + 1 >= list.length || String(list[i + 1]).startsWith('--')) {
        throw new Error('Missing value for --profile. Expected "full" or "facade".');
      }
      cliProfile = String(list[++i]);
    } else if (arg.startsWith('--profile=')) {
      cliProfile = arg.slice('--profile='.length);
    }
  }
  const envProfile = env && typeof env.AGY_GOVERNANCE_PROFILE === 'string' && env.AGY_GOVERNANCE_PROFILE.trim() !== ''
    ? env.AGY_GOVERNANCE_PROFILE
    : null;
  const raw = cliProfile !== null ? cliProfile : envProfile;
  if (raw === null) return 'full';
  const normalised = String(raw).trim().toLowerCase();
  if (normalised !== 'full' && normalised !== 'facade') {
    throw new Error(`Invalid governance profile "${raw}". Expected "full" or "facade".`);
  }
  return normalised;
}

function getToolsForProfile(profile = resolveGovernanceProfile()) {
  const resolved = profile === undefined || profile === null ? 'full' : String(profile).trim().toLowerCase();
  if (resolved === 'full') return TOOLS;
  if (resolved === 'facade') return FACADE_TOOLS;
  throw new Error(`Invalid governance profile "${profile}". Expected "full" or "facade".`);
}

let ACTIVE_PROFILE = 'full';
try {
  ACTIVE_PROFILE = resolveGovernanceProfile();
} catch (err) {
  if (require.main === module) {
    console.error(`[GovernanceGuard] ${err.message}`);
    process.exit(2);
  }
}

if (!global.__GOVERNANCE_GUARD_BOOT_TOOLS_HASH__) {
  global.__GOVERNANCE_GUARD_BOOT_TOOLS_HASH__ = computeToolsHash(getToolsForProfile(ACTIVE_PROFILE));
}

// 2. Tool Dispatch Handlers
function formatJsonResponse(data, args) {
  const indent = args && args.verbose === true ? 2 : undefined;
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, indent) }]
  };
}

function handleInspectWorkspace(args) {
  try {
    const ws = args.workspace_path;
    const promptText = args.prompt_text || '';
    const resolved = engine.resolveFamily(ws, promptText);
    const registry = engine.loadRegistry();
    const isRegistered = engine.isWorkspaceRegistered(ws);
    const isUnmanaged = !!(resolved && resolved.isUnmanaged);

    let linkIntegrity = null;
    if (isRegistered && !isUnmanaged) {
      try {
        linkIntegrity = engine.checkLinkIntegrity(ws, 'AGENTS.md', true);
      } catch (err) {
        void err;
      }
    }

    const modelAudit = engine.auditModelCompliance({
      transcriptPath: args.transcript_path,
      workspacePath: ws
    });
    const modelTier = modelAudit.telemetry ? modelAudit.telemetry.tierCode : 'UNK';
    const wsState = isUnmanaged ? 'UNMANAGED' : (isRegistered ? 'ENROLLED' : 'UNREGISTERED');
    const linkCode = linkIntegrity ? (linkIntegrity.isLinked ? 'OK' : 'SEVERED') : 'NA';
    const staleCheck = checkMcpProcessStaleness();
    const anir = `[GOV|WS:${wsState}|FAM:${resolved ? resolved.familyId : 'NONE'}|LINK:${linkCode}|M:${modelTier}${modelAudit.compliant ? '' : '|BLOCK:RETIRED_MODEL'}${staleCheck.stale ? '|STALE_MCP' : ''}]`;

    let autonomyTier = isUnmanaged ? 1 : (isRegistered ? 2 : 1);
    if (ws) {
      try {
        const pgDbPath = path.resolve(__dirname, '..', 'planning-guard', 'pg_db.js');
        if (fs.existsSync(pgDbPath)) {
          const pgDb = require(pgDbPath);
          if (pgDb && typeof pgDb.getWorkspaceDefaultsInSqlite === 'function') {
            const wdRes = pgDb.getWorkspaceDefaultsInSqlite(ws);
            const rawTier = wdRes && wdRes.found && wdRes.defaults && wdRes.defaults.extras
              ? wdRes.defaults.extras.autonomy_tier
              : undefined;
            if (Number.isInteger(rawTier) && rawTier >= 0 && rawTier <= 3) {
              autonomyTier = rawTier;
            }
          }
        }
      } catch (err) {
        void err;
      }
    }

    let compactDigest = null;
    if (args.compact_digest && isRegistered && !isUnmanaged && resolved && resolved.familyId) {
      compactDigest = engine.generateCompactDigest(resolved.familyId, {
        workspacePath: ws,
        maxTokens: args.max_tokens || 800
      });
    }

    const payload = {
      anir,
      workspacePath: ws,
      isRegistered,
      isUnmanaged,
      needsIntake: !isRegistered,
      autonomyTier,
      resolvedFamily: resolved ? resolved.familyId : null,
      familyName: resolved && resolved.family ? resolved.family.name : null,
      matchType: resolved ? resolved.matchType : 'unregistered',
      confidence: resolved ? resolved.confidence : 0,
      linkStatus: linkIntegrity ? (linkIntegrity.isLinked ? 'linked' : 'severed') : null,
      modelCompliant: modelAudit.compliant,
      modelTier
    };

    if (staleCheck.stale) {
      payload.staleMcp = true;
      payload.driftedFiles = staleCheck.driftedFiles;
    }

    if (!modelAudit.compliant) {
      payload.modelViolation = modelAudit.violation;
      payload.modelRecommendation = modelAudit.recommendation;
    }
    if (linkIntegrity && !linkIntegrity.isLinked) {
      payload.linkIntegrity = linkIntegrity;
    }
    if (args.compact_digest) {
      payload.compactDigest = compactDigest;
    }
    if (args.verbose === true) {
      payload.matchedKeyword = resolved ? resolved.matchedKeyword : null;
      payload.linkIntegrity = linkIntegrity;
      payload.legalAttribution = engine.validateLegalAttribution(ws);
      payload.availableFamilies = Object.entries(registry.families || {}).map(([id, f]) => ({
        id,
        name: f.name,
        mode: f.mode,
        workspaceCount: (f.workspaces || []).length
      }));
      if (modelAudit.telemetry) payload.modelTelemetry = modelAudit.telemetry;
    }

    return formatJsonResponse(payload, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Error inspecting workspace: ${err.message}` }] };
  }
}

function handleSwitchFamily(args) {
  try {
    const res = engine.switchWorkspaceFamily(args.workspace_path, args.family_id, args.target_file || 'AGENTS.md', {
      sync_mode: args.sync_mode
    });
    return formatJsonResponse(res, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Switch Family Error: ${err.message}` }] };
  }
}

function handleDeleteFamily(args) {
  try {
    const res = engine.deleteFamily(args.family_id);
    return formatJsonResponse(res, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Delete Family Error: ${err.message}` }] };
  }
}

function handleRenameFamilyDisplay(args) {
  try {
    const res = engine.renameFamilyDisplay(args.family_id, args.new_display_name, args.new_description);
    return formatJsonResponse(res, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Rename Family Error: ${err.message}` }] };
  }
}

function handleSetUnmanaged(args) {
  try {
    const res = engine.setWorkspaceUnmanaged(args.workspace_path);
    return formatJsonResponse(res, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Set Unmanaged Error: ${err.message}` }] };
  }
}

function handleProposeRule(args) {
  try {
    const validation = engine.validateRule(args.rule_text || '', args.family_id, args.phase || 'DURING', null, {
      autoDecompose: args.auto_decompose === true,
      scope: args.scope,
      workspacePath: args.workspace_path,
      tag: args.tag,
      predicate: args.predicate,
      predicateOnly: args.predicate_only === true,
      verifier: args.verifier,
      enforceVerifierBinding: true,
      allowAdvisoryOverride: args.allow_advisory_override === true
    });
    if (validation && validation.isVerifierBindingRejection) {
      return { isError: true, content: [{ type: 'text', text: validation.error }] };
    }
    return formatJsonResponse(validation, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Validation Gate Error: ${err.message}` }] };
  }
}

function handleCommitRule(args) {
  try {
    const result = engine.commitRule(args.family_id, args.rule_text || '', args.phase || 'DURING', {
      ttl: args.ttl,
      tag: args.tag,
      autoDecompose: args.auto_decompose === true,
      scope: args.scope,
      workspacePath: args.workspace_path,
      predicate: args.predicate,
      predicateOnly: args.predicate_only === true,
      verifier: args.verifier,
      enforceVerifierBinding: true,
      allowAdvisoryOverride: args.allow_advisory_override === true,
      transcriptPath: args.transcript_path,
      bypassModelGate: args.bypass_model_gate === true
    });
    return formatJsonResponse(result, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Commit Error: ${err.message}` }] };
  }
}

function handleExplain(args) {
  try {
    const registry = engine.loadRegistry();
    const family = registry.families[args.family_id];
    if (!family) {
      return { isError: true, content: [{ type: 'text', text: `Family '${args.family_id}' not found.` }] };
    }

    const rulesPath = path.join(engine.getGovernanceRoot(), family.rulesFile);
    const rawContent = fs.existsSync(rulesPath) ? fs.readFileSync(rulesPath, 'utf8') : '';

    let explanation = '';
    if (family.mode === 'machine') {
      explanation = `## Human Decompiled View: Family [${family.name}]\n` + engine.decompileToProse(rawContent);
    } else {
      explanation = `## Active Rules: Family [${family.name}]\n` + rawContent;
    }

    return {
      content: [{ type: 'text', text: explanation }]
    };
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Explain Error: ${err.message}` }] };
  }
}

function handleCreateFamily(args) {
  try {
    const result = engine.createFamily(args.family_name, {
      mode: args.mode || 'machine',
      description: args.description,
      enforceMachineMode: true,
      allowLegacyProseMode: args.allow_legacy_prose_mode === true
    });
    return formatJsonResponse(result, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Create Family Error: ${err.message}` }] };
  }
}

function handleInitWorkspace(args) {
  try {
    const result = engine.initWorkspace(args.workspace_path, args.family_id, args.target_file || 'AGENTS.md', {
      syncMode: args.sync_mode
    });
    return formatJsonResponse(result, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Init Workspace Error: ${err.message}` }] };
  }
}

function handleEnrolWorkspace(args) {
  try {
    const result = engine.enrolWorkspace(args.workspace_path, args.family_id, args.target_file || 'AGENTS.md', {
      syncMode: args.sync_mode
    });
    return formatJsonResponse(result, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Enrolment Error: ${err.message}` }] };
  }
}

function handleRollback(args) {
  try {
    const target = args.workspace_or_snapshot || args.snapshot_id;
    const result = engine.rollback(target);
    return formatJsonResponse(result, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Rollback Error: ${err.message}` }] };
  }
}

function handleDiscoverWorkspaces(args) {
  try {
    const isForce = args.force_rescan === true || args.forceRescan === true;
    const workspaces = engine.discoverWorkspaces({
      searchRoots: args.search_roots,
      forceRescan: isForce
    });
    let autoEnrolled = null;
    if (args.auto_enrol === true) {
      const hierarchy = engine.proposeHierarchy(workspaces);
      autoEnrolled = engine.executeHierarchy(hierarchy);
    }
    return formatJsonResponse({
      workspacesCount: workspaces.length,
      workspaces,
      autoEnrolled
    }, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Discovery Error: ${err.message}` }] };
  }
}

function handleOnboardHierarchy(args) {
  try {
    const workspaces = engine.discoverWorkspaces({
      searchRoots: args.search_roots
    });
    const hierarchy = engine.proposeHierarchy(workspaces);

    if (args.apply) {
      const execResult = engine.executeHierarchy(hierarchy);
      return formatJsonResponse({
        message: 'Governance hierarchy successfully provisioned and linked.',
        asciiTree: hierarchy.asciiTree,
        execution: execResult
      }, args);
    }

    return formatJsonResponse({
      message: 'Hierarchy proposal generated. To execute and link, set apply: true or run /gov 9 --yes.',
      asciiTree: hierarchy.asciiTree,
      hierarchy
    }, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Onboard Error: ${err.message}` }] };
  }
}

function handleRevokeRule(args) {
  try {
    const res = engine.revokeRule(args.family_id, {
      ruleIndex: args.rule_index,
      ruleQuery: args.rule_query,
      tag: args.tag,
      expiredOnly: args.expired_only,
      predicateId: args.predicate_id,
      predicateOnly: args.predicate_only === true
    });
    return formatJsonResponse(res, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Revoke Error: ${err.message}` }] };
  }
}

function handleHealLink(args) {
  try {
    const res = engine.healWorkspaceLink(args.workspace_path, args.target_file || 'AGENTS.md');
    return formatJsonResponse(res, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Heal Link Error: ${err.message}` }] };
  }
}

function handleSimulateRule(args) {
  try {
    const res = engine.simulateRuleCommit(args.family_id, args.rule_text, args.phase || 'DURING', {
      ttl: args.ttl,
      tag: args.tag
    });
    return formatJsonResponse(res, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Simulate Rule Error: ${err.message}` }] };
  }
}

function handleEditRule(args) {
  try {
    const res = engine.editRule(args.family_id, {
      ruleIndex: args.rule_index,
      ruleQuery: args.rule_query,
      newRuleText: args.new_rule_text,
      phase: args.phase,
      scope: args.scope,
      workspacePath: args.workspace_path,
      tag: args.tag,
      predicate: args.predicate,
      predicateOnly: args.predicate_only === true,
      verifier: args.verifier,
      enforceVerifierBinding: true,
      allowAdvisoryOverride: args.allow_advisory_override === true
    });
    return formatJsonResponse(res, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Edit Error: ${err.message}` }] };
  }
}

function handleAuditHierarchy(args) {
  try {
    const res = engine.auditHierarchy({
      auto_heal: args.auto_heal === true,
      verbose: args.verbose === true,
      target_family: args.target_family
    });
    return formatJsonResponse(res, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Audit Hierarchy Error: ${err.message}` }] };
  }
}

function handleFilterRules(args) {
  try {
    let resolvedFamilyId = args.family_id || '';
    if (!resolvedFamilyId) {
      const wsTarget = args.workspace_path || process.cwd();
      const resolved = engine.resolveFamily(wsTarget);
      if (resolved && resolved.familyId) {
        resolvedFamilyId = resolved.familyId;
      }
    }
    const rules = engine.filterRulesByContext(args.family_id, {
      workspacePath: args.workspace_path,
      phase: args.phase,
      domain: args.domain,
      filePaths: args.file_paths,
      includeGlobal: args.include_global !== false
    });
    return formatJsonResponse({
      familyId: resolvedFamilyId || 'inferred',
      rulesCount: rules.length,
      rules: rules.map(r => ({
        index: r.index,
        tier: r.tier || 'family',
        phase: r.phase,
        domain: r.domain,
        vector: r.vector,
        prose: r.prose
      }))
    }, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Filter Rules Error: ${err.message}` }] };
  }
}

function handleVerifyAction(args) {
  try {
    const res = engine.verifyActionCompliance(args.candidate_action, args.file_paths, {
      workspacePath: args.workspace_path,
      transcriptPath: args.transcript_path,
      bypassModelGate: args.bypass_model_gate === true
    });
    const staleCheck = checkMcpProcessStaleness();
    const anir = `[GOV|VERIFY:${res.compliant ? 'PASS' : 'BLOCK'}|V:${res.violations.length}${staleCheck.stale ? '|STALE_MCP' : ''}]`;
    const payload = { anir, ...res };
    if (staleCheck.stale) {
      payload.staleMcp = true;
      payload.driftedFiles = staleCheck.driftedFiles;
    }
    return formatJsonResponse(payload, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Verify Action Error: ${err.message}` }] };
  }
}

function handleUpgradeFamilyMode(args) {
  try {
    let res;
    if (args.all === true) {
      res = engine.migrateAllFamiliesToMachine();
    } else {
      res = engine.upgradeFamilyToMachine(args.family_id);
    }
    return formatJsonResponse(res, args);
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Upgrade Family Mode Error: ${err.message}` }] };
  }
}

function handleGovernanceRulesFacade(args = {}) {
  const act = String(args.action || '').trim().toLowerCase();
  switch (act) {
    case 'propose': return handleProposeRule(args);
    case 'commit': return handleCommitRule(args);
    case 'edit': return handleEditRule(args);
    case 'revoke': return handleRevokeRule(args);
    case 'simulate': return handleSimulateRule(args);
    case 'filter': return handleFilterRules(args);
    case 'explain': return handleExplain(args);
    case 'list_predicates':
      try {
        return formatJsonResponse(engine.listPolicyPredicates({
          workspacePath: args.workspace_path,
          familyId: args.family_id,
          activeOnly: args.active_only
        }), args);
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: `List Predicates Error: ${err.message}` }] };
      }
    case 'remove_predicate': {
      const predicateId = args.predicate_id !== undefined && args.predicate_id !== null
        ? String(args.predicate_id).trim()
        : '';
      const tag = args.tag !== undefined && args.tag !== null
        ? String(args.tag).trim()
        : '';
      if (!predicateId && !tag) {
        return { isError: true, content: [{ type: 'text', text: 'Remove Predicate Error: Either predicate_id or tag is required.' }] };
      }
      try {
        return formatJsonResponse(engine.removePolicyPredicate(
          predicateId ? { id: predicateId } : { ruleTag: tag, familyId: args.family_id }
        ), args);
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: `Remove Predicate Error: ${err.message}` }] };
      }
    }
    default:
      return { isError: true, content: [{ type: 'text', text: `Unknown governance_rules action: ${args.action}` }] };
  }
}

function handleGovernanceFamiliesFacade(args = {}) {
  const act = String(args.action || '').trim().toLowerCase();
  switch (act) {
    case 'create': return handleCreateFamily(args);
    case 'delete': return handleDeleteFamily(args);
    case 'rename': return handleRenameFamilyDisplay(args);
    case 'upgrade_mode': return handleUpgradeFamilyMode(args);
    case 'init_workspace': return handleInitWorkspace(args);
    case 'enrol_workspace': return handleEnrolWorkspace(args);
    case 'switch_family': return handleSwitchFamily(args);
    case 'set_unmanaged': return handleSetUnmanaged(args);
    case 'discover': return handleDiscoverWorkspaces(args);
    case 'onboard': return handleOnboardHierarchy(args);
    case 'rollback': return handleRollback(args);
    default:
      return { isError: true, content: [{ type: 'text', text: `Unknown governance_families action: ${args.action}` }] };
  }
}

function handleGovernanceAuditFacade(args = {}) {
  const act = String(args.action || '').trim().toLowerCase();
  switch (act) {
    case 'inspect': return handleInspectWorkspace(args);
    case 'verify_action': return handleVerifyAction(args);
    case 'audit_hierarchy': return handleAuditHierarchy(args);
    case 'heal_link': return handleHealLink(args);
    default:
      return { isError: true, content: [{ type: 'text', text: `Unknown governance_audit action: ${args.action}` }] };
  }
}

function handleToolCall(name, args) {
  switch (name) {
    case 'governance_rules':
      return handleGovernanceRulesFacade(args);
    case 'governance_families':
      return handleGovernanceFamiliesFacade(args);
    case 'governance_audit':
      return handleGovernanceAuditFacade(args);
    case 'governance_inspect_workspace':
      return handleInspectWorkspace(args);
    case 'governance_propose_rule':
      return handleProposeRule(args);
    case 'governance_commit_rule':
      return handleCommitRule(args);
    case 'governance_explain':
      return handleExplain(args);
    case 'governance_create_family':
      return handleCreateFamily(args);
    case 'governance_init_workspace':
      return handleInitWorkspace(args);
    case 'governance_enrol_workspace':
      return handleEnrolWorkspace(args);
    case 'governance_rollback':
      return handleRollback(args);
    case 'governance_discover_workspaces':
      return handleDiscoverWorkspaces(args);
    case 'governance_onboard_hierarchy':
      return handleOnboardHierarchy(args);
    case 'governance_revoke_rule':
      return handleRevokeRule(args);
    case 'governance_edit_rule':
      return handleEditRule(args);
    case 'governance_switch_family':
      return handleSwitchFamily(args);
    case 'governance_delete_family':
      return handleDeleteFamily(args);
    case 'governance_rename_family_display':
      return handleRenameFamilyDisplay(args);
    case 'governance_set_unmanaged':
      return handleSetUnmanaged(args);
    case 'governance_heal_link':
      return handleHealLink(args);
    case 'governance_simulate_rule':
      return handleSimulateRule(args);
    case 'governance_audit_hierarchy':
      return handleAuditHierarchy(args);
    case 'governance_filter_rules':
      return handleFilterRules(args);
    case 'governance_verify_action':
      return handleVerifyAction(args);
    case 'governance_upgrade_family_mode':
      return handleUpgradeFamilyMode(args);
    default:
      return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  }
}

// 3. Stdio JSON-RPC 2.0 Interface
if (require.main === module) {
  function getMaxGovRuntimeMtimeMs() {
    let maxMtime = 0;
    for (const relFile of GOV_RUNTIME_FILES) {
      try {
        const st = fs.statSync(path.join(__dirname, relFile));
        if (st && st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      } catch (statErr) {
        void statErr;
      }
    }
    return maxMtime;
  }

  let activeGovModule = { TOOLS, FACADE_TOOLS, SERVER_INFO, resolveGovernanceProfile, getToolsForProfile, handleToolCall, startIpcServer };
  let lastLoadedGovMtimeMs = getMaxGovRuntimeMtimeMs();
  let clientKnownToolsHash = computeToolsHash(getToolsForProfile(ACTIVE_PROFILE));
  let lastLoadedToolsHash = clientKnownToolsHash;
  let reloadNoticePending = false;
  global.__GOVERNANCE_GUARD_SCHEMA_DRIFT__ = false;

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false
  });

  function send(msg) {
    process.stdout.write(JSON.stringify(msg) + '\n');
  }

  function getHotGovModule() {
    try {
      const currentMtime = getMaxGovRuntimeMtimeMs();
      if (currentMtime > lastLoadedGovMtimeMs) {
        for (const relFile of GOV_RUNTIME_FILES) {
          try {
            const resolved = require.resolve(path.join(__dirname, relFile));
            delete require.cache[resolved];
          } catch (cacheErr) {
            void cacheErr;
          }
        }
        try {
          const resolvedSelf = require.resolve(__filename);
          delete require.cache[resolvedSelf];
        } catch (selfCacheErr) {
          void selfCacheErr;
        }
        const reloaded = require(__filename);
        if (reloaded && typeof reloaded.handleToolCall === 'function') {
          activeGovModule = reloaded;
          lastLoadedGovMtimeMs = currentMtime;
          const nextToolsList = (typeof reloaded.getToolsForProfile === 'function')
            ? reloaded.getToolsForProfile(ACTIVE_PROFILE)
            : (reloaded.TOOLS || TOOLS);
          const nextToolsHash = computeToolsHash(nextToolsList);
          if (nextToolsHash !== lastLoadedToolsHash) {
            lastLoadedToolsHash = nextToolsHash;
            if (nextToolsHash !== clientKnownToolsHash) {
              global.__GOVERNANCE_GUARD_SCHEMA_DRIFT__ = true;
              reloadNoticePending = false;
              try {
                send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
              } catch (notifyErr) {
                void notifyErr;
              }
            } else {
              global.__GOVERNANCE_GUARD_SCHEMA_DRIFT__ = false;
              reloadNoticePending = true;
            }
          } else if (nextToolsHash === clientKnownToolsHash) {
            global.__GOVERNANCE_GUARD_SCHEMA_DRIFT__ = false;
            reloadNoticePending = true;
          }
        }
      } else if (reloadNoticePending && global.__GOVERNANCE_GUARD_SCHEMA_DRIFT__ !== true) {
        resetGovBootSnapshot(__dirname, GOV_RUNTIME_FILES);
        reloadNoticePending = false;
      }
    } catch (reloadErr) {
      void reloadErr;
    }
    return activeGovModule;
  }

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    try {
      const req = JSON.parse(trimmed);

      // Notifications (no id)
      if (req.method === 'notifications/initialized' || req.method === 'initialized') {
        return;
      }

      const mod = getHotGovModule();

      if (req.method === 'initialize') {
        return send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: { listChanged: true } },
            serverInfo: (mod && mod.SERVER_INFO) ? mod.SERVER_INFO : SERVER_INFO
          }
        });
      }

      if (req.method === 'ping') {
        return send({ jsonrpc: '2.0', id: req.id, result: {} });
      }

      if (req.method === 'tools/list') {
        const currentTools = (mod && typeof mod.getToolsForProfile === 'function')
          ? mod.getToolsForProfile(ACTIVE_PROFILE)
          : getToolsForProfile(ACTIVE_PROFILE);
        clientKnownToolsHash = computeToolsHash(currentTools);
        lastLoadedToolsHash = clientKnownToolsHash;
        global.__GOVERNANCE_GUARD_BOOT_TOOLS_HASH__ = clientKnownToolsHash;
        global.__GOVERNANCE_GUARD_SCHEMA_DRIFT__ = false;
        resetGovBootSnapshot(__dirname, GOV_RUNTIME_FILES);
        reloadNoticePending = false;
        return send({
          jsonrpc: '2.0',
          id: req.id,
          result: { tools: currentTools }
        });
      }

      if (req.method === 'tools/call') {
        const toolName = req.params?.name;
        const toolArgs = req.params?.arguments || {};
        const dispatch = (mod && typeof mod.handleToolCall === 'function') ? mod.handleToolCall : handleToolCall;
        const res = dispatch(toolName, toolArgs);
        return send({
          jsonrpc: '2.0',
          id: req.id,
          result: res
        });
      }

      send({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method}` }
      });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${err.message}` }
      });
    }
  });

  rl.on('close', () => {
    try {
      if (typeof cleanupIpcServer === 'function') cleanupIpcServer();
    } catch (_) {}
    try {
      if (typeof cleanServerPid === 'function') cleanServerPid();
    } catch (_) {}
    process.exit(0);
  });
}

// 4. Ultra-Fast Local Named Pipe IPC Listener (Sub-5ms Terminal Bridge)
const IPC_PIPE_PATH = process.env.GOVERNANCE_GUARD_IPC_PIPE || (
  process.platform === 'win32'
    ? '\\\\.\\pipe\\antigravity-gov'
    : path.join(os.tmpdir(), 'antigravity-gov.sock')
);

function handleIpcHelp(cwd) {
  let resolvedFamily = 'None';
  try {
    const res = engine.resolveFamily(cwd);
    if (res && res.family) resolvedFamily = `${res.familyId} (${res.family.name})`;
    else if (res && res.isUnmanaged) resolvedFamily = 'Unmanaged Sandbox';
  } catch (_) {}

  const stdout = `
================================================================
              ANTIGRAVITY GOVERNANCE STUDIO (/gov)              
================================================================
Author: @Tom-Zafred | Maintained by Biomed Systems Ltd (UK)
Specification Standard: British English (en-GB)

Current Workspace: ${cwd}
Active Family:     ${resolvedFamily}

--- Operator Help ---
  [?] help (/gov?)     - View complete operator manual & syntax examples
  [w] wizard           - Launch guided Configuration Wizard (/gov wizard)

--- Workspace Operations ---
  [1] status           - Inspect active workspace, vault, and link health
  [2] explain          - Decompile & view active project rules in plain English
  [3] enrol            - Link an existing directory to a family (auto-backup)
  [4] create-workspace - Initialise a brand-new project folder under a family (/gov cworkspace)
  [5] rollback         - 1-Click nuclear restore to pre-migration state
  [13] switch          - Reassign workspace to another family (/gov switch)
  [16] heal            - Re-establish severed physical hardlink (/gov heal)

--- Governance Rules ---
  [7] propose          - Validate candidate rules against conflict & redundancy gates
  [8] commit           - Append new rule to active family & broadcast to siblings
  [11] revoke          - Remove rules by index or prune expired rules (/gov revoke)
  [12] edit            - Edit an existing rule in-place by index (/gov edit)
  [17] audit           - Audit entire 3-tier estate for token bleed & drift (/gov audit)

--- Ecosystem & Lifecycles ---
  [6] create-family    - Provision a new governance family (/gov cfamily)
  [9] onboard          - Auto-discover workspaces & scaffold family tree
  [10] clean-start     - Nuclear reset to origin state, recompile ANIR (/gov clean-start)
  [14] delete-family   - Delete a governance family (/gov delfam)
  [15] rename-family   - Rename family display title (/gov famrename)
  [0] uninstall        - 5-Point nuclear teardown of Governance Guard

================================================================
Tip: Run interactive studio anytime by executing '/gov' with no arguments.
Interactive Guided Wizard: '/gov wizard' (or '/gov w')
`;
  return { stdout, stderr: '', exitCode: 0, fallback: false };
}

function handleIpcStatus(args, cwd) {
  const isGate = args.includes('--gate') || args.includes('-g');
  const targetPath = args.find(a => !a.startsWith('-')) || cwd;

  if (isGate) {
    const integrity = engine.checkLinkIntegrity(targetPath);
    if (!integrity.isEnrolled || integrity.isLinked) {
      return { stdout: '', stderr: '', exitCode: 0, fallback: false };
    }
    const stderr = `\n\u26A0\uFE0F [Governance Sentinel] Link severed in workspace '${path.basename(targetPath)}' (${integrity.reason}, nlink=${integrity.nlink}).\n  Run '/gov heal' (or '/gov 1') to restore physical hardlink before committing.\n\n`;
    return { stdout: '', stderr, exitCode: 1, fallback: false };
  }

  const registry = engine.loadRegistry();
  const resolved = engine.resolveFamily(targetPath);
  const integrity = engine.checkLinkIntegrity(targetPath);

  // If link is severed or expired rules exist, fall back to interactive CLI so operator can answer prompts
  if (integrity.isEnrolled && !integrity.isLinked) {
    return { fallback: true };
  }
  if (resolved && resolved.familyId) {
    const expRes = engine.checkExpiredRules(resolved.familyId);
    if (expRes.expiredCount > 0) {
      return { fallback: true };
    }
  }

  const lines = [
    '',
    '================================================================',
    '              ANTIGRAVITY GOVERNANCE STATUS (/gov 1)            ',
    '================================================================',
    `Target Workspace:  ${path.resolve(targetPath)}`,
    `Resolved Family:   ${resolved ? `${resolved.familyId} (${resolved.family ? resolved.family.name : 'Unknown'})` : 'Unregistered'}`,
    `Match Type:        ${resolved ? resolved.matchType : 'None'}`
  ];

  if (integrity.isEnrolled) {
    lines.push(`Link Status:       \u{1F7E2} INTACT (Hardlink synchronised, nlink=${integrity.nlink})`);
  } else {
    lines.push('Link Status:       \u26AA Workspace not enrolled in a governance family.');
  }

  lines.push('');
  lines.push('Registered Families in Vault:');
  for (const [id, fam] of Object.entries(registry.families || {})) {
    lines.push(`  \u2022 [${id}] (Mode: ${fam.mode}) - ${fam.name} (${(fam.workspaces || []).length} workspaces)`);
  }
  lines.push('================================================================\n');

  return { stdout: lines.join('\n'), stderr: '', exitCode: 0, fallback: false };
}

function handleIpcExplain(args, cwd) {
  let familyId = args[0];
  let autoDetected = false;
  if (!familyId) {
    const resolved = engine.resolveFamily(cwd);
    if (resolved) {
      familyId = resolved.familyId;
      autoDetected = true;
    } else {
      return {
        stdout: '',
        stderr: '\u274C Error: No family specified and current workspace is unregistered.\nUsage: /gov explain <family_name> or /gov 2 <family_name>\n',
        exitCode: 1,
        fallback: false
      };
    }
  }

  const registry = engine.loadRegistry();
  const family = registry.families && registry.families[familyId];
  if (!family) {
    const available = Object.keys(registry.families || {}).join(', ');
    return {
      stdout: '',
      stderr: `\u274C Unknown Family: '${familyId}' not found. Available: [${available}]\n`,
      exitCode: 1,
      fallback: false
    };
  }

  const rulesPath = path.join(engine.getGovernanceRoot(), family.rulesFile);
  const raw = fs.existsSync(rulesPath) ? fs.readFileSync(rulesPath, 'utf8') : '';
  const decompiled = (family.mode === 'machine' ? engine.decompileToProse(raw) : raw);
  const prefix = autoDetected ? `\u2139\uFE0F Auto-detected active family: [${familyId}]\n\n` : '\n';
  return { stdout: `${prefix}${decompiled}\n`, stderr: '', exitCode: 0, fallback: false };
}

function handleIpcHeal(args, cwd) {
  const targetWs = args[0] || cwd;
  try {
    const res = engine.healWorkspaceLink(targetWs);
    const stdout = [
      '',
      `Healing hardlink for workspace '${path.resolve(targetWs)}'...`,
      '\u2705 Physical hardlink re-established successfully!',
      `  Workspace:       ${res.workspacePath}`,
      `  Assigned Family: ${res.familyId}`,
      `  Target File:     ${res.targetFile}`,
      `  Backup Snapshot: ${res.backupSnapshotId}`,
      ''
    ].join('\n');
    return { stdout, stderr: '', exitCode: 0, fallback: false };
  } catch (err) {
    return { stdout: '', stderr: `\n\u274C Heal Failed: ${err.message}\n`, exitCode: 1, fallback: false };
  }
}

function handleIpcPropose(args, cwd) {
  if (!args || args.length === 0) {
    return { fallback: true };
  }

  let phase = 'DURING';
  const cleanArgs = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--phase' && args[i + 1]) {
      phase = args[i + 1].toUpperCase();
      i++;
    } else {
      cleanArgs.push(args[i]);
    }
  }

  if (cleanArgs.length === 0) {
    return { fallback: true };
  }

  let familyId = null;
  let ruleText = '';
  const registry = engine.loadRegistry();
  if (cleanArgs.length >= 2 && registry.families && registry.families[cleanArgs[0]]) {
    familyId = cleanArgs[0];
    ruleText = cleanArgs.slice(1).join(' ');
  } else {
    ruleText = cleanArgs.join(' ');
    const resolved = engine.resolveFamily(cwd);
    if (resolved) familyId = resolved.familyId;
  }

  if (!ruleText) {
    return { fallback: true };
  }

  const targetDesc = familyId ? `Family [${familyId}]` : 'Global Rules';
  const res = engine.validateRule(ruleText, familyId, phase);
  const badge = res.isValid ? '\u2705 PASS' : res.hasConflict ? '\u274C CONFLICT' : '\u26A0\uFE0F REDUNDANT';

  const lines = [
    '',
    `Validating candidate rule against ${targetDesc}...`,
    '',
    `[${badge}] Phase: ${phase}`,
    `  Rule:         ${ruleText}`,
    `  Compiled ANIR: ${res.compiled.anir}`
  ];
  if (res.hasConflict) lines.push(`  Conflict:     ${res.conflictReason}`);
  if (res.mismatch && res.mismatch.isMismatch) {
    lines.push(`  \u26A0\uFE0F Sentinel:  ${res.mismatch.warning}`);
  }
  lines.push('');

  return { stdout: lines.join('\n'), stderr: '', exitCode: res.isValid ? 0 : 1, fallback: false };
}

function handleIpcDispatch(req) {
  if (!req || typeof req !== 'object') {
    return { fallback: true };
  }
  const rawArgs = (Array.isArray(req.args) ? req.args : []).map(a => String(a));
  if (rawArgs.length === 0) {
    // Bare '/gov' triggers interactive studio; delegate to native TTY CLI
    return { fallback: true };
  }

  const rawCmd = (rawArgs[0] || '').replace(/^\/+/, '').trim().toLowerCase();
  const cmdArgs = rawArgs.slice(1);
  const cwd = req.cwd || process.cwd();

  switch (rawCmd) {
    case '1':
    case 'status':
      return handleIpcStatus(cmdArgs, cwd);

    case '2':
    case 'explain':
      return handleIpcExplain(cmdArgs, cwd);

    case '16':
    case 'heal':
    case 'relink':
      return handleIpcHeal(cmdArgs, cwd);

    case '7':
    case 'propose':
    case 'validate':
      return handleIpcPropose(cmdArgs, cwd);

    case '17':
    case 'audit':
      try {
        const autoHeal = cmdArgs.includes('--heal') || cmdArgs.includes('-h');
        const verbose = cmdArgs.includes('--verbose') || cmdArgs.includes('-v');
        const auditRes = engine.auditHierarchy({ auto_heal: autoHeal, verbose });
        const out = [
          '=== GOVERNANCE ESTATE AUDIT ===',
          `Global Rules Count: ${auditRes.global.rulesCount}`,
          `Cross-Tier Redundancies: ${auditRes.crossTierRedundancies.length}`,
          `Expired Rules: ${auditRes.expiredRules.length}`,
          `Decoupled Workspaces: ${auditRes.decoupledWorkspaces.length}`,
          `Dual-Instruction Drifts: ${auditRes.dualInstructionDrifts.length}`,
          `Estimated Token Bleed/Turn: ${auditRes.estimatedTokenBleedPerTurn} tokens`,
          `Total Token Bleed across Fleet: ${auditRes.totalTokenBleedAcrossFleet} tokens`
        ];
        if (auditRes.healedActions.length > 0) {
          out.push('\nAuto-Heal Actions Taken:');
          auditRes.healedActions.forEach(a => out.push(`  \u2713 ${a}`));
        }
        return { stdout: out.join('\n'), stderr: '', exitCode: 0, fallback: false };
      } catch (err) {
        return { stdout: '', stderr: `Audit error: ${err.message}`, exitCode: 1, fallback: false };
      }

    case '?':
    case 'help':
    case 'gov?':
    case '--help':
    case '-h':
      return handleIpcHelp(cwd);

    default:
      // Multi-turn interactive commands (wizard, clean-start, rollback, commit diff, uninstall)
      // or less-frequent commands fallback directly to native CLI for full TTY compatibility
      return { fallback: true };
  }
}

function startIpcServer(options = {}) {
  const pipePath = (options && options.pipePath) || IPC_PIPE_PATH;
  try {
    if (process.platform !== 'win32' && fs.existsSync(pipePath)) {
      try { fs.unlinkSync(pipePath); } catch (_) {}
    }

    const activeSockets = new Set();
    const ipcServer = net.createServer((socket) => {
      activeSockets.add(socket);
      socket.on('close', () => activeSockets.delete(socket));
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.includes('\n')) {
          const line = buffer.trim();
          try {
            const req = JSON.parse(line);
            const res = handleIpcDispatch(req);
            socket.write(JSON.stringify(res) + '\n');
          } catch (err) {
            socket.write(JSON.stringify({ fallback: true, error: err.message }) + '\n');
          }
        }
      });
      socket.on('error', () => {});
    });

    ipcServer.on('error', () => {
      // Silently ignore pipe binding collisions to preserve stdio MCP server
    });

    ipcServer.listen(pipePath);

    const cleanup = () => {
      for (const s of activeSockets) {
        try { s.destroy(); } catch (_) {}
      }
      activeSockets.clear();
      try { ipcServer.close(); } catch (_) {}
      if (process.platform !== 'win32' && fs.existsSync(pipePath)) {
        try { fs.unlinkSync(pipePath); } catch (_) {}
      }
    };
    cleanupIpcServer = cleanup;
    process.on('exit', cleanup);
    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);
    return { ipcServer, cleanup };
  } catch (_) {
    return null;
  }
}

if (require.main === module) {
  startIpcServer();
}

module.exports = {
  TOOLS,
  FACADE_TOOLS,
  SERVER_INFO,
  resolveGovernanceProfile,
  getToolsForProfile,
  handleToolCall,
  startIpcServer
};
