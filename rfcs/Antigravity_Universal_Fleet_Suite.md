# Antigravity Universal Fleet Suite (/agyfleet)

**Document Identifier**: `RFC-AGY-2026-UNIVERSAL-FLEET-SUITE`  
**Version**: `3.0.0`  
**Author**: Tom Zafred  
**Originating Research Sponsor**: Biomed Systems Limited (UK)  
**Status**: Implemented & Operational  
**Public Gist**: [https://gist.github.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d](https://gist.github.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d)  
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

## 1. Executive Summary & Platform Architecture

As autonomous AI coding agents operating within Google Antigravity and the broader Model Context Protocol (MCP) ecosystem become primary drivers of software construction, developers face a multi-dimensional frontier challenge:
1. **Uncapped API Ingestion Invoices**: Runaway agentic loops, uncompressed multi-megabyte tool outputs, and context exhaustion causing severe token bloat and financial drain.
2. **Hallucinated Syntax & Premature Modification**: Agents modifying production source files before testing syntax, bypassing local compiler gates, or introducing deprecated patterns (e.g. legacy jQuery).
3. **Aimless Execution Drift**: Agents executing unaligned, non-deterministic tasks without human-in-the-loop review, or falsifying synthetic test approval.
4. **Governance & Multi-Repository Drift**: In multi-repository enterprise environments, prompt rules drift, hardlinks sever upon Git branch checkout, and deterministic, attributable audit trails across distributed engineering teams are lost.

To solve this crisis, the **Antigravity Defensive Fleet** is consolidated in `v3.0.0` into **three active, standalone Model Context Protocol servers** operating as a **deterministic control plane wrapping a probabilistic LLM** (`58` active registered tools total = `27 + 9 + 22`), with `session-guard` (RFC-002 `v2.10.1`) retired in-place as **Superseded**:
- **`workbench-guard` (RFC-001, `27` tools)**: Sub-millisecond LRU search caching, compiler gating, heuristic/structural symbol scanning, asset minification, and 256-bit HMAC execution receipts.
- **`session-guard` (RFC-002, *Superseded by RFC-003 `v7.0.0`*)**: Retained in-place solely as a legacy compatibility package for teardown and migration; all context watchdog, SEP-1865 cockpit, and `/migrate` handoff capabilities are now consolidated into `planning-guard` `v7.0.0`.
- **`planning-guard` (RFC-003, `9` CQRS tools)**: Deterministic two-stage planning gate and unified session lifecycle server with Flat 185-File Acyclic DAG, SQLite `plans.db` v8 (`pg_db.js`, `file_hash_cache`), `planning_session`, `planning_cockpit`, `--profile=session` (3 tools: 1 eager `<=650B`), `14` compat aliases (`23` `TOOL_HANDLERS`), `5` frozen `PUBLIC_API_EXPORTS`, Stage-1 `PreToolUse` hook, cascading DAG rollbacks, defect ledger, named plan archives (`planning_archive`), 256-bit HMAC receipt enforcement, and automatic post-job archival + `VACUUM`.
- **`governance-guard` (RFC-004, `22` tools)**: Multi-repository ANIR rule compilation, hardlink synchronisation, and zero-touch pre-commit sentinels.

The **Universal `/agyfleet` Suite Engine** provides the unified, friction-free delivery pipeline, autonomous lifecycle management, and legal protection framework for the entire fleet in a single 1-line turnkey command.

### Epistemic Truth Attestation & Verification Controls
- **Real 256-Bit HMAC-SHA-256 Receipts**: `workbench-guard` (`server.js`) and `planning-guard` (`pg_state.js`, `pg_handlers.js`) sign execution receipts with `crypto.createHmac('sha256', key)` (64-character hex) using an atomic `0o600` 32-byte CSPRNG secret (`~/.gemini/antigravity/spine/.receipt_key`, overridable via `AGY_RECEIPT_KEY`) and constant-time `crypto.timingSafeEqual` verification.
- **Zero-`eval()` Schema Introspection**: `bundle/install.js`, all four standalone guard installers, `mcps/_template/install.js`, and verification suites extract tool schemas via live `stdio` JSON-RPC (`initialize` + `tools/list`, 4,000 ms timeout) instead of `eval()`.

### Threat Model & Security Boundaries

| Threat / Failure Vector | Deterministic Mitigation Implemented | Explicit Security Boundary |
| :--- | :--- | :--- |
| **Forged or legacy 16-char test receipts** | Full 64-char HMAC-SHA-256 with `0o600` per-host CSPRNG key and `timingSafeEqual`; legacy 16-char HOME-salted hashes rejected (`BLOCKED_BY_FORGED_RECEIPT_SIGNATURE`) | Protects against unprivileged LLM/prompt fabrication; a local user or process owning `~/.gemini/` can read `.receipt_key` |
| **Untrusted code execution during schema extraction** | Zero `eval()` in installers and verifiers; schemas read exclusively via JSON-RPC `tools/list` over `stdio` | Assumes the staged `server.js` itself is trusted prior to execution |
| **Mutable upstream Gist URLs / partial downloads** | Staged temp directory + `--rev <sha>` immutable commit pinning + SHA-256 digest parity + `node -c` check before live promotion | Without `--rev` or `meta.sha256`, unpinned raw Gist URLs trust GitHub TLS transport at install/update time |
| **Unintended host IDE config or shell edits** | Claude Desktop registration is opt-in only (`--include-claude`); shell profile edits skip cleanly on `--no-profile`; backups saved prior to write | Modifies Antigravity configs (`~/.gemini/antigravity/mcp_config.json`, `~/.gemini/config/mcp_config.json`) unless `--dry-run` is passed |
| **Over-broad process termination on upgrade/teardown** | Daemon shutdown matches only `node` processes running inside `~/.gemini/mcp-servers/<guard>/server.js`, sending `SIGTERM` before `SIGKILL` on Unix | Processes running outside `~/.gemini/mcp-servers/` are never targeted |

---

## 2. The Standalone Decoupling Invariant

A foundational architectural requirement of the Antigravity Defensive Fleet is the **Standalone Decoupling Invariant**:
> Every guard server (RFC-001 through RFC-004) MUST function 100% independently, with zero inter-MCP dependencies, zero shared runtime state, and zero external npm package requirements.

The Universal `/agyfleet` Suite Engine is **not** a monolithic mega-server. It is a lightweight, zero-dependency meta-orchestrator and package manager:
1. **Independent Upstream Repositories**: Each RFC maintains its own standalone GitHub Gist, specification, and dedicated 1-line installer.
2. **Selective Component Matrix**: Developers can install all four guards simultaneously, or selectively install any subset (e.g. only `session-guard` and `planning-guard` for minimalist token protection).
3. **Zero Runtime Interdependency**: Each installed guard operates as an isolated stdio process managed natively by Google Antigravity or any MCP-compliant client (Claude Desktop, Cursor, VS Code). Deleting or modifying one guard never affects the operational integrity of the others.

---

## 3. The 7-Pillar Defensive Engineering Shield

To guarantee that the Suite Installer and Teardown Engine are completely fail-safe under real-world developer conditions, the architecture incorporates seven non-negotiable defensive pillars:

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                        THE 7 DEFENSIVE "FAIL-SAFE" PILLARS                             │
├────┬─────────────────────────────┬─────────────────────────────────────────────────────┤
│ #  │ Real-World Failure Vector   │ Bulletproof Defensive Mechanism                     │
├────┼─────────────────────────────┼─────────────────────────────────────────────────────┤
│ 1  │ Piped Execution Trap        │ Direct TTY Interception (`CONIN$` on Windows,       │
│    │ (`curl ... | node`)         │ `/dev/tty` on Unix). Interactive menus work         │
│    │                             │ seamlessly even when `stdin` is consumed by curl.   │
├────┼─────────────────────────────┼─────────────────────────────────────────────────────┤
│ 2  │ Mid-Download Wi-Fi Drop     │ Two-Stage Staging Directory: Assets are staged,     │
│    │ (Partial/Corrupt install)   │ SHA-256 hashed (checked vs meta.sha256 / --rev),    │
│    │                             │ syntax-checked via node -c, and parity-checked.     │
├────┼─────────────────────────────┼─────────────────────────────────────────────────────┤
│ 3  │ Config File Corruption      │ Automatic `.bak.<timestamp>` pre-snapshot + atomic  │
│    │ (`mcp_config.json`)         │ write-replace via `.tmp` file. Zero chance of       │
│    │                             │ half-written or 0-byte configuration files.         │
├────┼─────────────────────────────┼─────────────────────────────────────────────────────┤
│ 4  │ File Locking & Safe Stop    │ Scoped Process Lifecycle Interception: Matches only │
│    │ (`EBUSY` / `EPERM` errors)  │ `node` processes under `~/.gemini/mcp-servers/` and │
│    │                             │ sends `SIGTERM` before `SIGKILL` on Unix.           │
├────┼─────────────────────────────┼─────────────────────────────────────────────────────┤
│ 5  │ Accidental Double Execution │ 100% Idempotent: Running the installer 5 times in   │
│    │ (Spamming the command)      │ a row simply heals/updates existing files without   │
│    │                             │ duplicating JSON keys or throwing errors.           │
├────┼─────────────────────────────┼─────────────────────────────────────────────────────┤
│ 6  │ Obsolete Node.js Version    │ Pre-Flight Runtime Gate: Checks for Node ≥ v18.0    │
│    │ (e.g. running on Node 14)   │ at Turn 0 and halts with a friendly human guide     │
│    │                             │ instead of throwing cryptic syntax exceptions.      │
├────┼─────────────────────────────┼─────────────────────────────────────────────────────┤
│ 7  │ Collateral Tool Damage      │ Surgical Isolation: Modifies Antigravity configs;   │
│    │ (Overwriting other MCPs)    │ Claude Desktop requires explicit `--include-claude`.│
│    │                             │ All third-party MCPs remain preserved intact.       │
└────┴─────────────────────────────┴─────────────────────────────────────────────────────┘
```

---

## 4. Legal Protection & Operator Sovereignty Framework

When software interacts with developer filesystems, executes compiler commands, and enforces planning gates, legal protection must be paramount and prominent.

### Upfront Turn-0 Legal Notice:
Every execution of `install.js` begins by displaying the formal Legal & Limitation of Liability Notice, requiring explicit user acceptance (`y/n`) before a single file or configuration is modified:
1. **Disclaimer of Warranties ("AS IS")**: Re-states the fundamental MIT Licence condition that the software is provided without warranties of merchantability, fitness for a particular purpose, or non-infringement.
2. **Limitation of Consequential Damages**: Completely excludes liability for loss of data, compiler interruptions, or commercial damages.
3. **Explicit Operator Sovereignty**: Declares that the human operator retains 100% responsibility for auditing agent code changes, verifying build outputs, and maintaining backups.
4. **Local Runtime Execution**: Guarantees zero telemetry, zero analytics tracking, and zero runtime external pings (install/update fetches from GitHub only).

---

## 5. Universal `/agyfleet` CLI Specification

The Suite Installer copies itself to `~/.gemini/mcp-servers/fleet-manager.js` alongside `uninstall.js` and (unless `--no-profile` is passed) registers `/agyfleet` / `/agyfleet?` / `/agy-fleet` into PowerShell `$PROFILE` and valid POSIX functions (`agyfleet`, `agyfleet_help`, `agy_fleet`) into `~/.bashrc` / `~/.zshrc` without requiring administrator or root rights:

```bash
# Windows PowerShell (/agyfleet) or Unix POSIX (agyfleet):
/agyfleet            # Interactive Dashboard: Displays active guards, tool counts & version status
/agyfleet doctor     # Autonomous Diagnostics: Probes daemon connectivity, tool manifests & hardlinks
/agyfleet update     # Smart Differential Updater: Compares local vs remote versions with y/n confirmation
/agyfleet rollback   # Instant Recovery: Reverts to previous configuration snapshot in <500ms
/agyfleet clean      # Symmetrical Teardown: Offline teardown via local uninstall.js copy
/agyfleet?           # Quickstart cheat-sheet, legal notice & privacy attestation (Unix: agyfleet_help)
```

---

## 6. Smart Differential Update Protocol

Unlike naive scripts that overwrite files indiscriminately, `/agyfleet update` implements a non-destructive differential verification protocol:
1. **Local Estate Hash Scan**: Sub-millisecond scan of local server files in `~/.gemini/mcp-servers/` and extraction of version identifiers.
2. **Upstream Remote Diffing**: Fetches upstream release files from GitHub Gists (supporting immutable `--rev <sha>` revision pinning and optional `meta.sha256` manifest verification).
3. **Interactive Change Discovery**: If all guards are current, exits cleanly. If an update is available, displays a visual diff showing the exact version increment and technical changes.
4. **Explicit `(y/n)` Acceptance Gate**: Prompts the user per updated component. If declined (`n`), touches nothing. If accepted (`y`), stages, SHA-256 verifies, syntax-checks, and promotes the update with automatic rollback snapshot preservation.

---

## 7. Autonomous Suite Doctor Specification

The `/agyfleet doctor` diagnostic pipeline executes five deterministic checks (failing truthfully with non-zero exit code when any check fails):
1. **Daemon Connectivity**: Spawns each registered MCP via standard input/output (`stdio`) and requires a real JSON-RPC 2.0 `initialize` response (`responded === true`) within the handshake timeout.
2. **Tool Schema Validation**: Validates deployed `.json` tool schemas (`name` + `parameters`) on disk against all registered tools declared in `FLEET_MANIFEST` (`58` active tools across the three active servers: `27` + `9` + `22`, with legacy `session-guard` Superseded and torn down on upgrade).
3. **Hardlink Integrity**: Inspects local `AGENTS.md` in the active working directory and fails if `nlink === 1` (standalone copy rather than hardlink); passes when hardlinked (`nlink > 1`) or unmanaged.
4. **Developer Toolchain Path Audit**: Verifies Node.js runtime `>= v18` (required) and checks system `PATH` for optional `rg` (Ripgrep, with native Node fallback if absent).
5. **Config JSON Sanitisation**: Verifies that `mcp_config.json` exists, parses as valid JSON without corruption, and has at least one registered Fleet Guard (`registered.length > 0`).

---

## 8. Symmetrical 1-Line Teardown (`uninstall.js`)

In accordance with the Mandatory Paired Constraint standard, a turnkey uninstaller is bundled beside `fleet-manager.js` and published standalone:
```bash
curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d/raw/uninstall.js | node
```
- Terminates only running fleet `node` daemon processes inside `~/.gemini/mcp-servers/` (`SIGTERM` before `SIGKILL` on Unix).
- Surgically purges fleet entries from `mcp_config.json` while preserving all user-installed third-party tools.
- Excises both PowerShell (`/agyfleet`) and POSIX Unix (`agyfleet`, `agyfleet_help`, `agy_fleet`) shell helper blocks from user profiles.
- Purges `~/.gemini/mcp-servers/` while preserving emergency safety snapshots in `~/.gemini/.mcp-suite-backups/`.
- Emits a clean post-flight verification scorecard exiting with code `0`.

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
