# planning-guard Protocol (v7.0.0 / RFC-002 + RFC-003 Unified CQRS)

Enforces two-stage planning, physical execution gates, in-process session health/handoffs/cockpit, dry-run checks, and SQLite `plans.db` v8 across lanes.

## 1. Stage-1 Lock, 9 CQRS Tools & `--profile=session`

Default gate: `STAGE_1_DISCUSSION` (locked). Never edit source files before `planning_approve_execution` (`go`, `go <N>`, `go all`, `sprint`, `proceed`) or verified `fast_path` (`db_error_log` or `quick_fix`).

Eager (`alwaysLoad`, total <=5500B):
- `planning_get_status`: Gate state, progress, verifier, waves, defects, and fused health (`health_only`, `desk_mode: "advisory"`, `resume: true`, V3 clean `[SG2]`).
- `planning_cplan` (<=1800B): Locks `steps` JSON or `plan_path` into `plans.db` (`action`: `lock`, `propose_tradeoffs`, `request_approval`, `reset`).
- `planning_approve_execution`: Unlocks Stage 2 or validated `fast_path`.
- `planning_step_complete`: Tree-hash delta check, `auto_verify` HMAC receipt, hygiene checks, V1 auto-handoffs, and Goal Auto-Lock.

Lazy (on demand):
- `planning_get_step`: Compact ANIR step micro-payload from `plans.db`.
- `planning_step_control`: `amend`, `fail`, `rollback`, `safe_write`, `reset`.
- `planning_archive`: Archives, collections, browser plans, metrics, prune, lane release.
- `planning_session`: `export`, `resume`, `lineage`, `reanchor`.
- `planning_cockpit`: SEP-1865 live session & planning UI (`open`, `refresh`).

`--profile=session` exposes 3 tools (1 eager <=650B health/resume + lazy `planning_session`, `planning_cockpit`) and skips the Stage-1 host hook.

23 `TOOL_HANDLERS` = 9 primary + 7 planning compat (`planning_propose_tradeoffs`, `planning_request_approval`, `planning_amend_step`, `planning_step_fail`, `planning_step_rollback`, `planning_safe_write_file`, `planning_reset_discussion`) + 7 session compat (`session_get_health`, `session_export_state`, `session_resume_state`, `session_inspect_lineage`, `session_reanchor_constraints`, `session_open_cockpit`, `session_refresh_cockpit`).

## 2. Workflow Phases & Model Routing

- Stage 1 (`cplan`, `xplan`): `Gemini 4 Neon (High)` or `Gemini Carbon (High/Medium)`. Never Helium or Flash.
- Recon: Use synchronous MCP tools (`workbench_find_files`, `workbench_fast_search`, `workbench_get_symbol_body`). Never spawn Stage-1 Flash research subagents or inherit clones.
- Stage 2: `Gemini Helium (High)`, `Gemini Helium (Extra)`, or `Gemini 4 Neon (High)`.
- Context radar: `/migrate` before compaction (`150 KB` warn, `210 KB` ceiling); pass `lane`.

## 3. Dry-Run & Sprint Contract

- Structured `steps` pass regex-free checks via `pg_structured_plan.js` (<=3 code files/step, path containment, unique anchors, `vm.Script`/`JSON.parse`, collision/existence, hygiene, verify firewalls, Kahn DAG cycles).
- Mid-sprint limit: <=3 structural amendments and +3 files.
- Hygiene: 7-bit ASCII, LF, no BOM, no em-dash, British English, zero empty catches.

## 4. SQLite `plans.db` v8, Auto-Handoffs & Receipts

- Single source of truth: `plans.db` (WAL, v8, strict tables, FKs ON); siblings use `plans_db_contract.openPlansDbReadOnly`.
- V1 boundary handoffs (`CPLAN_LOCKED`, `GOAL_ACHIEVED`, `PAUSE_SPRINT_NOW`, `CROSS_FAMILY_PAUSE`, `STEP_RATCHET`) auto-stage fail-open into `plans.db` v8 with `[HANDOFF_STAGED]`.
- Completed steps require HMAC-signed receipts bound to the tree hash. Never run `svn commit` or sync gists without explicit operator instruction.
