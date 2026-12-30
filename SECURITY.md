# Security Policy

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately via the Biomed Systems Limited contact portal:

- **Security Contact Portal**: [https://biobanking.co.uk/contact](https://biobanking.co.uk/contact)

Please do **not** open public GitHub issues or pull requests for undisclosed security findings. GitHub Private Vulnerability Reporting (PVR) is intentionally disabled on this repository to guarantee reliable email delivery through our monitored intake channel, and no direct email addresses are published in repository metadata.

When submitting a report, please include:

- The affected package and version (for example, `planning-guard`, `workbench-guard`, `governance-guard`, or `bundle/install.js`).
- A concise description of the issue, security impact, and minimal reproduction steps.
- Any suggested remediation or regression test case, if available.

## Supported Versions

Security fixes are maintained for the active three-guard fleet and Universal Fleet Suite installer:

| Package | Supported Versions | Status |
| --- | --- | --- |
| `planning-guard` | `>= 7.0.1` | Supported (active) |
| `workbench-guard` | `>= 1.12.0` | Supported (active) |
| `governance-guard` | `>= 1.8.0` | Supported (active) |
| Universal Fleet Suite (`bundle/`) | `>= 3.0.0` | Supported (active) |
| `session-guard` | `2.x` | Legacy / Superseded by `planning-guard` |

## Response Targets & Disclosure Process

- **Initial acknowledgement**: Within 48 hours of receipt via the contact portal.
- **Triage & remediation target**: Confirmed high-severity issues are prioritised for a coordinated patch and regression gate within 7 calendar days.
- **Attribution & credit**: Researchers may opt in to public credit in the resulting GitHub Security Advisory (GHSA) and release notes once a fix is published.

## Community Open-Source & No Bug Bounty

This repository is maintained as a community MIT-licensed open-source toolkit for public benefit. We do not operate a paid bug bounty programme and cannot offer monetary rewards for vulnerability disclosures. Responsible reports that improve the security of the fleet are warmly welcomed and credited publicly where requested.

## Acknowledgements

Thank you to **kta1kri** ([https://github.com/kta1kri](https://github.com/kta1kri)) for reporting the `planning_safe_write_file` workspace-boundary bypass and Linux case-sensitivity edge case.

## Inspect-Before-Run & Supply-Chain Verification

This repository ships zero external runtime npm dependencies and includes deterministic SHA-256 package manifests (`checksums.json`) for every guard server. Before installing or upgrading in any environment, we recommend inspecting the source from a local clone rather than piping remote scripts into a shell:

```bash
git clone https://github.com/Tom-Zafred/antigravity-mcp-fleet.git
cd antigravity-mcp-fleet
node scripts/verify_public_fleet.js
node bundle/install.js
```
