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

## 1. Overview & Architecture

The **Antigravity Universal Fleet Suite (`/agyfleet`)** is an enterprise-grade meta-installer, lifecycle manager, and defensive shield provisioning the **3-guard active Model Context Protocol (MCP) fleet** (`58` active registered tools in total = `27 + 9 + 22`), while retaining legacy `session-guard` (`RFC-002` `v2.10.1`, Superseded) strictly for safe teardown and migration compatibility:

```text
================================================================================
                 THE 3-GUARD ACTIVE ANTIGRAVITY DEFENSIVE FLEET
================================================================================
  1. workbench-guard   (v1.12.0) [RFC-001] -> 27 Tools | Codebase Studio, Diff-Scoped Gate, BOM/CRLF Minimiser, 256-bit HMAC Receipts & Multi-Wave XPLAN Audit
  2. planning-guard    (v7.0.1)  [RFC-003] ->  9 Tools | Flat 185-File Acyclic DAG, SQLite plans.db v8, V1-V4 Session Lifecycle, SEP-1865 Cockpit, --profile=session (+14 compat aliases, 5 frozen PUBLIC_API_EXPORTS) & Auto-VACUUM
  3. governance-guard  (v1.8.0)  [RFC-004] -> 22 Tools | Pure-Google Neon/Hydrogen ANIR Rule Engine & Clean Stdio-EOF IPC Shutdown
  [Legacy / Superseded] session-guard (v2.10.1) [RFC-002] -> Consolidated into planning-guard v7.0.0 (retained in-place for legacy teardown & migration)
```

Every guard operates as a **deterministic control plane wrapping a probabilistic LLM** and remains **100% standalone, self-contained, and decoupled**. The suite provides unified 1-line installation, smart differential updates, 5-point health diagnostics, and symmetrical 1-line teardown without external npm packages or administrator privileges.

### Epistemic Truth Attestation & Verification Controls
- **Real 256-Bit HMAC-SHA-256 Receipts**: `workbench-guard` (`server.js`) and `planning-guard` (`pg_state.js`, `pg_handlers.js`) sign execution receipts with `crypto.createHmac('sha256', key)` (64-character hex) using an atomic `0o600` 32-byte CSPRNG secret (`~/.gemini/antigravity/spine/.receipt_key`, overridable via `AGY_RECEIPT_KEY`) and constant-time `crypto.timingSafeEqual` verification.
- **Zero-`eval()` Schema Introspection**: `bundle/install.js` and all standalone installers extract tool schemas via live `stdio` JSON-RPC (`initialize` + `tools/list`, 4,000 ms timeout) instead of `eval()`.
- **SHA-256 Staging & Promotion Parity**: Downloaded or local staged assets are SHA-256 hashed, checked against optional `meta.sha256` manifest entries (`CHECKSUM_MISMATCH` aborts before promotion), syntax-checked via `node -c`, and re-verified by SHA-256 after copying into `~/.gemini/mcp-servers/`.

### Threat Model & Security Boundaries

| Threat / Failure Vector | Deterministic Mitigation Implemented | Explicit Security Boundary |
| :--- | :--- | :--- |
| **Forged or legacy 16-char test receipts** | Full 64-char HMAC-SHA-256 with `0o600` per-host CSPRNG key and `timingSafeEqual`; legacy 16-char HOME-salted hashes rejected (`BLOCKED_BY_FORGED_RECEIPT_SIGNATURE`) | Protects against unprivileged LLM/prompt fabrication; a local user or process owning `~/.gemini/` can read `.receipt_key` |
| **Untrusted code execution during schema extraction** | Zero `eval()` in installers and verifiers; schemas read exclusively via JSON-RPC `tools/list` over `stdio` | Assumes the downloaded or local `server.js` itself is trusted prior to execution |
| **Mutable upstream Gist URLs / partial downloads** | Staged temp directory + `--rev <sha>` immutable commit pinning + SHA-256 digest parity + `node -c` check before live promotion | Without `--rev` or `meta.sha256`, unpinned raw Gist URLs trust GitHub TLS transport at install/update time |
| **Unintended host IDE config or shell edits** | Claude Desktop registration is opt-in only (`--include-claude`); shell profile edits skip cleanly on `--no-profile`; backups saved prior to write | Modifies Antigravity configs (`~/.gemini/antigravity/mcp_config.json`, `~/.gemini/config/mcp_config.json`) unless `--dry-run` is passed |
| **Over-broad process termination on upgrade/teardown** | Daemon shutdown matches only `node` processes running inside `~/.gemini/mcp-servers/<guard>/server.js`, sending `SIGTERM` before `SIGKILL` on Unix | Processes running outside `~/.gemini/mcp-servers/` are never targeted |

---

## 2. 1-Line Turnkey Remote Installation

To install, configure, and register the defensive fleet:

```bash
# Windows PowerShell (Run as standard user, zero admin rights required):
curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d/raw/install.js | node

# Linux / macOS (Bash / Zsh):
curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d/raw/install.js | node
```

### Headless, Pinned & Opt-In Flags:
```bash
# Non-interactive CI/CD install (skips interactive prompts):
curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d/raw/install.js | node -- -y

# Dry-run simulation (zero disk writes), pinned Gist revision, skip shell profile, opt into Claude Desktop:
node install.js --dry-run -y
node install.js -y --rev <gist_commit_sha> --no-profile --include-claude
```

---

## 3. Curated Installation Profiles

When run interactively, the installer presents four curated profiles:

```text
Select your Antigravity Fleet Profile:

  [1] Enterprise Platform (Recommended)  - All 3 Guards (RFC-001, RFC-003, RFC-004)
      - Full governance, planning & unified session gates, and search accelerator.

  [2] Minimalist Token Shield            - 1 Guard (RFC-003 unified w/ RFC-002)
      - Unified Context Watchdog + Two-Stage Gate only. Stops runaway loop billing.

  [3] Performance Workbench              - 2 Guards (RFC-001 + RFC-003 unified)
      - Sub-ms search, compiler gates, context watchdog & planning.

  [4] Custom Multi-Selection             - Manually toggle individual guards.
```

---

## 4. The Global `/agyfleet` Command

Unless `--no-profile` is passed, the installer binds PowerShell helpers (`/agyfleet`, `/agyfleet?`, `/agy-fleet`) in `$PROFILE` on Windows and strictly valid POSIX functions (`agyfleet`, `agyfleet_help`, `agy_fleet`) in `~/.bashrc` / `~/.zshrc` on Unix:

```bash
# Windows PowerShell:
/agyfleet            # Interactive Dashboard: Displays active guards & version status
/agyfleet doctor     # Autonomous Diagnostics: 5-point probe with truthful pass/fail status
/agyfleet update     # Smart Differential Updater: Local vs upstream diff with y/n gating
/agyfleet rollback   # Instant Recovery: Reverts to previous configuration snapshot in <500ms
/agyfleet clean      # Symmetrical Teardown: Offline teardown via local uninstall.js copy
/agyfleet?           # Quickstart cheat-sheet & legal/privacy notice

# Linux / macOS (POSIX Bash / Zsh):
agyfleet             # Dashboard (pass doctor | update | rollback | clean)
agyfleet_help        # Quickstart cheat-sheet & legal/privacy notice
```

---

## 5. Symmetrical 1-Line Teardown (`uninstall.js`)

During installation, `uninstall.js` is copied beside `fleet-manager.js` in `~/.gemini/mcp-servers/` so `/agyfleet clean` (`agyfleet clean`) works offline. To remove the fleet directly:

```bash
curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d/raw/uninstall.js | node
```

- Terminates only active fleet `node` daemon processes inside `~/.gemini/mcp-servers/` (`SIGTERM` before `SIGKILL` on Unix).
- Surgically purges fleet keys from `mcp_config.json` without touching third-party MCPs.
- Removes both PowerShell (`/agyfleet`) and POSIX Unix (`agyfleet` / `agyfleet_help`) shell helper blocks.
- Emits an autonomous post-flight verification scorecard.

---

## 6. Legal Notice & Limitation of Liability

```text
================================================================================
               LEGAL NOTICE & LIMITATION OF LIABILITY                           
================================================================================
Author: Tom Zafred | Research Sponsor: Biomed Systems Limited (UK)
Licence: MIT Licence (Open-Source)

DISCLAIMER OF WARRANTY & LIMITATION OF LIABILITY:
This software suite is provided "as is", without warranty of any kind, express or
implied, including but not limited to the warranties of merchantability, fitness
for a particular purpose, and non-infringement. 

In no event shall the author (Tom Zafred) or Biomed Systems Limited (UK) be held
liable for any claim, damages, data loss, compiler interruption, filesystem
modification, or other liability arising from the installation, execution, or
use of this software.

OPERATOR RESPONSIBILITY & SOVEREIGNTY:
The developer/operator retains sole responsibility for verifying code generation,
compiler outputs, system backups, and regulatory compliance.

🔒 PRIVACY GUARANTEE:
100% local stdio execution at runtime. Zero telemetry, zero usage tracking, zero runtime external pings (install/update fetches from GitHub only).
================================================================================
```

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
