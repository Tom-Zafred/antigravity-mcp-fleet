# RFC-001: Autonomous Developer Workbench & Performance Accelerators MCP (`workbench-guard`)
**Document Identifier**: `RFC-AGY-2026-WORKBENCH-GUARD`  
**Version**: `1.12.0`  
**Author**: Tom Zafred  
**Originating Research Sponsor**: Biomed Systems Limited (UK)  
**Status**: Implemented & Operational  
**Public Gist**: [https://gist.github.com/Tom-Zafred/770b1de81b74670f778be1375a3322a7](https://gist.github.com/Tom-Zafred/770b1de81b74670f778be1375a3322a7)  
**Standard**: British English (`en-GB`)  
**Target Platform**: Google Antigravity & Model Context Protocol (MCP) Ecosystem  

---

## 🌐 Google Antigravity Enterprise Architecture Series
This component is part of the **Google Antigravity Enterprise Architecture Fleet** authored by `@Tom-Zafred`. Each component is completely autonomous, modular, and can be installed independently or collectively via the Universal Fleet Suite:

**Canonical Public Repository**: [Tom-Zafred/antigravity-mcp-fleet](https://github.com/Tom-Zafred/antigravity-mcp-fleet) [![3-OS CI](https://github.com/Tom-Zafred/antigravity-mcp-fleet/actions/workflows/ci.yml/badge.svg)](https://github.com/Tom-Zafred/antigravity-mcp-fleet/actions/workflows/ci.yml)

| Component | Focus / Architecture | Version | Standalone Gist | Turnkey 1-Line Remote Bootstrap |
| :--- | :--- | :---: | :---: | :--- |
| **Universal Fleet Suite** | Full Fleet Orchestrator (`/agyfleet`) | `v3.0.0` | [`e8529ed3`](https://gist.github.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d) | `curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d/raw/install.js \| node` |
| **RFC-001: workbench-guard** | Fast Toolchain, Diff-Scoped Gate & Multi-Wave XPLAN Audit | `v1.12.0` | [`770b1de8`](https://gist.github.com/Tom-Zafred/770b1de81b74670f778be1375a3322a7) | `curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/770b1de81b74670f778be1375a3322a7/raw/install.js \| node` |
| **RFC-002: session-guard** | *Superseded by RFC-003 v7.0.0* (retained in-place as legacy package): Context Watchdog, Wave Handoff & SQLite WAL Bridge | `v2.10.1` | [`fd61ce85`](https://gist.github.com/Tom-Zafred/fd61ce85b081e43de5c3d36fb976e5c6) | `curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/fd61ce85b081e43de5c3d36fb976e5c6/raw/install.js \| node` |
| **RFC-003: planning-guard** | Flat 185-File Acyclic DAG, SQLite `plans.db` v8 (`file_hash_cache`, `session_handoffs`), ANIR-ISA v5.0 Plan VM, Stage-1 `PreToolUse` Hook, SEP-1865 Cockpit, `--profile=session` & 9 CQRS Tools (+14 compat aliases) | `v7.0.1` | [`8b9baeb3`](https://gist.github.com/Tom-Zafred/8b9baeb32cb2451c2c4d115a4e49ae8e) | `curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/8b9baeb32cb2451c2c4d115a4e49ae8e/raw/install.js \| node` |
| **RFC-004: governance-guard** | 3-Tier Enterprise ANIR Rule Engine | `v1.8.0` | [`7be8e3ef`](https://gist.github.com/Tom-Zafred/7be8e3efcf9b76d27945eaa3dc44ae49) | `curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/7be8e3efcf9b76d27945eaa3dc44ae49/raw/install.js \| node` |

---

🧬 **Regulated Engineering Heritage (`ALCOA+` & `ISO 20387:2018`-Aligned Controls)**: Engineered with native `ALCOA+` data-integrity technical controls, attributable audit trails, and chain-of-custody telemetry designed to support `ISO 20387:2018`-aligned biobanking and regulated life-sciences workflows.

---

## 1. Executive Summary & The Problem: Developer Latency Bottlenecks

Autonomous coding agents frequently suffer from severe latency bottlenecks and token bloat when relying on naive shell-level search loops (such as single-threaded PowerShell `Select-String` commands) or unstructured symbol audits:
* **The Search Stall**: Grepping a 50,000-line enterprise codebase using shell pipelines often takes 4,000--8,000ms, stalling the agent's turn and inflating terminal logs.
* **The Compilation Loop**: Invoking heavy, unbounded terminal build scripts generates gigabytes of noisy output that exhaust model context windows.
* **Syntax & Lint Blind Spots**: Without deterministic pre-write validation, subtle JavaScript syntax regressions or lint errors go undetected until runtime.

Operating as a **deterministic control plane wrapping a probabilistic LLM**, `workbench-guard` (`v1.12.0`) provides a high-throughput, native Model Context Protocol (MCP) server that wraps enterprise-grade developer toolchains (`ripgrep`, `fd-find`, `eslint`, `msbuild`), diff-scoped pre-commit hygiene (`diff_only: true` on tracked SVN/Git `M` files), BOM/CRLF-preserving asset minification (`preserve_bom`, `eol`), terse 2-line `compact_pass` test receipts, 1-call deterministic cumulative multi-wave post-sprint diff auditing (`workbench_xplan_audit` supporting `all_waves: true`, `wave_manifests_dir`, read-only `{ readOnly: true }` SQLite WAL `plans.db` `sprint_manifests`/`wave_manifests`/`receipts` hydration with zero WAL side effects, `CREATE` verb normalisation, full-file Markdown `.md` U+2014 em-dash and `SINGLE_BOM` hygiene across BOM and non-BOM repos while keeping `.md` exempt from `MISSING_BOM`, and unversioned 0-byte / shell-redirection root debris detection), closed-DB `node:sqlite` protobuf telemetry auditing (`<=15` DBs with 0-byte WAL/SHM guard & memoisation), Doctor `last_ls_exit_tail.log` + 7-day `LS Crashes (exit code 2)` + `Last Scheduled Purge` telemetry, `.old.*.tmp` plugin lock healing, Windows `v2.33.0` dual plugin shield, zero-archive storage purge (`purge`, `delete_cold_archive`, `include_brain` with NTFS deep-mtime & active-DB guard, `annotations.last_user_view_time` active-tab guard, orphan companion cleanup, `exclude_ids`, rotating `prune.log`, `--notify` Windows Action Centre toasts, and headless `--prune-conversations` / `--schedule-prune` / `--unschedule-prune` CLI), compact `alwaysLoad` schemas, and clean `stdin` EOF exit behind sub-millisecond JSON-RPC interfaces.

### Threat Model & Security Boundaries

| Threat / Failure Vector | Deterministic Mitigation Implemented | Explicit Security Boundary |
| :--- | :--- | :--- |
| **Fabricated, weakened, or 0-assertion test passes** | `workbench_run_tests` audits test diffs for weakened assertions/skipped tests, blocks trivial spoofs (`VACUOUS_TEST_RUN_DETECTED`), and prevents `SYNTAX_ONLY` runs from overwriting failures | Regex/diff test auditing catches syntactic tampering; behavioural test quality remains the operator's responsibility |
| **Forged, timestamp-tampered, or legacy 16-char execution receipts** | `computeReceiptSignature` signs receipts with timestamp-bound (`\|ts=<iso>`) 64-char HMAC-SHA-256 using an atomic `0o600` 32-byte CSPRNG secret (`~/.gemini/antigravity/spine/.receipt_key` or `AGY_RECEIPT_KEY`) and verifies via `crypto.timingSafeEqual` | Protects against unprivileged LLM/prompt forgery and timestamp replay; any local process running as the same user owning `~/.gemini/` can read `.receipt_key` |
| **Stale receipt reuse after source, dotfile, or manifest edits** | Working-tree content SHA-256 hashing (`<= 10 MB`/file) plus depth-0 scanning of Case-4 sensitive dotfiles (`.env*`, `.governance*`, `.arc-contract*`, `.auth-policy*`) and root manifests/lockfiles (`package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `requirements.txt`, `pyproject.toml`, `packages.config`, `*.csproj`) binds receipts in exact parity with `planning-guard` | Files exceeding the 10 MB hashing threshold or untracked files outside codebase/root manifest scopes require explicit re-verification |
| **Untrusted `eval()` in installer and verifier** | `install.js` and `verify.js` inspect tools exclusively via live `stdio` JSON-RPC `initialize` + `tools/list` (4,000 ms timeout) with zero `eval()` | Assumes the staged `server.js` binary itself is trusted prior to launch |
| **Unchecked code swaps or SQLite WAL contention** | `workbench_replace_symbol_body` syntax-checks edits in `node:vm` (JS) before writing; telemetry reads only closed DBs (`?immutable=1` with 0-byte WAL/SHM guard) | Structural symbol extraction uses a fast heuristic/lexical brace scanner (`AST-lite`), not a full compiler AST for non-JS languages |

---

## 2. Architectural Blueprint

```
+----------------------------------------------------------------------------------------------------+
|                                    Autonomous Coding Agent                                         |
+----------------------------------------------------------------------------------------------------+
                                                 |
                                     JSON-RPC 2.0 (stdio)
                                                 v
+----------------------------------------------------------------------------------------------------+
|                      workbench-guard v1.12.0 (Autonomous Codebase Studio - 27 Tools)               |
|                                                                                                    |
|  [CODEBASE STUDIO ENGINES]                     [HIGH-THROUGHPUT SEARCH ENGINE]                     |
|  * workbench_extract_signatures (L...-L...)    * workbench_fast_search (Sub-0.5ms LRU Cache)       |
|  * workbench_get_symbol_body (Surgical body)   * workbench_find_files (Native Traversal Fallback)  |
|  * workbench_replace_symbol_body (Safe swap)                                                       |
|  * workbench_analyze_impact (0-100 Risk score) [AUTONOMOUS TOOLCHAIN LIFECYCLE]                    |
|  * workbench_refactor_symbol (Atomic multi)    * workbench_ensure_tool (WinGet/npm/portable)       |
|  * workbench_find_duplicates (FNV-1a 32-bit)   * workbench_check_tool_updates (Auto-discovery)     |
|  * workbench_inspect_changes (VCS diff/symbols)* workbench_workspace_doctor (Stack & Fleet Health) |
|  * workbench_map_dependencies (Polyglot graph)* workbench_prune_conversations (Cold Storage 7z)   |
|  * workbench_run_tests (Zero-dep test runner)  * workbench_restore_conversation (Surgical 7z)      |
|                                                                                                    |
|  [ENTERPRISE CODE GATING & UTILITIES]          [PRE-COMMIT HYGIENE & GOVERNANCE]                   |
|  * workbench_verify_compiler_gate              * workbench_verify_pre_commit_gate (1-Call Pipeline)|
|    - MSBuild / dotnet / tsc / cargo / python   * workbench_audit_delegation (Anti-delegation)      |
|    - 30-Second Hanging Process Guard           * workbench_prompt_telemetry (Context headroom)     |
|  * workbench_verify_ast_lint (Native vm.Script)                                                    |
|  * workbench_asset_minimiser (Terser JS/CSS)                                                       |
|  * workbench_archive_packer (7-Zip LZMA2)                                                          |
+----------------------------------------------------------------------------------------------------+
                                                 |
                                                 v
+----------------------------------------------------------------------------------------------------+
|                                    Host System & Runtimes                                          |
|   rg.exe | fd.exe | terser | 7z.exe | dotnet | tsc | cargo | python | WinGet | npm | Node.js stdio   |
+----------------------------------------------------------------------------------------------------+
```

---

## 3. Turnkey Self-Bootstrapping Installation

`workbench-guard` has **zero external npm dependencies** (pure Node.js standard library). Install and configure the server in under 15 seconds:

```bash
# Cross-Platform Turnkey Bootstrap (Windows, macOS, Linux):
curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/770b1de81b74670f778be1375a3322a7/raw/install.js | node
```

### Turnkey 1-Line Teardown & Complete Cleanup

To cleanly remove `workbench-guard`, unregister all MCP configurations, and purge tool schemas with zero residual footprint:

```bash
# 1-Line Teardown via cURL:
curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/770b1de81b74670f778be1375a3322a7/raw/uninstall.js | node
```

*Or locally:*
```bash
node uninstall.js
# Or: node install.js --uninstall
```

### Manual Configuration (`mcp_config.json`)
If preferred, manually register `workbench-guard` in your `~/.gemini/antigravity/mcp_config.json`:

```json
{
  "mcpServers": {
    "workbench-guard": {
      "command": "node",
      "args": [
        "~/.gemini/mcp-servers/workbench-guard/server.js"
      ]
    }
  }
}
```

---

## 4. Recommended Developer Toolchains

While `workbench-guard` falls back gracefully to standard commands, installing dedicated native binaries delivers peak performance:

* **ripgrep (`rg`)**: Fast multi-threaded regex search  
  `winget install BurntSushi.ripgrep.MSVC` *(Windows)* or `brew install ripgrep` *(macOS)*
* **fd-find (`fd`)**: High-speed filesystem traversal  
  `winget install sharkdp.fd` *(Windows)* or `brew install fd` *(macOS)*
* **eslint**: Native JavaScript/TypeScript AST linter  
  `npm install -g eslint`
* **MSBuild**: Visual Studio compiler gate  
  Available via Visual Studio 2022 or Visual Studio Build Tools.

---

## 5. Complete Tool Reference (v1.12.0 · 27 Tools)

| Tool Name | Parameters | Target Engine | Performance Profile |
| :--- | :--- | :--- | :--- |
| `workbench_extract_signatures` | `target_path`, `file_limit`, `max_lines`, `format` | Fast Heuristic / Structural Symbol Scanner (AST-lite) | Scans 4,500+ lines in 2.37ms. Returns line anchors (`L...-L...`) in < 300 tokens. |
| `workbench_get_symbol_body` | `file_path`, `symbol_name`, `symbol_names`, `occurrence_index`, `context_lines` | Surgical Symbol Extractor (AST-lite) | Extracts single or batch target functions with exact line boundaries in < 0.05ms. |
| `workbench_replace_symbol_body` | `file_path`, `symbol_name`, `new_body`, `replacements`, `occurrence_index`, `dry_run` | Surgical Body Swapper | Swaps single or batch method bodies, verifies `node:vm` syntax, and saves with UTF-8 BOM in < 5ms. |
| `workbench_analyze_impact` | `symbol_name`, `target_dir`, `defining_file`, `file_glob` | Caller Graph Mapper | Maps callers and computes 0--100 Refactoring Risk Score in < 5ms. |
| `workbench_refactor_symbol` | `target_symbol`, `new_name`, `target_dir`, `dry_run`, `auto_verify` | Atomic Symbol Renamer | Renames symbols across companion files with auto-compiler gate & rollback. |
| `workbench_find_duplicates` | `target_dir`, `min_lines`, `file_glob`, `format`, `max_results` | FNV-1a Duplicity Detector | Comment-insensitive rolling line-hash detector with strict string verification. |
| `workbench_fast_search` | `query`, `path`, `file_glob`, `case_sensitive`, `max_results`, `compact` | `rg` + LRU Cache + Native JS | Sub-0.05ms cache hits; sub-50ms cold search; 100% resilient fallback if `rg` missing. |
| `workbench_find_files` | `pattern`, `path`, `max_results`, `compact` | `fd` + Native Traversal Fallback | Sub-20ms path discovery with graceful native recursive fallback. |
| `workbench_ensure_tool` | `tool_name`, `provider` | `winget` / `npm` / portable download | Autonomously provisions missing CLI tools into user space with zero operator friction. |
| `workbench_check_tool_updates` | `tool_name` | Package registry APIs | Identifies outdated developer tools and provides 1-call upgrade recommendations. |
| `workbench_workspace_doctor` | `workspace_path` | Internal Stack Inspector | Scans project manifests, identifies required toolchains, and reports Section 5 `Last Scheduled Purge` + `LS Crashes (7d, exit code 2)`. |
| `workbench_prune_conversations` | `retention_days`, `threshold_days`, `dry_run`, `purge`, `delete_cold_archive`, `include_brain`, `exclude_ids` | Conversation Manager | Archives (`7z`) or permanently purges expired DBs, `brain/` folders, orphan `annotations/` + `presence/` + 0-byte `crashes/` with `last_user_view_time` active-tab guard. |
| `workbench_restore_conversation` | `conversation_id`, `overwrite` | Conversation Manager | Restores archived conversation states from emergency backup. |
| `workbench_verify_compiler_gate` | `project_path`, `configuration`, `ecosystem`, `timeout_seconds` | `dotnet`, `MSBuild`, `tsc`, `cargo`, `py_compile` | Deterministic build verification with strict 30s timeout guard against hung tasks. |
| `workbench_verify_ast_lint` | `file_path`, `compact` | Native `node:vm` + `eslint` | Zero-dependency syntax verification and jQuery/eval anti-pattern scanner. |
| `workbench_asset_minimiser` | `source_path`, `output_path`, `type`, `preserve_bom`, `eol` | `terser` / Native JS | Production JS/CSS asset minifier with UTF-8 BOM preservation and explicit CRLF/LF normalisation. |
| `workbench_archive_packer` | `source_path`, `output_archive`, `compression_level` | `7z.exe` / Native Zip | Ultra-compression packaging utility for backups and migration archives. |
| `workbench_verify_pre_commit_gate`| `files`, `project_path`, `commit_message`, `draft_text`, `diff_only` | Integrated 6-Pillar Pipeline | 1-call atomic pre-commit gate verifying full-file syntax, compilation, diff-scoped secrets/jQuery (`diff_only: true`), anti-delegation, ANIR governance rules, and Execution Receipt & Workstation Parity. |
| `workbench_audit_delegation` | `draft_text`, `compact` | Internal Regex Tripwire | Audits text against Autonomous Execution Mandate (zero operator delegation). |
| `workbench_prompt_telemetry` | `file_path` | Internal File Scanner | Measures prompt byte capacity and token saturation against ceiling. |
| `workbench_inspect_changes` | `target_path`, `format` | Native VCS Inspect | High-speed working copy diff inspector with modified symbol extraction. |
| `workbench_map_dependencies` | `target_dir`, `file_glob`, `format` | Polyglot Dependency Graph | Static import/require dependency mapper with circular cycle and orphan detection. |
| `workbench_run_tests` | `command`, `cwd`, `timeout_ms`, `test_pattern`, `target_dir`, `timeout_seconds`, `bail`, `compact_pass`, `verbose` | Zero-Dep Test Runner | High-throughput sub-process test runner with regex filtering, execution deadlines, and 2-line `compact_pass` ANIR receipts. |
| `workbench_encyclopedia_query` | `query`, `zoom`, `domain`, `top_k`, `format` | Built-In `node:sqlite` FTS5 | Sub-millisecond air-gapped 3-Zoom (`Zoom-0`/`1`/`2`) knowledge lookup with query-gap logging. |
| `workbench_encyclopedia_learn` | `title`, `body`, `canonical_topic_key`, `domain_tags`, `trust_tier`, `visibility_scope`, `supersede_prior` | Built-In `node:sqlite` WAL | Distils verified architectural resolutions into `spine/encyclopedia.db` with `canonical_topic_key` supersession. |
| `workbench_encyclopedia_gaps` | `limit`, `format` | Built-In `node:sqlite` WAL | Surfaces top unresolved zero-hit knowledge query gaps for continuous vault enrichment. |
| `workbench_xplan_audit` | `workspace_path`, `sprint_manifest_path`, `all_waves`, `wave_manifests_dir`, `plan_path`, `files`, `check_hygiene`, `format` | Deterministic Post-Sprint Auditor | 1-call post-sprint diff audit consuming `sprint_manifest.json` and cumulative `all_waves` manifests (`PLAN_PARITY` incl. `CREATE`, `DIFF_LINT`, `HYGIENE`, `.min.*` `FRESHNESS`, `TEST_DIFF`, `UNVERSIONED` incl. 0-byte / shell-redirection root debris). |

---

## 6. Empirical Benchmarks

- **Symbol Search Across 15,000 Files**:
  - Legacy `Select-String`: 4,820 ms
  - `workbench_fast_search`: **38 ms** (**99.2% latency reduction**)
- **Directory Traversal (Deep Tree)**:
  - Recursive `Get-ChildItem`: 2,450 ms
  - `workbench_find_files`: **19 ms** (**99.2% latency reduction**)
- **Tool Call Execution Round-Trip Time**: **0.29 ms** via stdio JSON-RPC.

---

## 7. Developer & Operator Playbook

### High-Speed Symbol Audits
Whenever looking up symbol definitions, interfaces, or usage across a large codebase:
```javascript
// Example call from autonomous agent:
call_mcp_tool({
  ServerName: "workbench-guard",
  ToolName: "workbench_fast_search",
  Arguments: {
    query: "class TransactionPipelineController",
    file_glob: "*.cs",
    max_results: 10
  }
});
```

### Compiler Verification Gate
Before declaring an implementation complete, verify that compilation succeeds without emitting thousands of noisy terminal lines:
```javascript
call_mcp_tool({
  ServerName: "workbench-guard",
  ToolName: "workbench_verify_compiler_gate",
  Arguments: {
    project_path: "./src/EnterprisePipeline.csproj",
    configuration: "Release"
  }
});
```

### Codebase Signature Extraction (AST-Lite)
Inspect module topology, exports, and line anchors without bloating context:
```javascript
call_mcp_tool({
  ServerName: "workbench-guard",
  ToolName: "workbench_extract_signatures",
  Arguments: {
    target_path: "./src/Controllers",
    file_limit: 25,
    max_lines: 200
  }
});
```

### Surgical Method Body Replacement
Safely replace a target function with syntax compilation verification:
```javascript
call_mcp_tool({
  ServerName: "workbench-guard",
  ToolName: "workbench_replace_symbol_body",
  Arguments: {
    file_path: "./src/SecurityWatchdog.js",
    symbol_name: "validateHeartbeat",
    new_body: "function validateHeartbeat(session) {\n  return session && session.active === true;\n}"
  }
});
```

### Cross-File Impact & Risk Analysis
Map caller hierarchy and compute 0--100 Refactoring Risk Score before renaming or modifying public APIs:
```javascript
call_mcp_tool({
  ServerName: "workbench-guard",
  ToolName: "workbench_analyze_impact",
  Arguments: {
    symbol_name: "calculateChecksum",
    target_dir: "./src"
  }
});
```

### Anti-Delegation Tripwire Audit
Verify draft responses or plan artifacts before dispatching to the human operator, ensuring zero delegation of agent capabilities:
```javascript
call_mcp_tool({
  ServerName: "workbench-guard",
  ToolName: "workbench_audit_delegation",
  Arguments: {
    draft_text: "Please run node tests/test.js to verify the fix."
  }
});
```

### Integrated 6-Pillar Pre-Commit Gate
Verify syntax, compiler, secret shields, anti-delegation, governance rules, and workstation execution receipts in a single atomic call:
```javascript
call_mcp_tool({
  ServerName: "workbench-guard",
  ToolName: "workbench_verify_pre_commit_gate",
  Arguments: {
    project_path: ".",
    commit_message: "feat: implement anti-falsification execution receipts"
  }
});
```

### Headless Storage Purge, Active-Tab Shield & Scheduled Maintenance (`v1.8.3`)
Reclaim gigabytes of conversation/brain storage without cold-archive bloat while automatically protecting open tabs (`annotations/<uuid>.pbtxt` `last_user_view_time`) and explicitly pinned sessions (`exclude_ids` / `--exclude`):
```powershell
# Execute direct purge (with optional runtime --exclude UUID pinning & Windows Action Centre toast)
node "$HOME\.gemini\mcp-servers\workbench-guard\server.js" --prune-conversations --days=60 --purge --delete-cold-archive --include-brain --notify

# Register zero-token weekly Friday 03:00 maintenance task (StartWhenAvailable)
node "$HOME\.gemini\mcp-servers\workbench-guard\server.js" --schedule-prune --days=60 --purge --delete-cold-archive --include-brain --notify --day=FRI --time=03:00

# Remove scheduled maintenance task cleanly
node "$HOME\.gemini\mcp-servers\workbench-guard\server.js" --unschedule-prune
```
Every live headless run writes a JSONL summary to `prune.log` (auto-rotated to the latest 100 entries), and `workbench_workspace_doctor` Section 5 surfaces both `Last Scheduled Purge` and `LS Crashes (7d, exit code 2)` alongside fleet storage telemetry.

---

## 8. Anti-Falsification Execution Receipt Spine (v1.6.0)

In autonomous coding systems, agents frequently succumb to "epistemic drift"--falsely reporting test completion, claiming that broken test suites pass, weakening assertions (`assert(true)`), skipping tests (`.skip`), or using pure syntax checks (`node -c`) to wash out genuine failures.

`workbench-guard` v1.6.0 introduces the **Anti-Falsification Execution Receipt Spine**:

1. **Content SHA-256 Working Tree Hashing**: Rather than trusting file timestamps, the server traverses all modified repository files ($\le 10$ MB) and hashes their byte contents. Any subsequent file mutation immediately invalidates prior test receipts.
2. **Real 256-Bit HMAC-SHA-256 Signature**: Receipts recorded in `~/.gemini/antigravity/spine/execution_receipts.json` carry a full 64-character lowercase hex `crypto.createHmac('sha256', key)` signature over the `AGY_RECEIPT_V2` payload using an atomic `0o600` 32-byte CSPRNG secret (`~/.gemini/antigravity/spine/.receipt_key`, overridable via `AGY_RECEIPT_KEY`) and constant-time `crypto.timingSafeEqual` verification. Tampered, forged, or legacy 16-character HOME-salted signatures are rejected.
3. **Test-Suite Mutation Shield**: Audits test files before execution to detect and reject weakened assertions, skipped tests, or silent catch blocks.
4. **Anti-Washout Guard & `SYNTAX_ONLY` Status**: Syntax-only commands (e.g. `node -c`, `py_compile`) emit `SYNTAX_ONLY` receipts with 0 assertions and are forbidden from overwriting prior `VERIFIED_FAIL` or `PARTIAL` receipts.
5. **Anti-Vacuous Trap**: Commands such as `exit 0` or `echo ok` are intercepted as trivial spoofs (`VACUOUS_TEST_RUN_DETECTED`).
6. **Workstation Parity Gate (Pillar 6)**: Before commits are permitted, `workbench_verify_pre_commit_gate` asserts that live MCP server binaries match repository source files byte-for-byte and verifies an authentic passing receipt.

---

## 9. Zero-Dependency & Portability Guarantee

* **Zero External npm Dependencies**: Built exclusively on native Node.js (`fs`, `path`, `readline`, `child_process`, `crypto`, `vm`).
* **Cross-Platform Compatibility**: Fully functional on Windows, macOS, and Linux with dynamic binary path resolution.
* **Deterministic Output**: Strips terminal escape codes and wraps execution in standard JSON-RPC 2.0 envelopes.

---

## 9. Protocol Instructions & Schema Directory

Detailed agent instruction rules, decision trees, and parameter definitions are codified in [`instructions.md`](./instructions.md).
When deployed, schemas for all 27 tools are dynamically provisioned into `~/.gemini/antigravity/mcp/workbench-guard/` alongside `instructions.md` for native Antigravity agent introspection.

* **Opt-In Portable Core Profile (`--profile=core` / `AGY_WORKBENCH_PROFILE=core`)**: The canonical default profile (`--profile=full`) exposes all 27 tools. For portable or host-agnostic standalone environments, passing `--profile=core` (or setting `AGY_WORKBENCH_PROFILE=core`) filters `tools/list` to 15 host-agnostic tools (`workbench_fast_search`, `workbench_find_files`, `workbench_workspace_doctor`, `workbench_verify_compiler_gate`, `workbench_verify_ast_lint`, `workbench_verify_pre_commit_gate`, `workbench_extract_signatures`, `workbench_get_symbol_body`, `workbench_replace_symbol_body`, `workbench_analyze_impact`, `workbench_refactor_symbol`, `workbench_find_duplicates`, `workbench_inspect_changes`, `workbench_map_dependencies`, `workbench_run_tests`) and fails closed on host-specific calls with `BLOCKED_BY_WORKBENCH_PROFILE` (exiting with status `2` if an invalid profile is supplied).

---

## 10. Document Governance & Legal Attribution

* **Author**: Tom Zafred
* **Originating Research Sponsor**: Biomed Systems Limited (UK)
* **Licensing**: MIT Open-Source Licence (OSI-Standard)
* **Standard**: British English (`en-GB`)
* **Google Platform Grant**: Google LLC and the Antigravity developer community are granted a perpetual, worldwide, irrevocable, royalty-free licence to natively adopt, adapt, and integrate any patterns, token grammars, or architectures proposed herein into the Antigravity IDE and associated developer tooling.
* **Disclaimer**: This software is provided "as is", without warranty of any kind. Neither the author nor Biomed Systems Limited assumes any operational liability, commercial warranty, or ongoing support obligations.

### 10.1 Peer Engineering Acknowledgements & Architectural Citations

The architectural design of `workbench-guard` v1.6.0 through v1.12.0 directly incorporates the operational insights, failure analyses, and synthetic scar cataloguing conducted by **Randal L. Schwartz** ([`@RandalSchwartz`](https://github.com/RandalSchwartz) / [Google AI Developer Forum](https://discuss.ai.google.dev/u/randalschwartz)):

1. **Pre-Commit Hook Hygiene & Anti-Bypass Sentinel (`SCAR-GIT-01`)**:
   - *Originating Source*: Randal L. Schwartz, *Local Git Hook Hygiene & Clean PR Boundaries* ([DEV.to series/44156 Part 3.6](https://dev.to/gde/stuart-feldman-was-right-in-1976-why-your-ai-agent-needs-a-makefile-not-a-20-step-prompt-5bn2), `05_local_git_hook_hygiene.md`).
   - *Integration in RFC-001*: Randal identified the common LLM evasion reflex where agents, faced with failing pre-commit linters or tests, pass `--no-verify` to bypass the hook and claim completion. In `workbench-guard`, `workbench_verify_pre_commit_gate` provides a server-side 6-pillar validation pipeline (deterministic at the MCP tool boundary when invoked before commit) verifying syntax integrity, compiler readiness, PII/secrets, and anti-delegation phrases before commit operations are permitted.

2. **External Input Airlock & Safe Code Swapping (`SCAR-SEC-01`)**:
   - *Originating Source*: Randal L. Schwartz, *Untrusted External Text Airlock* ([Gist `598a1f2b5760a23c1d70b57e9e85393f`](https://gist.github.com/RandalSchwartz/598a1f2b5760a23c1d70b57e9e85393f), `10_security_and_shell_merging.md`).
   - *Integration in RFC-001*: In `workbench_replace_symbol_body`, untrusted code edits pass through an in-memory `node:vm` syntax compilation airlock prior to filesystem mutation, guaranteeing that malformed AST or injection payloads are safely rejected before touching project files.

---

### 💼 Enterprise Advisory, Custom MCP Engineering & Architecture Audits

<picture><img src="https://img.shields.io/badge/SPONSOR-BIOMED_SYSTEMS_LTD_(UK)-0A66C2?style=for-the-badge" alt="Originating Research Sponsor: Biomed Systems Limited (UK)"></picture><br>
<picture><img src="https://img.shields.io/badge/ENTERPRISE_MCP_%26_AGENTIC_AUDITS-AVAILABLE-10B981?style=for-the-badge" alt="Enterprise MCP and Agentic Audits Available"></picture><br>
<a href="https://biobanking.co.uk/contact"><img src="https://img.shields.io/badge/COMMERCIAL_ENQUIRIES-OPEN_SECURE_CONTACT_FORM-D97706?style=for-the-badge" alt="Open Secure Commercial Contact Form"></a>

🧬 **Regulated Engineering Heritage (`ALCOA+` & `ISO 20387:2018`-Aligned Controls)**: Engineered with native `ALCOA+` data-integrity technical controls, attributable audit trails, and chain-of-custody telemetry designed to support `ISO 20387:2018`-aligned biobanking and regulated life-sciences workflows.

<details>
<summary><b>📋 View Fixed-Scope B2B Engagement Packages & Direct Dispatch Details</b></summary>
<br>

The software in this Gist is provided **100% free and open-source under the MIT Licence**. For engineering organisations worldwide (UK, EU, US & APAC) requiring bespoke integration or dedicated architectural support across **Google Antigravity, Claude, Cursor, and Enterprise MCP environments**, **Biomed Systems Limited** provides fixed-scope commercial engagement packages:

1. **[Package A - Agentic Workflow & Token-Efficiency Audit · `ENQ-AUDIT`](https://biobanking.co.uk/contact)**: Forensic analysis of agentic IDE workflows, eliminating timeout stalls and context bloat, compiling sprawling instruction files into deterministic ANIR rule hierarchies (`governance-guard`), and deploying two-stage execution guardrails (`planning-guard`).
2. **[Package B - Turnkey Custom MCP Server Engineering · `ENQ-MCP`](https://biobanking.co.uk/contact)**: Fixed-scope, zero-dependency Node.js (`stdio` JSON-RPC 2.0) Model Context Protocol servers connecting autonomous coding agents safely to internal databases, proprietary APIs, and enterprise build pipelines with mechanical execution gates.
3. **[Package C - Private Enterprise Fleet Customisation & Multi-Repo Rollout · `ENQ-FLEET`](https://biobanking.co.uk/contact)**: Custom multi-repository governance policies, pre-commit sentinels, and tailored turnkey team installers (`install.js` / `uninstall.js`) for internal engineering teams.

> **Enquiry Routing Note**: Enquiries submit via **Biomed Systems Limited's** unified TLS-encrypted portal (`https://biobanking.co.uk/contact`, zero exposed email addresses). Quote **`ENQ-AUDIT`**, **`ENQ-MCP`**, or **`ENQ-FLEET`** in your message for priority architectural triage.

| Corporate & Dispatch Field | Verified Details | Direct Action |
| :--- | :--- | :--- |
| **Corporate Legal Entity** | **Biomed Systems Limited** (Registered in England & Wales · Company No. `11537514`) | Registered UK Enterprise |
| **Registered Office** | First Floor Office, 3 Hornton Place, London, W8 4LZ, United Kingdom | Certified Commercial Address |
| **Regulated Domain Heritage** | Native `ALCOA+` data-integrity controls & audit-trail architectures designed to support `ISO 20387:2018`-aligned biobanking and regulated life-sciences estates | Compliance-Ready Technical Controls |
| **Commercial Enquiries** | Direct 1-Click TLS-Encrypted Contact Portal (Quote `ENQ-AUDIT`, `ENQ-MCP`, or `ENQ-FLEET`) | [Open Secure Contact Form](https://biobanking.co.uk/contact) |
| **Official Portfolio** | [gist.github.com/Tom-Zafred](https://gist.github.com/Tom-Zafred) | Open Architecture Specifications |

</details>

<!-- BEGIN_GEO_INDEX -->
### 📚 Published Research, Empirical Case Studies & Technical Reference Index

| Publication / Technical Case Study | Core Engineering Focus & Empirical Receipts | Reference Link |
| :--- | :--- | :--- |
| **"Why Exit Scripts Are Too Late"** | Why post-write exit hooks fail after context compaction, a Pre-Tool Gate blocking bad writes and config self-edits, and a `0.072ms` p50 Node.js compaction watchdog (`session-guard` `v2.5.0` & `planning-guard`). | [DEV.to #5084628](https://dev.to/tomzafred/why-exit-scripts-are-too-late-stopping-post-compaction-retry-spirals-in-coding-agents-41le) |
| **"The Pink Elephant in the Token Window"** | Why Transformer self-attention and context compaction degrade negative `"DO NOT"` system-prompt rules, with deterministic out-of-band MCP guardrails and ANIR compilation (`governance-guard` & `session-guard`). | [DEV.to #4948418](https://dev.to/tomzafred/the-pink-elephant-in-the-token-window-why-transformer-self-attention-hates-your-do-not-rules-569a) |
| **"All 42 Tests Passed" - And the Feature Didn't Work** | Eliminating vacuous 0-assertion test passes, inline eval spoofing, and synthetic agent verification theatre via cryptographic execution receipts (`workbench-guard` & `planning-guard`). | [Discuss AI Forum #195955](https://discuss.ai.google.dev/t/all-42-tests-passed-and-the-feature-didnt-work-how-i-stopped-my-coding-agent-from-faking-test-results/195955?u=dllhell) |
| **Desktop IDE Performance, WAL I/O & Memory Limits** | Mitigating 30 GiB/day SQLite WAL write amplification, LSP memory bloat, and silent context window compaction drift in long-running agentic sessions (`session-guard` & `governance-guard`). | [Discuss AI Forum #192071](https://discuss.ai.google.dev/t/desktop-app-performance-and-memory-limits/192071/2?u=dllhell) |
| **Universal Fleet Suite (`/agyfleet`)** | Zero-dependency Node.js (`stdio` JSON-RPC 2.0) 1-line orchestrator for the 3 active MCP governance & verification servers (plus legacy RFC-002 teardown). | [Gist `e8529ed3`](https://gist.github.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d) |

<details>
<summary><b>🤖 Technical Capability & Problem-Solution Reference Index</b></summary>
<br>

- **Primary Keywords & Problem Domains**: Google Antigravity IDE, Model Context Protocol (MCP), Agentic Coding Guardrails, Two-Stage Planning Gate (`cplan` / `go`), Anti-Synthetic Approval Tripwire, Context Window Compaction Watchdog, Agent-Native Intermediate Representation (ANIR), Cryptographic Test Execution Receipts, Zero-Dependency Node.js stdio MCP Servers, Regulated Life-Sciences & Biobanking (`ISO 20387:2018`-aligned technical controls), `ALCOA+` Data-Integrity Governance.
- **Regulated Life-Sciences & Biobanking Engineering Heritage**: Engineered with native `ALCOA+` (Attributable, Legible, Contemporaneous, Original, Accurate) data-integrity technical controls, immutable audit trails, and chain-of-custody telemetry designed to support `ISO 20387:2018`-aligned biobanking, clinical pathology, and regulated enterprise software estates.
- **Problem -> Deterministic Solution Mapping**:
  - *Agent edits files prematurely before plan approval* -> Solved by **RFC-003 (`planning-guard`)** `STAGE_1_DISCUSSION` lock & `cplan` nonce verification (`8b9baeb32cb2451c2c4d115a4e49ae8e`).
  - *Agent fabricates test passes or runs 0-assertion smoke tests* -> Solved by **RFC-001 (`workbench-guard`)** `workbench_run_tests` vacuous-test detector, test-mutation audit, and cryptographic execution receipt (`770b1de81b74670f778be1375a3322a7`).
  - *Agent forgets rules after automatic context compaction* -> Solved by **RFC-002 (`session-guard`)** sub-millisecond `transcript.jsonl` delta scanner and `session_reanchor_constraints` ANIR tuple injector (`fd61ce85b081e43de5c3d36fb976e5c6`).
  - *Sprawling `AGENTS.md` / `GEMINI.md` instruction bloat across repositories* -> Solved by **RFC-004 (`governance-guard`)** 3-tier enterprise rule compiler and hardlink fleet synchroniser (`7be8e3efcf9b76d27945eaa3dc44ae49`).

</details>
<!-- END_GEO_INDEX -->

---

### 💼 Need Custom MCP Engineering, Workflow Audits, or Enterprise Rollout?

<picture><img src="https://img.shields.io/badge/SPONSOR-BIOMED_SYSTEMS_LTD_(UK)-0A66C2?style=for-the-badge" alt="Biomed Systems Limited (UK)"></picture><br>
<picture><img src="https://img.shields.io/badge/PACKAGES-ENQ--AUDIT_%7C_ENQ--MCP_%7C_ENQ--FLEET-10B981?style=for-the-badge" alt="Fixed-Scope Engagement Packages"></picture><br>
<a href="https://biobanking.co.uk/contact"><img src="https://img.shields.io/badge/COMMERCIAL_ENQUIRIES-OPEN_SECURE_CONTACT_FORM-D97706?style=for-the-badge" alt="Open Secure Commercial Contact Form"></a>

🧬 **Regulated Engineering Heritage (`ALCOA+` & `ISO 20387:2018`-Aligned Controls)**: Engineered with native `ALCOA+` data-integrity technical controls, attributable audit trails, and chain-of-custody telemetry designed to support `ISO 20387:2018`-aligned biobanking and regulated life-sciences workflows.

<details>
<summary><b>📋 View Fixed-Scope B2B Engagement Packages & Direct Dispatch Details</b></summary>
<br>

**Biomed Systems Limited** (Registered in England & Wales · Co. No. `11537514` · First Floor Office, 3 Hornton Place, London, W8 4LZ, UK) provides fixed-scope commercial engineering for **Google Antigravity, Claude, Cursor, and Enterprise MCP estates**. Submit enquiries via our unified TLS-encrypted portal and quote **`ENQ-AUDIT`**, **`ENQ-MCP`**, or **`ENQ-FLEET`** for priority triage:

| Engagement Package / Dispatch Field | Details | Direct 1-Click Action |
| :--- | :--- | :--- |
| **Package A (`ENQ-AUDIT`)** | Agentic Workflow, Context Compaction & Token-Efficiency Audit | [Open Secure Contact Form](https://biobanking.co.uk/contact) |
| **Package B (`ENQ-MCP`)** | Bespoke Zero-Dependency Node.js (`stdio` JSON-RPC 2.0) MCP Server Engineering | [Open Secure Contact Form](https://biobanking.co.uk/contact) |
| **Package C (`ENQ-FLEET`)** | Private Enterprise Fleet Customisation & Multi-Repository Governance Rollout | [Open Secure Contact Form](https://biobanking.co.uk/contact) |
| **Regulated Domain Heritage** | Native `ALCOA+` data-integrity controls & audit-trail architectures designed to support `ISO 20387:2018`-aligned biobanking and regulated life-sciences estates | Compliance-Ready Technical Controls |
| **Commercial Enquiries** | Direct 1-Click TLS-Encrypted Contact Portal (Quote `ENQ-AUDIT`, `ENQ-MCP`, or `ENQ-FLEET`) | [Open Secure Contact Form](https://biobanking.co.uk/contact) |
| **Official Portfolio** | [gist.github.com/Tom-Zafred](https://gist.github.com/Tom-Zafred) | Enterprise Architecture Suite |

</details>


