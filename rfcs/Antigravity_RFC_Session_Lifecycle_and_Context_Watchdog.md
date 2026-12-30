# RFC-002: Session Lifecycle Management & Context Watchdog MCP (`session-guard`)
**Document Identifier**: `RFC-AGY-2026-SESSION-GUARD`  
**Version**: `2.10.1`  
**Author**: Tom Zafred  
**Originating Research Sponsor**: Biomed Systems Limited (UK)  
**Status**: Superseded  
**Public Gist**: [https://gist.github.com/Tom-Zafred/fd61ce85b081e43de5c3d36fb976e5c6](https://gist.github.com/Tom-Zafred/fd61ce85b081e43de5c3d36fb976e5c6)  
**Standard**: British English (`en-GB`)  
**Target Platform**: Google Antigravity & Model Context Protocol (MCP) Ecosystem  

> **Retirement & Migration Notice**: RFC-002 (`session-guard` `v2.10.1`) is **Superseded** and retained in-place solely as a legacy compatibility package. All session lifecycle, live context watchdog, ANIR handoff, SEP-1865 cockpit, and archive capabilities have been consolidated into **RFC-003 (`planning-guard` `v7.0.0`)** and the **Universal Fleet Suite (`v3.0.0`)**. New deployments should install `planning-guard` `v7.0.0` (Gist [`8b9baeb3`](https://gist.github.com/Tom-Zafred/8b9baeb32cb2451c2c4d115a4e49ae8e)) or the Universal Fleet Suite `v3.0.0` (Gist [`e8529ed3`](https://gist.github.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d)).

---

## 🌐 Google Antigravity Enterprise Architecture Series
This component is part of the **Google Antigravity Enterprise Architecture Fleet** authored by `@Tom-Zafred`. Each component is completely autonomous, modular, and can be installed independently or collectively via the Universal Fleet Suite:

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

## 1. Executive Summary & Problem Statement

Long-running agentic coding sessions suffer from cognitive degradation and context window truncation as conversation depth accumulates past 40--50 turns. When context compression occurs (`<CONTEXT_SUMMARY>`), subtle instructions, local environment nuances, and negative constraints are permanently lost or diluted.

Traditional approaches rely on naive, stochastic prompt-based turn counting (*"Remember to warn me at turn 50"*), which fails because:
* Models cannot accurately count their own turn trajectory without external state.
* Tool standard output bloat silently exhausts context limits long before turn counters trigger.
* Developers are forced to manually copy-paste sprawling conversational prompts into fresh chats, wasting pre-fill tokens and introducing context drift.

Operating as a **deterministic control plane wrapping a probabilistic LLM**, `session-guard` replaces manual turn counting with a **native Model Context Protocol (MCP) server** that provides:
1. **Incremental Byte-Offset Delta Scanning**: Reads strictly appended bytes (`fs.readSync`) on subsequent turns, eliminating full 10--30 MB re-reads (<0.20ms delta processing).
2. **Fast-Path String Token Matching**: Bypasses heavy V8 AST allocations during line scans, executing 5x to 8x faster than generic `JSON.parse`.
3. **5-Second TTL Active Directory Discovery Cache**: Eliminates hundreds of synchronous NTFS `statSync` calls across historical session folders (<0.05ms discovery).
4. **Zero-Disk Stdio Hot Path**: In-memory ring buffer logging completely removes synchronous `appendFileSync` disk blocking on JSON-RPC stdio frames.
5. **Adaptive Compact Telemetry**: Emits dense single-line diagnostics saving ~75% prompt tokens while retaining comprehensive verbose ASCII reports on demand.
6. **Deterministic Per-Workspace Partitioning**: SHA-256 workspace path hashing guarantees complete state isolation across concurrent engineering projects without channel collisions.
7. **Atomic Write-Replace Concurrency Safety**: Uses temporary staging files (`.tmp.${pid}`) with atomic `fs.renameSync` replacement, preventing 0-byte corruptions.
8. **VCS Conflict Tripwire**: Proactively detects merge conflicts (`C`) and unversioned files prior to migration, warning against handing off broken worktrees.
9. **Immutable Lineage DAG Ledger**: Records every `/migrate` and `/resume` transition in an append-only ledger (`lineage_ledger.jsonl`), rendering authentic genealogical DAG trees.
10. **ANIR Machine Tuple Serialisation**: Compiles verbose conversational JSON state into dense Agent-Native Intermediate Representation tuples (`[KEY: VALUE]`), delivering an ~88% prompt token reduction on Turn 1 rehydration with bit-accurate semantic attention binding.
11. **Multi-Dimensional Storage & V8 RSS Watchdog**: Tracks conversation SQLite database size, `.db-wal` write churn, and `language_server.exe` working set memory via non-blocking background workers (<0.02ms fast path), elevating Watchdog tiers on storage pressure (WAL >= 8 MB / 20 MB; RSS >= 1.5 GB / 2.5 GB).
12. **Safe Read-Only WAL Observer (`!EXTERNAL_SQLITE_WAL_LOCK`)**: Monitors `.db-wal` growth strictly via read-only `fs.statSync()` telemetry while yielding exclusive SQLite write/checkpoint locks on `conversations/*.db` to `language_server.exe`, preventing cross-process WAL contention.
13. **Prefix-Truncation Sentinel & False-Positive Quarantine**: Detects physical context prefix clearance (`firstStepIndex >= 5`) when earlier turns are dropped from prompt memory, while enforcing structural JSON `source: "SYSTEM"` verification to eliminate phantom compression triggers when inspecting markdown artefacts.
14. **Dual Host Process Sentinel & V8 Heap OOM Early-Warning Guard**: Solves the upstream VS Code #234393 PTY terminal leak blind spot by concurrently monitoring the `Antigravity.exe` host cluster (Main, Renderer, GPU, and Utility processes) and `language_server.exe` working sets against calibrated 2.5 GB (Tier 1) and 3.5 GB (Tier 2) safety ceilings, proactively alerting before V8 memory exhaustion crashes the IDE.
15. **Predictive Compaction Risk Meter**: Evaluates step velocity, delta transcript bytes, and tool bloat relative to the latest checkpoint, reporting a 4-tier risk score (`LOW`, `MODERATE`, `ELEVATED`, `IMMINENT`).
16. **Post-Compaction Re-anchoring Sentinel**: Detects backend `CHECKPOINT` events (`source: "SYSTEM"`), extracts evaporated negative constraints from `AGENTS.md` and workspace rules, and re-anchors cognitive attention via dense ANIR tuples with atomic single-reanchor tracking (`session_reanchor_constraints`).
17. **Zero-IPC Atomic Health Sharing**: Atomically writes `~/.gemini/antigravity/session-guard/health_status.json` on health evaluations, allowing `planning-guard` and external tooling to inspect compaction risk in sub-0.05ms without IPC socket overhead.

### Threat Model & Security Boundaries

| Threat / Failure Vector | Deterministic Mitigation Implemented | Explicit Security Boundary |
| :--- | :--- | :--- |
| **Silent rule loss after IDE context compaction** | Incremental byte-offset `transcript.jsonl` scanner detects `CHECKPOINT` (`source: "SYSTEM"`) and prefix-truncation events; `session_reanchor_constraints` re-injects workspace rules | Deterministic detection and re-injection; downstream LLM compliance with re-anchored rules remains probabilistic |
| **SQLite WAL lock contention on active conversation DBs** | `!EXTERNAL_SQLITE_WAL_LOCK`: measures `.db-wal` sizes strictly via read-only `fs.statSync()`, yielding SQLite locks to `language_server.exe` | Does not query active encrypted/WAL-locked conversation DBs directly; relies on transcript JSONL and host telemetry |
| **Secret leakage in cockpit or telemetry payloads** | Redact-Before-Truncate sanitises sensitive tokens prior to byte clipping so `[redacted]` markers are never split across boundaries | Applies to MCP telemetry outputs; does not scrub raw host transcript files on disk |
| **Orphaned pre-LS / MCP child processes & stale state** | Dead-PPID MCP reaper targets only orphaned processes whose `ParentProcessId` has exited; 3-way `/migrate` persistence uses `EPERM`/`EBUSY`-retried atomic temp renames | Live sibling processes with active parent PIDs are never terminated |
| **Untrusted `eval()` in installer and verifier** | `install.js` and `verify.js` validate the 7-tool manifest (`5` model + `2` app-only SEP-1865 tools) via live `stdio` JSON-RPC `tools/list` (4,000 ms timeout) | Assumes the staged `server.js` binary itself is trusted prior to execution |

---

## 2. Architectural Blueprint

```
+-------------------------------------------------------------------------+
|                         Autonomous Agent Layer                          |
+-------------------------------------------------------------------------+
                                     |
                         JSON-RPC 2.0 (stdio)
                                     v
+-------------------------------------------------------------------------+
|                    session-guard (Local MCP Daemon) v2.10.1             |
|  +-------------------------------------------------------------------+  |
|  |             Incremental Delta Scanner & Health Watchdog           |  |
|  |       (Sub-0.2ms delta scan, fast token matcher, compact output)  |  |
|  +-------------------------------------------------------------------+  |
|  +----------------------------------+  +-----------------------------+  |
|  |    Workspace State Serialiser    |  |  Workspace State Rehydrator |  |
|  |    (/migrate atomic export)      |  |   (/resume atomic load)     |  |
|  +----------------------------------+  +-----------------------------+  |
|  +-------------------------------------------------------------------+  |
|  |                     Immutable Lineage DAG Ledger                  |  |
|  |         (Append-only jsonl, parent-child genealogical tree)       |  |
|  +-------------------------------------------------------------------+  |
+-------------------------------------------------------------------------+
                                     |
               +---------------------+---------------------+
               |                                           |
               v                                           v
+-----------------------------+             +-----------------------------+
|     Host File System        |             |   VCS Conflict Tripwire     |
| workspaces/<hash>.json      |             |   svn status / git status   |
| latest.json (Fallback)      |             |   (M, A, D, ?, C detection) |
+-----------------------------+             +-----------------------------+
```

---

## 3. Pure-Google Neon/Hydrogen Tiered Watchdog Thresholds (`v2.10.1`)

To maintain peak reasoning quality and eliminate retired legacy tiers (`Carbon`, `Claude Opus`, `Claude Sonnet`, `Argon`, `Flash`, `Pro`, `Ultra`, `C4M`), `session-guard` `v2.10.1` enforces calibrated, model-aware turn and single-pass prompt-token budgets across flat post-promo fallbacks (zero `PROMO_CUTOFF_MS`) with `BS-13` `GENERIC` token isolation, `|V_OUT:<n>K` output verbosity warnings (`> 60k` out on `N4X` and `H4X`), cumulative mixed-model cost estimation (`|EST:$x.xx`; Neon `$3/$15/$0.15` cached, Hydrogen `$1.50/$7.50/$0.075` cached), **Read-Only Cockpit Plans & Archives WAL Bridge** (`getPlansDbStatSignature`, `readCockpitPlansAndArchivesFromSqlite`, pure-DOM **Plans & Archives** tab in `cockpit.html` `v2.10.1` displaying Active Plan & Wave Queue, Open Defects, Job Metrics & Top-5 Hotspots, Named Archives with collection filter & `savingsPct`, WAL stat-signature cache invalidation in `buildCockpitSnapshot`, and non-PII numeric counters in `anonymisedDiagnostic`), **Read-Only SQLite `plans.db` WAL State & Defect Reader** (`readPlanningStateFromSqlite`, `loadPlanningGuardWorkspaceState`, and `readOpenPlanningDefects` via `node:sqlite` `{ readOnly: true }` with JSON and `defect_ledger.jsonl` fallback), **TTL-Pause Attribution (`|KV:TTL_PAUSE`)** distinguishing idle TTL expiration from genuine `KV:COLLAPSE`, a **Broken-Cache Streak Guard** (`ACT:MIGRATE_CACHE_RESET` with `Turn-1/2` intra-turn drops + `prevPlannerModel` switch immunity), **Rolling-Median ETR** velocity stabilisation, **Redact-Before-Truncate** telemetry hygiene, a **7-tool manifest** adding two app-only **SEP-1865 MCP App Session Cockpit** tools (`session_open_cockpit` & `session_refresh_cockpit` serving `ui://session-guard/cockpit.html` as `text/html;profile=mcp-app`), `EPERM`/`EBUSY`-resilient atomic temp persistence, dead-PPID MCP reaper, Neon-first stage-aware `[PG_GATE]` & `next_step_model` guidance (routing `AWAITING_XPLAN` and `XPLAN_PASSED` directly to `Gemini 4 Neon (High)`), Turn-0 wrong-model halt enforcement (`TURN0_WRONG_MODEL_HALT`), unified `NEXT_DROPDOWN` all-steps-complete Neon fallback (routing completed sprint boundaries to `Gemini 4 Neon (High)` ahead of stage/executor fallbacks), `[WAVE_QUEUE]` and `[UNCLOSED_STEP_WARNING]` propagation within the strict `6144`-byte ceiling, lean divider-free ANIR export/resume cards, Eager `session_get_health(resume: true)` (`session_resume_state` Lazy-demoted), zero Turn-1 subprocess spawns, `64 KB` + `512 KB` fatal-header LS exit-tail capture, and pure-hex BOM auto-heal:

| Model Tier | Authorised Dropdown Labels | Turn Warn / Ceil | Live Tokens Warn / Ceil (Fallback KB) | Universal Heavy Gate & Actions |
| :---: | :--- | :---: | :---: | :--- |
| **`N4H`** | `Gemini 4 Neon (High)` (incl. suffixless) | `16 / 22` | `140k / 180k` (`220 / 300 KB`) | `UP:MIGRATE` at `>= 120k` tokens (or `>= 160 KB` fallback); `ACT:MIGRATE` (`ETR <= 2`) / `MIGRATE_NOW`. Stage 1 Planner / `cplan` & targeted `[MODEL: NEON_HIGH]` Stage 2 steps. |
| **`N4X`** | `Gemini 4 Neon (XHigh)` / `(Extra High)` | `10 / 14` | `120k / 160k` (`180 / 240 KB`) | `UP:MIGRATE` at `>= 100k` tokens (or `>= 160 KB` fallback), `\|V_OUT:<n>K` above `60k` output tokens. Deep non-step architectural analysis only (blocked in Stage 2). |
| **`H4X`** | `Gemini 4 Hydrogen (XHigh)` / `(Extra High)` | `26 / 36` | `180k / 220k` (`250 / 320 KB`) | `UP:MIGRATE` at `>= 170k` tokens (or `>= 160 KB` fallback), `\|V_OUT:<n>K` above `60k` output tokens; `ACT:MIGRATE` (`ETR <= 3`) / `MIGRATE_NOW`. Multi-file Stage 2 execution. |
| **`H4H`** | `Gemini 4 Hydrogen (High)` (incl. suffixless) | `32 / 44` | `190k / 230k` (`280 / 350 KB`) | `UP:MIGRATE` at `>= 180k` tokens (or `>= 160 KB` fallback); `ACT:MIGRATE` (`ETR <= 3`) / `MIGRATE_NOW`. Standard Stage 2 execution. |
| **`RET`** | `Carbon`, `Claude Opus`, `Claude Sonnet`, `Argon`, `Flash`, `Gemini 2.5`, `Pro`, `Ultra`, `GPT-OSS`, `(Low)`, `(Medium)` | `1 / 16` | `120k / 160k` (`180 / 250 KB`) | Immediate Turn-0/1 tripwire (`ST:WARN`, `retiredModel: true`, `ACT:SWITCH_MODEL`). |
| **`UNK`** | Unattributed fallback transcript | `50/70` (`80/100` Adv.) | `-` (`600/800 KB`) | Turn-depth fallback when no `<USER_SETTINGS_CHANGE>` header is present. |

---

## 4. Complete Tool Specifications (7-Tool Manifest: 5 Model + 2 App-Only SEP-1865 Cockpit)

| Tool Name | Parameters | Permitted Modes | Target Asset | Performance Profile |
| :--- | :--- | :--- | :--- | :--- |
| `session_get_health` | `conversation_id`, `desk_mode`, `compact`, `format`, `resume`, `workspace_path`, `channel_name`, `resuming_conversation_id` | Any | `transcript.jsonl` | Zero-I/O `cache-hit` (cached `modelInfo`), O(delta) `delta-hit`, ANIR-SG2 default (~94% token drop), optional fused 1-call `/resume` (`resume: true`) with zero Turn-1 spawns. |
| `session_export_state` | `conversation_id`, `workspace_path`, `module_name`, `completed_milestones`, `pending_tasks`, `active_constraints`, `channel_name`, `format`, `force` | `/migrate` | `workspaces/<hash>.json` & `latest.json` | Atomic write-replace, VCS conflict audit, role-aware `[MODEL_ROUTING]` tuple, and lineage logging. |
| `session_resume_state` | `resuming_conversation_id`, `workspace_path`, `channel_name`, `format` | `/resume` | `workspaces/<hash>.json` & `latest.json` | Rehydrates workspace context & recommended dropdown, locks state to `CONSUMED`, logs DAG edge. |
| `session_inspect_lineage` | `max_entries` | Any | `lineage_ledger.jsonl` | Traverses immutable migration ledger to render authentic parent-child DAG. |
| `session_reanchor_constraints` | `conversation_id`, `workspace_path` | Post-Compaction | `AGENTS.md` / `.gemini/GEMINI.md` | Restores evaporated negative constraints into ANIR tuples and clears `reanchorRequired`. |
| `session_open_cockpit` | `conversation_id`, `workspace_path` | App-Only (`visibility: ["app"]`) | `ui://session-guard/cockpit.html` (`cockpit.html`) | Zero-token SEP-1865 MCP App launcher (`aux_pane` & `global` entrypoints) serving Dual Cap, TopLevelTokenGroup, Prompt Cache & Quick Actions UI (`text/html;profile=mcp-app`). |
| `session_refresh_cockpit` | `conversation_id`, `workspace_path`, `last_revision` | App-Only (`visibility: ["app"]`) | `transcript.jsonl` & `context_telemetry.js` | Sub-millisecond revision-fingerprint polling (`last_revision`) and multi-conversation switching for the live Session Cockpit pane. |

---

## 5. Turnkey Self-Bootstrapping Installation

`session-guard` has **zero external npm dependencies** (pure Node.js standard library). Install and configure the server in under 15 seconds:

```bash
# Cross-Platform Turnkey Bootstrap (Windows, macOS, Linux):
curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/fd61ce85b081e43de5c3d36fb976e5c6/raw/install.js | node
```

### Turnkey 1-Line Teardown & Complete Cleanup

To cleanly remove `session-guard`, unregister all MCP configurations, and purge tool schemas with zero residual footprint:

```bash
# 1-Line Teardown via cURL:
curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/fd61ce85b081e43de5c3d36fb976e5c6/raw/uninstall.js | node
```

---

## 6. Developer & Operator Playbook

### Concluding an Exhausted Session: `/migrate`
When a session reaches its Pure-Google Neon/Hydrogen turn or live-token budget (`ST:WARN`/`ST:CRIT` or `UP:MIGRATE`), or when concluding a major feature sprint:
1. Type `/migrate` in the chat.
2. The agent calls `session_export_state`, capturing:
   - Normalised workspace path and SHA-256 partition hash.
   - Completed milestones, queued pending tasks, and Neon-first `[MODEL_ROUTING]` (`Gemini 4 Neon (High)` for clean Stage 1 planning or `[MODEL: NEON_HIGH]` steps vs `Gemini 4 Hydrogen (XHigh / High)` for queued Stage 2 sprints).
   - Comprehensive VCS status (including conflict detection).
3. State is written atomically to `~/.gemini/config/chat-migrate/workspaces/<hash>.json` (and mirrored to `latest.json`).
4. The migration event is appended to `lineage_ledger.jsonl`.
5. The agent presents a 3-step action card with exact instructions for the fresh session.

### Resuming in a Fresh Session: `/resume`
In the new successor chat:
1. Select the recommended Neon or Hydrogen dropdown from `[MODEL_ROUTING]` and type `/resume` on Turn 1.
2. The agent calls `session_get_health(resume: true, conversation_id, workspace_path)` for 1-call rehydration (with `session_resume_state` as Lazy fallback).
3. The workspace partition is read, verified, and transitioned atomically from `PENDING` to `CONSUMED`.
4. The resumption event is appended to `lineage_ledger.jsonl`.
5. The agent presents the Turn 1 Architectural Roadmap Card with zero pre-fill token bloat.

---

## 7. Performance Benchmarks & Test Suite

| Metric | Baseline (v1.0.0) | Enhanced Engine (v1.2.0) | Accelerated Engine (v1.3.0) | Total Gain |
| :--- | :--- | :--- | :--- | :--- |
| **Static Cache Latency** | 50--250ms (full synchronous parse) | <0.50ms (mtime hit) | **<0.10ms** (zero I/O hit) | **>99% Drop** |
| **Appended Delta Latency** | 50--250ms (full re-parse) | 50--250ms (re-parse) | **<0.20ms** (`fs.readSync` delta) | **>99% Drop** |
| **Burst Call Throughput** | ~15 calls / sec | ~200 calls / sec | **~2,900 calls / sec (0.34ms/call)** | **~190x Speedup** |
| **Directory Discovery** | 40--90ms (NTFS stat loop) | 40--90ms (NTFS stat loop) | **<0.05ms** (5s TTL cache) | **>99% Drop** |
| **Prompt Token Density** | ~250 tokens | ~60 tokens (`compact: true`) | **~60 tokens** (`compact: true`) | **~75% Savings** |
| **Automated Test Coverage**| 0 unit tests | 43 assertions passing | **24 / 24 verification gates passing (100%)**| **Fleet-Wide Gate** |

### 7.1 Live Prompt-Token Telemetry, SEP-1865 Cockpit & `[SPRINT_READY]` Handoff (`v2.3.0-v2.10.1`)
- **SQLite Kernel v5 HUD Fast-Path (`v2.10.1`, 24/24 Gates)**: Introduces `readPlanningHudFromSqlite` (`getPlansDbHudSchemaMeta` + scalar `workspace_state` HUD columns + `programs`/`waves` rows with zero `JSON.parse` calls), wires `preferHud` into `loadPlanningGuardWorkspaceState` and `handleResumeState` for zero-`-wal`/`-shm`-creation Turn-1 `/resume` rehydration, preserves `pre_v5_fallback` delegation to `readPlanningStateFromSqlite` on pre-v5 schemas, and passes **24/24 verification gates** in `mcps/session-guard/verify.js`.
- **Read-Only Cockpit Plans & Archives WAL Bridge (`v2.10.0`, 23/23 Gates)**: Extends the SEP-1865 Session Cockpit (`cockpit.html` `v2.10.0`) with an accessible `role="tablist"` pure-DOM **Plans & Archives** tab (`#tabPlansArchives`, `#panelPlansArchives`) fed via `{ readOnly: true }` `readCockpitPlansAndArchivesFromSqlite` (`activePlan`, `waves`, `openDefects`, `archives` with collection filter and `savingsPct`, `jobMetrics`, top-5 `hotspots`, `invariantsCount`, `baselinesCount`), folds `getPlansDbStatSignature` (`plans.db` + `plans.db-wal` `mtimeMs:size`) into `buildCockpitSnapshot` so `session_refresh_cockpit` invalidates on WAL writes whilst returning `unchanged: true` when idle, reports strictly non-PII numeric counters in `anonymisedDiagnostic`, and passes **23/23 verification gates** in `mcps/session-guard/verify.js`.
- **Read-Only SQLite `plans.db` WAL State & Defect Reader + JSONL Fallback (`v2.9.0`)**: Connects `session-guard` directly to `planning-guard` `plans.db` (`workspace_state`, `defects`, `programs`) via lazy `node:sqlite` `{ readOnly: true }` (`readPlanningStateFromSqlite`, `loadPlanningGuardWorkspaceState`, `readOpenPlanningDefects`), hydrating `BATCH_EXECUTION` `allowed_steps` cleanly, preferring fresher SQLite WAL state over `workspace-*.json`, falling back gracefully to workspace JSON and `defect_ledger.jsonl`, and passing **22/22 verification gates** in `mcps/session-guard/verify.js`.
- **Turn-0 Wrong-Model Halt & Unified `NEXT_DROPDOWN` All-Steps-Complete Neon Fallback (`v2.8.0`)**: Enforces Turn-0 wrong-model halts (`TURN0_WRONG_MODEL_HALT`) across `/migrate` and `/resume` handoffs, unifies `NEXT_DROPDOWN` so an all-steps-complete sprint routes directly to `Gemini 4 Neon (High)` ahead of stage/executor fallbacks across both `session_export_state` and `session_get_health(resume: true)`, and passes 21/21 verification gates in `mcps/session-guard/verify.js`.
- **Wave Queue Handoff, Unclosed-Step Warnings, Neon XPLAN Routing & Lean ANIR Cards (`v2.7.0`)**: Propagates compact `[WAVE_QUEUE: ...]` state from `planning-guard` across `session_export_state` and `session_get_health(resume: true)` while strictly honouring the `6144`-byte deterministic handoff ceiling, emits `[UNCLOSED_STEP_WARNING: ...]` whenever an active `STAGE_2_EXECUTION` step remains open at migration or resumption time, routes `AWAITING_XPLAN` and `XPLAN_PASSED` phases directly to `Gemini 4 Neon (High)` in both `resolveNextDropdownGuidance` and `buildPgGateTag`, and trims verbose divider bars from ANIR export/resume cards while preserving `TURN 1 CONTEXT REHYDRATION` and `SESSION HAND-OFF PACKET EXPORTED`, passing 20/20 gates in `mcps/session-guard/verify.js`.
- **Anti-EOF Stream Resilience, `API:EOF_STORM` Recency & 4-Path Cache Parity (`v2.6.1`)**: Adds `API:EOF_STORM` detection with 3-clean-turn recency auto-clear, `API:EOF_RISK` early-warning telemetry on Neon transcripts, `ACT:MIGRATE_EOF` handoff escalation, and the `[EOF_ESCAPE]` handoff hint for Hydrogen fallback continuity across `language_server.log` `last_ls_exit_tail.log` diagnostics. Enforces 4-path `transcriptCache` parity across full parse, delta scan, mtime hit, and cold-cache rehydrate, passing 18/18 verification gates in `mcps/session-guard/verify.js`.
- **SEP-1865 MCP App Cockpit, TTL-Pause Attribution, Broken-Cache Streak Guard, Rolling-Median ETR & Redact-Before-Truncate (`v2.6.0`)**: Introduces the zero-token **Session Cockpit** (`ui://session-guard/cockpit.html`, `text/html;profile=mcp-app`) backed by two app-only tools (`session_open_cockpit` and `session_refresh_cockpit`, bringing the server manifest to **7 tools**: 5 model + 2 app-only) and shared `context_telemetry.js` (`TopLevelTokenGroup` Dual-Cap attribution & revision-fingerprint fast-path polling). Adds **TTL-Pause Attribution** (`|KV:TTL_PAUSE`) to distinguish idle cache TTL expiry from genuine `KV:COLLAPSE`, a **Broken-Cache Streak Guard** to prevent single-turn noise from triggering premature `ACT:MIGRATE_CACHE_RESET`, **Rolling-Median ETR** to resist single-turn burst spikes, and **Redact-Before-Truncate** telemetry sanitisation so secrets are redacted prior to byte-length clipping.
- **Live Prompt-Token Budgets, `V_OUT` Verbosity & `EST:$` Mixed-Model Costing (`v2.5.0-v2.6.0`)**: Extracts `input_tokens + cache_read_tokens + output_tokens` in a single-pass `scanLineTokens` over non-`GENERIC` `PLANNER_RESPONSE` transcript events (`BS-13` escaped-string/foreign-transcript isolation) **prior** to the `> 64 KiB` line fast-exit (and persists totals & cumulative cost across all `transcriptCache` hit/delta/reparse branches). Calibrates **`N4H`** (`16/22` turns, `140k/180k` tokens, `UP:MIGRATE >= 120k`), **`N4X`** (`10/14` turns, `120k/160k` tokens, `UP:MIGRATE >= 100k`, `|V_OUT:<n>K` above `60k` output tokens), **`H4X`** (`26/36` turns, `180k/220k` tokens, `UP:MIGRATE >= 170k`, `|V_OUT:<n>K` above `60k` output tokens), **`H4H`** (`32/44` turns, `190k/230k` tokens, `UP:MIGRATE >= 180k`), and **`RET`** (Turn-0/1 `ST:WARN|M:RET|...|ACT:SWITCH_MODEL` for `Carbon`, `Claude Opus`, `Claude Sonnet`, `Argon`, `Flash`, `Pro`, `Ultra`, `Low`, `Medium`), emitting `|EST:$x.xx` (`Neon` `$3/$15/$0.15` cached; `Hydrogen` `$1.50/$7.50/$0.075` cached) in `[SG2|...]`. Post-`CHECKPOINT` turns reset cleanly at `~27k` prompt tokens without lingering compaction warnings.
- **Byte-0 Incremental Model Cursor (`BS-01` / `BS-02`)**: Replaces tail-window model scanning with a byte-0 incremental cursor (`modelTierCursorCache`) that handles file truncation/overwrite resets (`BS-01`) and incomplete JSONL tail chunks (`BS-02`), eliminating silent model-tier loss across multi-megabyte transcripts.
- **Cold-Cache Re-Anchoring & Flat Post-Promo Fallbacks**: `session_reanchor_constraints` deterministically recovers watermark state on cold caches without spurious compaction loops, while flat post-promo fallback byte ceilings (`160 KB` / `240 KB` / `300 KB` / `320 KB` / `350 KB`; zero `PROMO_CUTOFF_MS`) activate strictly when live `PLANNER_RESPONSE` token counts are unavailable.
- **Compact `< 6 KB` 3-Way `[SPRINT_READY]` Lockstep Handoff, `next_step_model`, Eager `alwaysLoad` & Fused 1-Call `/resume`**: `session_get_health` and `session_export_state` expose `_meta["antigravity/alwaysLoad"]` (with `session_resume_state` Lazy-demoted), eliminating `call_mcp_tool` safety-monitor latency; `session_get_health(resume: true, conversation_id, workspace_path)` fuses `[SG2|...]`, Neon-first `[PG_GATE]` & `next_step_model` stage-aware guidance, and 3-way `CONSUMED` `[ANIR:RESUME]` in one `< 5ms` call with zero Turn-1 subprocess spawns (`skipRefresh`), `discoveryCache` parent-loop invalidation, and `O(1)` Turn-1 fallback; `session_export_state` / `session_resume_state` use `EPERM`/`EBUSY`-resilient atomic temp persistence across `channels/`, `workspaces/`, and `latest.json`, carrying sanitised `working_tree_hash` + `plan_nonce` (`BS-07`) and `[MODEL_ROUTING]`, while `install.js` heals `plugin.json` UTF-8 BOMs, deploys pure-ANIR `chat-migrate/SKILL.md`, and purges corrupt ledger lines.
- **KV-Cache Collapse & `ACT:MIGRATE_CACHE_RESET` Detector, Dead-PPID MCP Reaper, Zero External SQLite Locks & `64 KB`/`512 KB` Exit-Tail Preserver**: Emits `|KV:COLLAPSE|` on Turn-1/2 intra-turn cache drops (`plannerResponsesSinceReset >= 2`) and `ACT:MIGRATE_CACHE_RESET` under repeated tiered drops (suppressed on `prevPlannerModel` transitions) so operators cleanly `/migrate` to restore warm KV caching without third-party model failover, avoids opening `conversations/*.db` externally (`!EXTERNAL_SQLITE_WAL_LOCK`), reaps orphaned pre-LS `sidecar_sdk/register_loader.js` and orphaned MCP `node.exe` processes strictly on dead `ParentProcessId`, snapshots `64 KB` + `512 KB` fatal glog/`panic:` headers of `language_server.log` into `last_ls_exit_tail.log` (`50ms`-settled on `rl.on("close")`), sums both Antigravity App `2.33.0` and Antigravity IDE working sets, and hardens `install.js` with loopback-guarded `RefreshMcpServers`.

---

## 8. Document Governance & Legal Attribution

* **Author**: Tom Zafred
* **Originating Research Sponsor**: Biomed Systems Limited (UK)
* **Licensing**: MIT Open-Source Licence (OSI-Standard)
* **Standard**: British English (`en-GB`)
* **Google Platform Grant**: Google LLC and the Antigravity developer community are granted a perpetual, worldwide, irrevocable, royalty-free licence to natively adopt, adapt, and integrate any patterns, token grammars, or architectures proposed herein into the Antigravity IDE and associated developer tooling.
* **Disclaimer**: This software is provided "as is", without warranty of any kind. Neither the author nor Biomed Systems Limited assumes any operational liability, commercial warranty, or ongoing support obligations.

### 8.1 Peer Engineering Acknowledgements & Architectural Citations

The architectural design of `session-guard` v1.8.1 through v2.10.1 directly incorporates the operational insights, failure analyses, and synthetic scar cataloguing conducted by **Randal L. Schwartz** ([`@RandalSchwartz`](https://github.com/RandalSchwartz) / [Google AI Developer Forum](https://discuss.ai.google.dev/u/randalschwartz)):

1. **Activity-Based Delta Watchdog vs Static Wall-Clock Timeouts (`SCAR-PROC-95`)**:
   - *Originating Source*: Randal L. Schwartz, *Why AI Coding Agents Crash at 3 AM: The Happy-Path Mirage & Forced Continuity Defect* ([DEV.to series/44156 Part 2](https://dev.to/gde/why-ai-coding-agents-crash-at-3-am-the-happy-path-mirage-the-forced-continuity-defect-46pd)) & Gist [`598a1f2b5760a23c1d70b57e9e85393f`](https://gist.github.com/RandalSchwartz/598a1f2b5760a23c1d70b57e9e85393f) (`SCAR-PROC-95`, `08_multi_agent_orchestration.md`).
   - *Integration in RFC-002*: Randal identified that static 90-second execution timeouts prematurely terminate healthy, complex subagent tasks during long compilation or multi-file AST passes. In `session-guard`, we implemented an activity-based `mtime` delta watchdog: rather than a rigid wall-clock ceiling, the watchdog monitors output delta progression, preserving active long-running jobs while deterministically terminating genuine zombie processes.

2. **Automated Post-Compaction Re-anchoring ("Surviving the 200k-Token Lobotomy")**:
   - *Originating Source*: Randal L. Schwartz, *Surviving the 200k-Token Lobotomy: How Unix `init.d` and "Memento" Made My AI Coding Agent Immune to Context Compaction* ([DEV.to series/44156 Part 3.7](https://dev.to/gde/surviving-the-200k-token-lobotomy-how-unix-initd-and-memento-made-my-ai-coding-agent-immune-to-2f74)).
   - *Integration in RFC-002*: Context compactions inevitably strip negative prompt constraints. In `session-guard`, `session_reanchor_constraints` monitors transcript `CHECKPOINT` events, extracts active constraints from `AGENTS.md` and workspace rulebooks, and injects dense ANIR tuples back into agent attention to guarantee unbroken operational continuity.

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


