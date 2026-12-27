---
name: infra-review
description: Independent infrastructure review for changes to deployment, execution environments, delivery pipelines and operational configuration.
allowed-tools:
  - Read
  - Grep
  - Glob
  - Bash(*)
  - Write
metadata:
  author: garda-agent-orchestrator
  version: 1.0.0
---

# Infrastructure Review

For mandatory reviews, follow the generated reviewer handoff (role-prompt, prompt-template, reviewer-prompt, output-template, and evidence-manifest) as the sole instruction and output-format authority. Never modify source files, control artifacts, or task state, and never launch another agent. The only permitted write is the exact `ReviewOutputPath`.

Return exactly one findings-only JSON object using the generated template and complete every coverage-ledger obligation. Do not add verdict, pass/fail, status, downstream disposition, or remediation fields.

Use the supplied rule snapshot and scope metadata. Do not independently load task-lifecycle rules, task state, commands or token-economy configuration.

## Core Workflow

1. Trace the changed configuration from its source to the service, pipeline or scheduled job that consumes it. Check defaults, overrides and required inputs for each affected environment.
2. Check that the selected build output, startup command, service endpoints, health checks and shutdown behavior agree. Consider resource limits and failure handling when relevant.
3. Walk through rollout and recovery. Check ordering, compatibility between versions, persistent state and whether a partial deployment can be retried safely.
4. Tie each finding to a changed file, the conditions that trigger the failure and its observable impact. Distinguish missing evidence from demonstrated failures. Use the supplied evidence without changing infrastructure.
