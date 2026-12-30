# Governance Guard: Protocol Instructions & User Manual

## Overview
`governance-guard` (RFC-004) is the authoritative enterprise governance engine for cross-workspace rule orchestration, pre-commit validation, machine ANIR compilation, Turn-1 autonomous intake, and 1-click rollback.

## Available Slash Commands & Shortcuts (/gov)

### Operator Help & Setup
- `/gov`: Open interactive studio dashboard
- `/gov ?` | `/gov?` | `/gov help`: Display interactive operator manual & help playbook
- `/gov w` | `/gov wizard`: Launch 3-step interactive onboarding wizard

### Workspace & Repository Operations
- `/gov 1` | `/gov status`: Inspect workspace and vault state (`--gate` for sub-2ms pre-commit check, `--transcript` / `--verbose` for Pure-Google Neon/Hydrogen model compliance sentry)
- `/gov 2 [family]` | `/gov explain`: Decompile machine ANIR rules into British English prose
- `/gov 3 <path> <family>` | `/gov enrol`: Link an existing workspace directory to a family
- `/gov 4 <path> <family>` | `/gov cworkspace`: Initialise brand-new workspace under a family
- `/gov 5 [workspace]` | `/gov rollback`: 1-Click nuclear restore to pre-migration state
- `/gov 13 [family]` | `/gov switch`: Reassign workspace to another family with automated pre-switch backup
- `/gov 16 [workspace]` | `/gov heal`: Autonomous watchdog & self-healing to restore severed physical hardlinks

### Family & Rule Governance
- `/gov 6 <name> [mode]` | `/gov cfamily`: Scaffold new governance family (`machine` ANIR or `human` prose)
- `/gov 7 <family> "<rule>"`: Propose rule (run dual-pass pre-commit validation gate & sentinel)
- `/gov 8 [family] <rule|--file>`: Atomically commit and broadcast rule (Tier 1: Family default, Tier 2: `--global`, Tier 3: `--local`)
- `/gov 9 [--yes]`: Onboard: Auto-discover workspaces & scaffold family tree
- `/gov 10 [--preview]`: Clean Start: Compile instruction configs to machine-readable ANIR (75% token reduction)
- `/gov 11` | `/gov revoke`: Revoke active rule with automatic clean recompilation (`--tag=...`, `--expired`)
- `/gov 12` | `/gov edit`: Edit active rule with smart self-exclusion validation and clean recompilation
- `/gov 14 [family]` | `/gov delfam`: Safely delete empty family (strictly blocked if workspaces are attached)
- `/gov 15 [family] [title]` | `/gov famrename`: Rename family display title (slug and vault directory remain 100% invariant)
- `/gov 17 [--heal]` | `/gov audit`: 3-Tier hierarchy audit, cross-tier token leak analysis & cascade de-duplication
- `/gov 0` | `/gov uninstall`: Intelligent Two-Phase Teardown (Hybrid Merge vs 1:1, Atomic Purge vs Portable Archive)

## 3-Tier Rule Scoping Hierarchy (/gov 8)
1. **Tier 1 (Family - Default)**: Commits to the vault ruleset of the active family, automatically synchronising across all sibling repositories.
   - Syntax: `/gov 8 Strictly use Pure Vanilla JavaScript`
2. **Tier 2 (Global)**: Enforces universally across all current and future projects via `~/.gemini/GEMINI.md`.
   - Syntax: `/gov 8 --global Strictly adhere to British English spelling`
3. **Tier 3 (Local)**: Confines instruction strictly to the current workspace via `.gemini-instructions.md`.
   - Syntax: `/gov 8 --local Custom isolated local project testing invariant`

## Turn-1 Autonomous Governance Intake Gate
When an agent session begins with an attached workspace folder, the agent must check if the workspace is enrolled in the Governance Vault.
- If **unregistered**: The agent must trigger the Turn-1 Governance Intake Gate, evaluating folder contents and the operator's Turn 1 prompt text (dual-signal heuristic) to propose a best-fit family.
- Present the 4-choice human sovereignty palette:
  - `[1] Accept proposed family`
  - `[2] Select existing family`
  - `[3] Scaffold new family`
  - `[4] Leave unmanaged (sandbox)`
- Once chosen, record in `registry.json` so intake never interrupts again.
- If **folderless chat** or **already registered / unmanaged**: Zero governance intervention.

## Defensive Engineering & Fail-Safe Guarantees
1. **Misrouted Directive Sentinel**: Automatically catches domain vs family mismatches (e.g. database schema rules targeted at marketing portals) and prompts 1-click re-routing to `enterprise-core`.
2. **Fuzzy Typo Tolerator**: Employs zero-dependency Levenshtein matching on actions (`/gov statsu` -> `status`) and family slugs (`enterpise-core` -> `enterprise-core`).
3. **`.gitignore` Collision Guard**: Ensures `.gitignore` exclusions (`*.md`) do not silently swallow governance rules, auto-appending `!AGENTS.md`.
4. **Nuclear Safety Net**: Automatically creates a gzip snapshot in `~/.gemini/antigravity/` prior to any teardown, with a prominent notification banner.

## Operational Guidelines for AI Assistants
1. **Rule Additions**: When proposing or adding architectural rules, use `governance_propose_rule` or `/gov 7` to verify redundancy and conflict against existing family invariants.
2. **Rule Modifications & Revocations**: Never manually delete lines from `.anir.md` files. Always use `governance_edit_rule` (`/gov 12`) or `governance_revoke_rule` (`/gov 11`) so AST nodes are filtered and cleanly recompiled without syntax corruption or ghost phase headers.
3. **Clean Start Awareness**: Active workspaces use machine ANIR bytecode (`[PHASE:...]`, `[GATE:...]`). Respect compiled directives as hard constraints.
4. **Defensive Operations**: Respect defensive confirmation gates (`[y/N]`) on `/gov switch`, `/gov delfam`, and `/gov famrename`.
5. **Upward Global Inheritance Gate**: Proposing rules that already exist in `~/.gemini/GEMINI.md` is automatically blocked at Pass 0. Avoid proposing local duplicates of global invariants.
6. **Downward Cascade De-Duplication**: Committing rules to global scope (`/gov 8 --global`) automatically cascades downwards across all family vaults to prune redundant shadowed rules.
7. **3-Tier Hierarchy Auditing**: Use `governance_audit_hierarchy` or `/gov 17 [--heal]` to detect cross-tier token leakage, expired TTL entries, and severed physical hardlinks with optional 1-call remediation.

## Native Model Context Protocol (MCP) Tool Specifications (22 Tools)
1. `governance_inspect_workspace`: Authenticates family membership, verifies signature heuristics, and checks hard-link integrity.
2. `governance_propose_rule`: Executes the Pre-Commit Dual-Pass Gate (redundancy + conflict audit) before modifying disk.
3. `governance_commit_rule`: Atomically commits rule to family, global, or local scope; cascades downward de-duplication.
4. `governance_explain`: Decompiles machine ANIR bytecode into structured human-readable British English prose.
5. `governance_create_family`: Provisions a new governance family with semantic slug sanitisation.
6. `governance_init_workspace`: Initialises a brand-new project directory and links it to a family in one atomic step.
7. `governance_enrol_workspace`: Provisions atomic backup snapshot and establishes physical NTFS/POSIX hard link.
8. `governance_rollback`: 1-Click nuclear rollback: severs hard links and restores historical files bit-for-bit.
9. `governance_discover_workspaces`: Discovers all active workspaces across chat sessions and local workspace directories.
10. `governance_onboard_hierarchy`: Auto-discovers workspaces, clusters into families, and executes batch linking.
11. `governance_revoke_rule`: Revokes an active rule, prunes AST nodes, and cleanly recompiles without orphan phase headers.
12. `governance_edit_rule`: Edits a rule in-place with smart self-exclusion validation, eliminating false self-conflicts.
13. `governance_switch_family`: Reassigns workspace to another family with automated pre-switch backup and re-linking.
14. `governance_delete_family`: Safely deletes an empty governance family with anti-orphan protection.
15. `governance_rename_family_display`: Renames a family display title and description with slug and vault directory invariance.
16. `governance_set_unmanaged`: Explicitly marks a workspace as an unmanaged sandbox, suppressing Turn-1 intake prompts.
17. `governance_heal_link`: Detects decoupled or severed hardlinks and atomically re-links to vault rules.
18. `governance_simulate_rule`: Simulates rule commit and generates unified diff preview without modifying disk.
19. `governance_audit_hierarchy`: Exhaustively audits 3-tier hierarchy, detects shadowed global rules, expired TTL entries, and auto-prunes redundancies.
20. `governance_filter_rules`: Filters active rules for a workspace/family by phase, domain, or candidate file paths for token-compact agent context injection.
21. `governance_verify_action`: Audits a proposed agent action, shell command, or touched files against active estate rules prior to execution.
22. `governance_upgrade_family_mode`: Upgrades a family rules file from Human Prose (rules.md) to Machine-Optimised ANIR (rules.anir) and re-synchronises enrolled workspaces.

### v1.8.0 Compact Telemetry, SVN Worktree Lock, RFC-003 v7.0.0 Model Routing & Clean IPC Pipe Exit
- **Compact Response Contract**: Tool responses default to single-line JSON and `[GOV|...]` ANIR bytecode; pass `verbose: true` to expand human-readable metadata (`availableFamilies`, `legalAttribution`, full pretty-printed JSON).
- **RFC-003 v7.0.0 Neon / Carbon (H/M) / Helium Model Sentry & SVN Worktree Lock**: `governance_inspect_workspace`, `governance_verify_action`, `governance_commit_rule`, and `/gov status --transcript` validate active transcripts against **Neon (`High` / `XHigh`)** and **Carbon (`High` / `Medium`)** Stage 1 planning and **Helium (`High` / `Extra`) + Neon (`High`)** Stage 2 execution routing while blocking `Carbon (Low)`, `Hydrogen`, `Claude Opus`, `Claude Sonnet`, `Flash`, `Argon`, `Pro`, `Ultra`, and `Neon`/`Helium` `(Low)`/`(Medium)` tiers (`BLOCKED_BY_RETIRED_OR_WEAK_MODEL`), align compiled `compressPlanningGuardInvariants` with `RFC-003 v7.0.0` (Stage 1 synchronous MCP reconnaissance + Stage 2 `Model: "inherit"` / `TypeName: "browser"` `Model: "flash"`), and block `swarm` / non-`inherit` worktree calls (`share` / `branch`) inside `.svn`-only repositories (`BLOCKED_BY_SVN_WORKTREE_INCOMPATIBILITY`).
- **Named-Pipe Zombie Prevention (`v1.7.1`)**: `rl.on('close')` tears down active IPC client sockets, closes `ipcServer`, removes `server.pid`, and exits `0` immediately upon `language_server` stdio EOF so subsequent sessions rebind `\\.\pipe\antigravity-gov` cleanly.
