# Antigravity Enterprise MCP Fleet

[![3-OS CI](https://github.com/Tom-Zafred/antigravity-mcp-fleet/actions/workflows/ci.yml/badge.svg)](https://github.com/Tom-Zafred/antigravity-mcp-fleet/actions/workflows/ci.yml)

**Canonical Repository**: [https://github.com/Tom-Zafred/antigravity-mcp-fleet](https://github.com/Tom-Zafred/antigravity-mcp-fleet)
**Author**: Tom Zafred (`@Tom-Zafred`)
**Sponsor**: Biomed Systems Limited (UK) | [https://biobanking.co.uk/contact](https://biobanking.co.uk/contact)
**Runtime**: Node.js >= 22.5 (Node.js 24 LTS recommended; CI verified on Node.js 24 across Linux, macOS, and Windows) | Zero External Runtime Dependencies
**Licence**: MIT License (see [LICENSE](LICENSE) and [NOTICE](NOTICE))

A zero-dependency Model Context Protocol (MCP) engineering governance suite for Google Antigravity and compatible MCP clients. Every server runs over local stdio with zero third-party npm runtime dependencies, deterministic SHA-256 package checksum verification, and automated 3-OS continuous integration.

---

## Fleet Architecture Matrix (58 Active Registered Tools)

| Guard Server | Version | Tools | Core / Mode Notes | Primary Specification |
| --- | --- | --- | --- | --- |
| `workbench-guard` | `v1.12.0` | `27` | `--profile=core` exposes `15` essential tools for lean context budgets; read-only SQLite `plans.db` WAL manifest & receipt hydration, multi-wave `all_waves` & full-file Markdown em-dash/BOM XPLAN audit | [RFC-001](rfcs/Antigravity_RFC_Autonomous_Developer_Workbench.md) / [README](mcps/workbench-guard/README.md) |
| `session-guard` | `v2.10.1` | *Superseded* | Retained in-place as legacy package; all context watchdog, SEP-1865 cockpit, and `/migrate` handoff capabilities are consolidated into `planning-guard` `v7.0.0` | [RFC-002](rfcs/Antigravity_RFC_Session_Lifecycle_and_Context_Watchdog.md) / [README](mcps/session-guard/README.md) |
| `planning-guard` | `v7.0.1` | `9` | Flat 185-File Acyclic DAG, SQLite `plans.db` v8 (SQLite-only default, guarded DAG & append-only kernel triggers, `audit_chain` tamper sentry, `file_hash_cache`, `plan_archives`, V1 boundary auto-handoffs) & ANIR-ISA v5.0 Plan VM (`STRICT` tables, wave-scoped snapshots, WAL pool, `step_deps` Step DAG, `workspace_state` SSOT, `defect_history_fts` FTS5 defect memory, opt-in `plan_view.md`), `9` CQRS tools (+14 compat aliases = `23` `TOOL_HANDLERS`), `--profile=session` (`3` tools, 1 eager `<=650B`), `5` frozen `PUBLIC_API_EXPORTS`, Stage-1 `PreToolUse` hook, `planning_archive`, `planning_get_step`, `planning_session`, `planning_cockpit`, Turn-0 halt, `checksums.json` auto-companion, post-job `VACUUM`, Zero-Nit P0/P1/P2 gate, SQLite HMAC v2 receipts, defect ledger | [RFC-003](rfcs/Antigravity_RFC_Two_Stage_Planning_and_Alignment.md) / [README](mcps/planning-guard/README.md) |
| `governance-guard` | `v1.8.0` | `22` | Multi-repository rule families, hardlink or `AGY_GOVERNANCE_SYNC_MODE=copy-hash` projection, atomic rollback | [RFC-004](rfcs/Antigravity_RFC_Enterprise_Rule_Governance_Engine.md) / [README](mcps/governance-guard/README.md) |
| **Universal Fleet Suite (`/agyfleet`)** | `v3.0.0` | `58` active | Single-engine 3-guard active fleet installer (`27 + 9 + 22`), manifest parity verifier, legacy RFC-002 teardown, and clean uninstaller | [Fleet Spec](rfcs/Antigravity_Universal_Fleet_Suite.md) / [Bundle README](bundle/README.md) |

### Adversarial Verification Reference Fixture

- [tests/adversarial_verification_fixture.mjs](tests/adversarial_verification_fixture.mjs) (`v1.1.0`): Standalone zero-dependency Node.js test fixture demonstrating negative-control mutation probes, recursive tree digest drift detection (including manifests and whitelisted configuration dotfiles), contextual receipt authority binding, and ephemeral 256-bit CSPRNG runtime secret isolation (`EPHEMERAL_RUNTIME_SECRET`).

---

## Quickstart Installation

### Install the Full Fleet (Local Clone)

```bash
git clone https://github.com/Tom-Zafred/antigravity-mcp-fleet.git
cd antigravity-mcp-fleet
node bundle/install.js
```

To install a single standalone MCP server without touching the rest of the fleet:

```bash
node mcps/workbench-guard/install.js
node mcps/session-guard/install.js
node mcps/planning-guard/install.js
node mcps/governance-guard/install.js
```

Set `AGY_SKIP_MCP_REFRESH=1` in headless or CI environments to skip the local IDE loopback MCP refresh step.

### Lean Tool Surface & Cross-Filesystem Sync Options

- **Lean workbench profile (`15` tools instead of `27`)**: launch `mcps/workbench-guard/server.js --profile=core` (or set `AGY_WORKBENCH_PROFILE=core`).
- **Cross-filesystem / Windows / container rule projection**: set `AGY_GOVERNANCE_SYNC_MODE=copy-hash` so `governance-guard` synchronises managed rule projections via SHA-256 content parity without requiring filesystem hardlinks.

---

## Local 3-OS Verification Commands

Every commit and pull request executes the exact verification matrix below on `ubuntu-latest`, `macos-latest`, and `windows-latest` via [.github/workflows/ci.yml](.github/workflows/ci.yml):

```bash
# 1. Public honesty gate, live stdio tool counts, core profile & 4/4 SHA-256 checksums
node scripts/verify_public_fleet.js

# 2. Adversarial verification negative-control fixture (6 test cases)
node tests/adversarial_verification_fixture.mjs

# 3. Full per-guard verification suites
node mcps/workbench-guard/verify.js
node mcps/session-guard/verify.js
node mcps/planning-guard/verify.js
node mcps/governance-guard/verify.js
```

---

## Threat Model & Security Boundaries

All security and governance claims in this repository are bounded strictly to local process execution and deterministic host-side verification:

| Boundary / Control | What It Enforces | Explicit Limitation / Non-Goal |
| --- | --- | --- |
| **Package Integrity (`checksums.json`)** | Fail-closed LF-normalised SHA-256 checksum verification inside every standalone `install.js` against its bundled `checksums.json`; any 1-byte tamper raises `CHECKSUM_MISMATCH`. | Protects against transport corruption or mismatched file fetches; does not replace upstream GitHub account 2FA or OS code-signing. |
| **Execution Gate (`planning-guard`)** | Deterministic state machine separating Stage 1 planning (`AWAITING_APPROVAL`) from Stage 2 mutation, backed by per-step tree-hash checks and HMAC-SHA256 receipts. | Process-level workflow guardrail for compliant MCP hosts; a user or host with direct local shell access can always edit files outside MCP tools. |
| **Rule Sync (`governance-guard`)** | Atomic, versioned rule projections across registered repositories using hardlinks or `copy-hash` mode with one-command rollback. | Governs local workspace rule files; does not replace remote VCS branch protection or server-side CI policy checks. |
| **Ephemeral Fixture Secrets** | `tests/adversarial_verification_fixture.mjs` derives `EPHEMERAL_RUNTIME_SECRET` from `AGY_FIXTURE_RECEIPT_KEY` or `crypto.randomBytes(32)` per run. | Demonstration and test harness only; production deployments must supply host-isolated key material via OS keychain or environment isolation. |
| **Zero-Dependency Runtime** | All 3 active MCP servers (plus legacy RFC-002) and installers run exclusively on built-in Node.js modules with zero `eval()` calls and zero `kill -9` process termination commands. | Relies on the integrity of the host Node.js binary and local operating system account permissions. |

---

## Upstream GitHub Gist Mirror Directory (All 6 Public Gists)

All 6 canonical Gist mirrors remain synchronised alongside this repository:

| # | Component | Gist ID | Direct Link |
| --- | --- | --- | --- |
| 1 | `RFC-001` (`workbench-guard` v1.12.0) | `770b1de81b74670f778be1375a3322a7` | [gist.github.com/Tom-Zafred/770b1de81b74670f778be1375a3322a7](https://gist.github.com/Tom-Zafred/770b1de81b74670f778be1375a3322a7) |
| 2 | `RFC-002` (`session-guard` v2.10.1) | `fd61ce85b081e43de5c3d36fb976e5c6` | [gist.github.com/Tom-Zafred/fd61ce85b081e43de5c3d36fb976e5c6](https://gist.github.com/Tom-Zafred/fd61ce85b081e43de5c3d36fb976e5c6) |
| 3 | `RFC-003` (`planning-guard` v7.0.1) | `8b9baeb32cb2451c2c4d115a4e49ae8e` | [gist.github.com/Tom-Zafred/8b9baeb32cb2451c2c4d115a4e49ae8e](https://gist.github.com/Tom-Zafred/8b9baeb32cb2451c2c4d115a4e49ae8e) |
| 4 | `RFC-004` (`governance-guard` v1.8.0) | `7be8e3efcf9b76d27945eaa3dc44ae49` | [gist.github.com/Tom-Zafred/7be8e3efcf9b76d27945eaa3dc44ae49](https://gist.github.com/Tom-Zafred/7be8e3efcf9b76d27945eaa3dc44ae49) |
| 5 | Universal Fleet Suite (`/agyfleet` v3.0.0) | `e8529ed33c82a4831912de120042cf9d` | [gist.github.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d](https://gist.github.com/Tom-Zafred/e8529ed33c82a4831912de120042cf9d) |
| 6 | Adversarial Verification Fixture (`v1.1.0`) | `6fd92cfee53d48fcfe10b8cf31689020` | [gist.github.com/Tom-Zafred/6fd92cfee53d48fcfe10b8cf31689020](https://gist.github.com/Tom-Zafred/6fd92cfee53d48fcfe10b8cf31689020) |

---

## Attribution & Sponsorship

Authored and maintained by **Tom Zafred** (`@Tom-Zafred`), Principal Architect at **Biomed Systems Limited (UK)**.
Enquiries and enterprise engineering collaboration: [https://biobanking.co.uk/contact](https://biobanking.co.uk/contact)
