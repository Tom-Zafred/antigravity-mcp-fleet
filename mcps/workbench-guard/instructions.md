# Workbench Guard: Protocol Instructions (RFC-001 v1.12.0)
Pure Node.js stdio MCP server (zero external npm dependencies, British English `en-GB`).

## 1. Core Exploration & Editing Rules
- **Anti-Bloat:** Call `workbench_extract_signatures` before reading large files (`>1000` lines), and use `workbench_fast_search` (`rg`) / `workbench_find_files` (`fd`) with `compact: true` for discovery.
- **Surgical Edits:** Use `workbench_get_symbol_body` + `workbench_replace_symbol_body` (native `node:vm` syntax check, CRLF/LF & UTF-8 BOM preservation). Run `workbench_analyze_impact` before renaming shared symbols (`workbench_refactor_symbol`).
- **Token-Lean Testing:** `workbench_run_tests` defaults `compact_pass: true` (2-line ANIR PASS receipt; full output on failure or `verbose: true`), enforcing 30s timeouts and salted HMAC v2 receipts in `~/.gemini/antigravity/spine/execution_receipts.json`.

## 2. Tool Inventory (27 Tools)
- **Codebase Studio:** `workbench_extract_signatures`, `workbench_get_symbol_body`, `workbench_replace_symbol_body`, `workbench_analyze_impact`, `workbench_refactor_symbol`, `workbench_find_duplicates`, `workbench_inspect_changes`, `workbench_map_dependencies`, `workbench_run_tests`.
- **Search & Discovery:** `workbench_fast_search` (Eager), `workbench_find_files`.
- **Toolchain & Hygiene:** `workbench_workspace_doctor`, `workbench_ensure_tool`, `workbench_check_tool_updates`, `workbench_prune_conversations`, `workbench_restore_conversation`.
- **Verification & Build Gates:** `workbench_verify_compiler_gate`, `workbench_verify_ast_lint`, `workbench_asset_minimiser` (`preserve_bom`, `eol`), `workbench_archive_packer`, `workbench_verify_pre_commit_gate` (`diff_only: true` default), `workbench_xplan_audit` (1-call post-sprint diff/hygiene/plan-parity audit enforcing full-file `.md` U+2014 em-dash and `SINGLE_BOM` hygiene across BOM and non-BOM repos while keeping `.md` exempt from `MISSING_BOM`; supports read-only `{ readOnly: true }` `plans.db` WAL `sprint_manifests`/`wave_manifests`/`receipts` hydration with zero WAL side effects alongside explicit JSON manifests; auto-resolves the matching or latest `wave_manifests` entry when `sprint_manifests` is absent, and separates prior-wave unversioned files into non-blocking `PRIOR_WAVE_UNVERSIONED` while still blocking current-wave stray `UNVERSIONED_NESTED` and backup/debris files).
- **Telemetry & Encyclopaedia:** `workbench_audit_delegation`, `workbench_prompt_telemetry`, `workbench_encyclopedia_query`, `workbench_encyclopedia_learn`, `workbench_encyclopedia_gaps`.

## 3. Truth Attestation & Pre-Commit Invariants
- SHA-256 content tree hashing (`<=10 MB` files) invalidates stale receipts immediately on any edit.
- Anti-falsification blocks weakened assertions, skipped tests, silent empty catches, vacuous test commands (`exit 0`/`true`/`echo`), and `SYNTAX_ONLY` overwrites of failing receipts.
- `workbench_verify_pre_commit_gate` verifies live MCP server binaries match repository source files byte-for-byte.
