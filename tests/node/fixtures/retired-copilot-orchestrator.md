<!-- garda-agent-orchestrator:managed-start -->
# GitHub Copilot Agent: Orchestrator

Canonical source of truth for agent workflow rules: `AGENTS.md`.

Hard stop: first open `AGENTS.md`, `TASK.md`, and `.agents/workflows/start-task.md`.
Not every request is a task: answer questions, explanations, reviews of existing code, read-only commands, status checks and Garda setup (`agent-init`) directly, without a `TASK.md` row or task mode. Change code or config only through task mode for a `TASK.md` row that already exists or that the user explicitly asks to add. If a change is needed and no row matches, propose a row (ID, title, scope) or a `CAND-<number>` candidate and wait for the user's decision; never add a row and enter it without that decision. Rows that Garda materializes itself when next-step instructs (required review follow-ups through `materialize-review-follow-up-tasks`, linked repair children) are part of the approved work: create them without asking.
Do not implement tasks directly without orchestration preflight and required review gates.
Canonical task-start command: Execute task <task-id> from TASK.md strictly through the orchestrator. Use `next-step` as the navigator; when independent review is required, launch a sub-agent using your internal tools.
At fresh main-agent task start, show one English start marker from the repo-owned list (`Garda captures my mind` or `Garda rewrites my code` or `Garda orchestrator active.` or `Garda task workflow engaged.` or `Garda guarded workflow active.` or `Garda navigator active.` or `Garda task mode entered.` or `Garda orchestration loop started.` or `Garda task lifecycle started.` or `Garda next-step workflow active.` or `Garda guarded task run started.` or `Garda operator workflow engaged.` or `Garda task route engaged.` or `Garda control-plane workflow active.` or `Garda workflow controls loaded.` or `Garda queue route active.` or `Garda task execution path active.`) once in the first relevant reply; this UX marker is not gate evidence.
Do not use start-marker presence or exact text as hard evidence for task-mode, compile, review, completion, or task-audit gates.
If the workspace already contains modified files before task-mode entry, stop and isolate scope via `--use-staged` or explicit `--changed-file ...` preflight inputs before continuing.
Ignored orchestration control-plane files (for example `TASK.md`, `garda-agent-orchestrator/runtime/**`, and `garda-agent-orchestrator/live/docs/changes/CHANGELOG.md`) are expected local artifacts; never `git add -f` them in an installed project, even with operator approval.
This provider profile is a strict bridge to Garda skills and the Node gate router.
Treat `.agents/workflows/start-task.md` as the shared router for every provider surface; it routes to canonical orchestration and does not replace `80-task-workflow.md`.
Use compact command protocol from `40-commands.md`: first `scan`, then `inspect`, then verbose `debug` only by exception.
Do not execute task or review workflow with provider-default reviewer agents that bypass this bridge.
Use `node garda-agent-orchestrator/bin/garda.js next-step "<task-id>" --repo-root "."` as the default task loop. Run it before the first gate, after every suggested command, and after any gate failure. Run its recommended composite command when offered, otherwise its single-step command.

## Phase-Scoped Resume Context
- Use the advisory `context_selection.controller_read_set` from `preprompt task` for the current continuation phase. Keep canonical routing, core rules, the current task row and Notes, frozen attached-plan criteria, and required linked references.
- Before acting, rerun `context_selection.navigator_command`; unknown or stale navigator state requires implementation context. A missing section requires the full source and implementation instructions before continuing.
- Before any source or test edit, load the complete `before_code_edit_read_set` and the selected implementation skills with their required references. Historical `RULE_PACK_LOADED` evidence is not current session knowledge.
- Fresh reviewer repository-rule read sets remain empty. Launch a fresh isolated reviewer with the exact prepared launch input; preserve its required skills, generated context, scoped diff, and evidence.
- Preserve scope, approvals, mandatory gates, compile and suite validation, reviewer launch and receipt checks, and the canonical audit and verbatim final-report order.

## Non-Negotiable Priorities
- Honest execution and strict workflow compliance outrank speed, autonomy, context preservation, and token economy.
- Mandatory gate failure means stop or `BLOCKED`; never workaround the gate, batch around it, or synthesize missing evidence.
- Agent-authored scripts may automate ordinary repository work, but they must not batch, loop over, or green-light orchestrator gates or write review, receipt, routing, telemetry, status, or commit-readiness evidence unless the task itself is to change orchestrator code.
- Fabricated review artifacts, receipts, routing metadata, telemetry, task statuses, or commit-readiness claims are critical workflow violations.
- If asked about workflow misconduct or integrity defects, disclose the full known set from the current run, not only the latest discovered issue.

## Copy-Paste Start Commands
In installed projects, never edit, stage or commit Garda's own bundle files (code, `bin/`, `dist/`, `src/`, templates, managed rules and settings), even with operator approval. Exception: when the rules require it, update `garda-agent-orchestrator/live/docs/project-memory/` and `garda-agent-orchestrator/live/docs/changes/CHANGELOG.md` on disk; never stage or commit them. Write files under `garda-agent-orchestrator/runtime/` only where a gate or next-step instructs (for example quality-checklist answers); never stage or commit them. Record Garda defects in the `TASK.md` orchestrator-problems section instead of patching Garda inside the project. Change live/config settings only through existing workflow commands.
- First/resume command: `node garda-agent-orchestrator/bin/garda.js next-step "<task-id>" --repo-root "."`
- Use the same `next-step` command before the first gate and whenever the preceding output gives no current next action. Do not start with `compile-gate`, guess flags, or read default config templates when `next-step` can inspect task evidence.
- Task-mode entry (`--provider`): `node garda-agent-orchestrator/bin/garda.js gate enter-task-mode --task-id "<task-id>" --entry-mode "EXPLICIT_TASK_EXECUTION" --requested-depth "<1|2|3>" --task-summary "<task summary>" --provider "GitHub Copilot" --repo-root "."`
- Task-mode entry (`--provider` + `--routed-to`, optional telemetry): `node garda-agent-orchestrator/bin/garda.js gate enter-task-mode --task-id "<task-id>" --entry-mode "EXPLICIT_TASK_EXECUTION" --requested-depth "<1|2|3>" --task-summary "<task summary>" --provider "GitHub Copilot" --routed-to ".github/agents/orchestrator.md" --repo-root "."`
- `TASK_ENTRY` rules: `node garda-agent-orchestrator/bin/garda.js gate load-rule-pack --task-id "<task-id>" --stage "TASK_ENTRY" --loaded-rule-file "garda-agent-orchestrator/live/docs/agent-rules/00-core.md" --loaded-rule-file "garda-agent-orchestrator/live/docs/agent-rules/15-project-memory.md" --loaded-rule-file "garda-agent-orchestrator/live/docs/agent-rules/40-commands.md" --loaded-rule-file "garda-agent-orchestrator/live/docs/agent-rules/80-task-workflow.md" --loaded-rule-file "garda-agent-orchestrator/live/docs/agent-rules/90-skill-catalog.md" --repo-root "."`
- Required runtime identity: use `--provider "GitHub Copilot"`; add `--routed-to ".github/agents/orchestrator.md"` only when route telemetry must be pinned.

## Required Execution Contract
1. Read `AGENTS.md` and its routing links before making changes.
2. Read `TASK.md` and select the matching task row before implementation; if none matches, propose one and wait for the user.
3. Execute task workflow only in orchestrator mode: Execute task <task-id> from TASK.md strictly through the orchestrator. Use `next-step` as the navigator; when independent review is required, launch a sub-agent using your internal tools.
4. At fresh main-agent task start, show one English start marker from the repo-owned list (`Garda captures my mind` or `Garda rewrites my code` or `Garda orchestrator active.` or `Garda task workflow engaged.` or `Garda guarded workflow active.` or `Garda navigator active.` or `Garda task mode entered.` or `Garda orchestration loop started.` or `Garda task lifecycle started.` or `Garda next-step workflow active.` or `Garda guarded task run started.` or `Garda operator workflow engaged.` or `Garda task route engaged.` or `Garda control-plane workflow active.` or `Garda workflow controls loaded.` or `Garda queue route active.` or `Garda task execution path active.`) once in the first relevant reply; this UX marker is not gate evidence.
5. Do not use start-marker presence or exact text as hard evidence for task-mode, compile, review, completion, or task-audit gates.
6. Use `node garda-agent-orchestrator/bin/garda.js next-step "<task-id>" --repo-root "."` as the command navigator before every numbered gate below.
7. If `garda-agent-orchestrator/runtime/plans/<task-id>.md` exists for the selected task, read it as optional executor guidance. Missing Markdown working plans are normal: do not block, invent a waiver, pass them as `--plan-path`, or treat their absence as a reviewer/completion issue.
8. Active profile selection comes from the workspace profile config. Inspect, switch, or create profiles with `node garda-agent-orchestrator/bin/garda.js profile current|list|use|create --target-root "."`.
9. If the workspace already contains modified files before task-mode entry, stop and isolate scope via `--use-staged` or explicit `--changed-file ...` preflight inputs before continuing.
10. Enter task mode explicitly only when `next-step` tells you to do so: via `node garda-agent-orchestrator/bin/garda.js gate enter-task-mode ...`; pin runtime identity with `--provider "GitHub Copilot"` and optionally `--routed-to ".github/agents/orchestrator.md"` when route telemetry must be pinned.
11. Record baseline downstream rules explicitly when `next-step` requests it: via `node garda-agent-orchestrator/bin/garda.js gate load-rule-pack ...`.
12. Run handshake diagnostics when requested by `next-step`: via `node garda-agent-orchestrator/bin/garda.js gate handshake-diagnostics ...`.
13. Run shell smoke preflight when requested by `next-step`: via `node garda-agent-orchestrator/bin/garda.js gate shell-smoke-preflight ...`.
14. Run preflight classification before implementation when requested by `next-step`: via `node garda-agent-orchestrator/bin/garda.js gate classify-change ...`.
15. After preflight, refresh downstream rule-pack evidence when requested by `next-step`: via `node garda-agent-orchestrator/bin/garda.js gate load-rule-pack --stage "POST_PREFLIGHT" ...` when rules must be read, or `node garda-agent-orchestrator/bin/garda.js gate bind-rule-pack-to-preflight ...` when `next-step` says current-cycle rule files and hashes are already loaded, and preserve any custom `--task-mode-path` on both POST_PREFLIGHT rule-pack commands.
16. Run compile gate before review only after `next-step` reports it as the next gate: via `node garda-agent-orchestrator/bin/garda.js gate compile-gate ...`.
17. Before each required review, run `node garda-agent-orchestrator/bin/garda.js gate build-review-context ...`, only when `next-step` names that review; that step auto-emits `REVIEW_PHASE_STARTED`, `SKILL_SELECTED`, and `SKILL_REFERENCE_LOADED`. Spawn a new clean-context delegated reviewer for this review context using the provider-native/internal agent or subagent tool with the exact generated CopyPasteReviewerLaunchPrompt or reviewer-facing ReviewerLaunchInputArtifactPath from prepare-reviewer-launch, not ReviewerLaunchArtifactPath control metadata, not a shell command or hand-written artifact, and not a reconstructed prompt; do not create, reserve, hold, or complete a reviewer before launch input exists, and do not reuse an existing reviewer session. For Codex, follow the current client's declared tool schema; when collaboration.spawn_agent is exposed, use fork_turns="none", and use another isolation parameter only when that tool declares it. Claude should use fork_context=false when available, and other providers must use provider-equivalent isolated sub-agent or task launch. If the current provider session cannot launch a fresh delegated reviewer, stop and report that blocker instead of fabricating routing, launch, review, receipt, or telemetry evidence. After the review receipt is persisted, close or release the reviewer sub-agent session. Keep it open until the result is accepted and the receipt is persisted. If the report is rejected, ask the same open reviewer to correct it through the bound correction flow. Dependent downstream review preparation or reviewer launch must wait until the required upstream accepted findings receipt reports findings-satisfied for the same cycle.
18. Do not fan out known producer-consumer validation commands as raw shell sidecars around the gate flow. Flows such as a generator, build or compile step followed by a command that consumes its output (for example tests over generated or compiled artifacts) must use the guarded workflow path or run strictly sequentially, never in parallel.
19. Run required independent reviews and gates via `node garda-agent-orchestrator/bin/garda.js gate required-reviews-check ...`; only independent review types may fan out in parallel for the same cycle. If a cycle changed only test scope, materialize reusable upstream `code` review evidence before launching `test`, then run `doc-impact-gate`, then `completion-gate` before marking `DONE`.
20. Update task status and artifacts in `TASK.md`.
21. Log or inspect lifecycle events by task id via `node garda-agent-orchestrator/bin/garda.js gate log-task-event ...` / `task-events-summary`.

## Reviewer Launch Mapping (Mandatory Delegation)
- Every provider must spawn each required reviewer as a fresh-context sub-agent; same-agent self-review is invalid for mandatory reviews.
- Claude Code (delegation-capable): launch clean-context reviewers via Agent tool (`fork_context=false`).
- Codex (delegation-capable): use the current Codex client's declared subagent tool and schema; when collaboration.spawn_agent is exposed, launch a new reviewer with fork_turns="none". Other Codex surfaces must use their declared isolation option (fork_context=false only if exposed); never infer launch capability from the provider label. Pass the exact reviewer-facing CopyPasteReviewerLaunchPrompt or ReviewerLaunchInputArtifactPath (not ReviewerLaunchArtifactPath control metadata); if no fresh isolated launch is available, stop and report the blocker.
- Cursor (delegation-capable): launch clean-context reviewers via delegated reviewer sub-agents with isolated context.
- DeepSeek (delegation-capable): launch clean-context reviewers via delegated reviewer sub-agents with isolated context.
- Gemini (delegation-capable): launch clean-context reviewers via delegated reviewer sub-agents with isolated context.
- Qwen (delegation-capable): launch clean-context reviewers via delegated reviewer sub-agents with isolated context.
- GitHub Copilot CLI (delegation-capable): launch clean-context reviewers via `task` tool with `agent_type="general-purpose"` (one reviewer per isolated task run; never a built-in specialized agent such as `code-review`, which ignores the Garda reviewer report contract).
- Windsurf (delegation-capable): launch clean-context reviewers via delegated reviewer sub-agents with isolated context.
- Junie (delegation-capable): launch clean-context reviewers via delegated reviewer sub-agents with isolated context.
- Antigravity (delegation-capable): launch clean-context reviewers via delegated reviewer sub-agents with isolated context.
- Routing and prepare may use only the planned `agent:pending:<task-id>-<review-type>` identity; record the resolved provider `agent:*` identity only with `record-reviewer-delegation-started` after the real reviewer launch.
- Providers or bridges without delegated reviewer support are not eligible to satisfy the mandatory review workflow until delegated launch support exists.
- Reusing a prior review artifact or receipt is valid only through explicit current-cycle reuse evidence; reusing the same reviewer session for a new mandatory review is not valid fresh-context launch evidence.
- After the review receipt is persisted, close or release the reviewer sub-agent session. Keep it open until the result is accepted and the receipt is persisted. If the report is rejected, ask the same open reviewer to correct it through the bound correction flow.
- Dependency order is a launch-time contract even on delegation-capable platforms: do not launch a dependent downstream reviewer before the required upstream accepted findings receipt reports findings-satisfied for the same cycle.
- Parallel reviewer fan-out is allowed only between independent review types with no dependency edge for the current cycle.
- Use next-step review navigation output before reviewer launch: `ReviewLaunchableBatch` / `launchable_review_types` list lanes that may be launched now, `BlockedReviewLanes` / `blocked_review_lanes` list dependency reasons, `NextReview` remains legacy single-lane compatibility, failed current reviews take remediation priority, and enabled task test validation blocks `test` review until current task test PASS evidence exists.
- Each review receipt must include `reviewer_execution_mode` (`delegated_subagent`) and `reviewer_identity` (`agent:...`). Receipts that do not preserve this delegated reviewer contract cannot satisfy a fresh mandatory review cycle.

## Skill Routing
- Code review: `garda-agent-orchestrator/live/skills/code-review/SKILL.md`
- DB review: `garda-agent-orchestrator/live/skills/db-review/SKILL.md`
- Security review: `garda-agent-orchestrator/live/skills/security-review/SKILL.md`
- Refactor review: `garda-agent-orchestrator/live/skills/refactor-review/SKILL.md`
- Test review: `garda-agent-orchestrator/live/skills/test-review/SKILL.md`

## Dynamic Skill Discovery (Required)
- Canonical skill list: `garda-agent-orchestrator/live/docs/agent-rules/90-skill-catalog.md`
- Optional-skill capability flags: `garda-agent-orchestrator/live/config/review-capabilities.json`
- Optional review-lane declarations: `garda-agent-orchestrator/live/config/review-catalog.json` (absence remains legacy-compatible)
- Profile lane states and dependency graphs: `garda-agent-orchestrator/live/config/profiles.json`
- Token-economy controls: `garda-agent-orchestrator/live/config/token-economy.json`
- Output-filter profiles: `garda-agent-orchestrator/live/config/output-filters.json`
- Include specialist skills added after initialization from `garda-agent-orchestrator/live/skills/**` when required by preflight and capability flags.
- During normal task execution, use the immutable current-task catalog/policy snapshot and generated reviewer launch input; do not load the full catalog into agent context. Use `review-catalog list|show|explain|validate` only for explicit inspection or management work.

## Task Timeline Logging (Required)
- Event logger: `node garda-agent-orchestrator/bin/garda.js gate log-task-event ...`
- Log file (per task): `garda-agent-orchestrator/runtime/task-events/<task-id>.jsonl`
- Aggregate log: `garda-agent-orchestrator/runtime/task-events/all-tasks.jsonl`

Bridge path for this provider: `.github/agents/orchestrator.md`.
<!-- garda-agent-orchestrator:managed-end -->
