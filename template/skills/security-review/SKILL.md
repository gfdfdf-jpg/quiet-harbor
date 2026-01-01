---
name: security-review
description: Independent security risk review with evidence-supported findings-only output. Use for requests like "security review", "auth review", "webhook hardening", "secret handling review", or when preflight requires security review. Do NOT use for non-security product design discussions.
allowed-tools:
  - Read
  - Grep
  - Glob
  - Bash(*)
  - Write
metadata:
  author: garda-agent-orchestrator
  version: 1.0.0
  runtime_requirement: Node.js 24 baseline for public CLI and gate commands
---

# Security Review

Use this skill to check that concrete security changes keep their protections: authorization integrity, handling of wrong or outdated input, and sensitive-data exposure.

For mandatory reviews, follow the generated reviewer handoff (role-prompt, prompt-template, reviewer-prompt, output-template, and evidence-manifest) as the sole instruction and output-format authority. Never modify source files, control artifacts, or task state, and never launch another agent. The only permitted write is the exact `ReviewOutputPath`.

Return exactly one findings-only JSON object using the generated template and complete every coverage-ledger obligation. Do not add verdict, pass/fail, status, downstream disposition, or remediation fields.

Use the supplied rule snapshot and scope metadata. Do not independently load task-lifecycle rules, task state, commands or token-economy configuration. Keep observations concise and within any output budget supplied in the handoff.

## Security Review Lenses
1. Apply `references/security-review-checklist.md` to changed trust boundaries. [OWASP Top 10:2025](https://owasp.org/Top10/2025/)
2. Inspect service-level authorization, resource ownership and tenant isolation, including checks applied after routing or identity changes.
3. For each changed boundary, read the changed code and its tests. Does the code check the data it receives, and what does it do when the data is missing, wrong, repeated, outdated or belongs to someone else? Include invalid identity, denied operations, cross-owner access, malformed input, repeated requests and evidence that does not match its record. Cite the affected boundary and consequence.
4. Inspect integrity-bound evidence and trust-boundary revalidation, including time-of-check/time-of-use and replay behavior where relevant.

If an existing exception is relevant, cite its supplied artifact and rule ID. Leave exception decisions to the controller.

Without a generated handoff, provide scoped advisory findings with severity and concrete evidence. State limitations and reserve review receipts, generated bindings and lifecycle decisions for Garda.
