# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| latest  | ✅        |

Only the latest published release receives security fixes.
Please upgrade older installations to the latest stable release.

The 2.0 release candidate does not change this policy. The proposed transition
would limit 1.x maintenance to security and critical correctness or data-loss
fixes for six calendar months after the first stable 2.0 release. This proposal
is pending approval. No end date has been set. The repository documents the
proposal in `docs/release-2.0-acceptance.md` under “Finite 1.x Maintenance Policy”.

## Repository Security Checks

Security, Secret Scanning and SBOM workflows accept only explicitly authorized
`workflow_dispatch` runs. The owner supplies the exact repository and full run
commit SHA, types `I authorize this selected run`, and selects the checks to run.
Pushes, pull requests, tags and schedules start no repository scans. Local scans
and optional pre-commit integration must also be invoked or configured explicitly.
Executed checks produce security evidence; their presence in the repository does
not prove that a commit was scanned. See `docs/manual-ci.md` in the [source repository](https://github.com/Garda-Studio/garda-agent-orchestrator) for manual CI selection
and [branch protection](docs/branch-protection.md) for authorization and enforcement.

## Reporting a Vulnerability

**Do not open a public issue for security vulnerabilities.**

Instead, report them privately through
[GitHub Security Advisories](https://github.com/Garda-Studio/garda-agent-orchestrator/security/advisories/new).

Please include:

- A description of the vulnerability and its potential impact.
- Steps to reproduce or a minimal proof-of-concept.
- The version(s) and environment affected.

You will receive an acknowledgement within **72 hours**.
We aim to publish a fix or mitigation within **14 days** of confirmed impact.

## Disclosure Policy

We follow [coordinated disclosure](https://en.wikipedia.org/wiki/Coordinated_vulnerability_disclosure).
Reporters are credited in the release notes unless they prefer to remain anonymous.

## Scope

This policy covers the `garda-agent-orchestrator` npm package, CLI,
and all code in this repository. Third-party dependencies are out of scope
but will be triaged if a report demonstrates transitive impact.
