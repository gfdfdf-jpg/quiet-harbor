# Task Workflow

- On a gate input error, inspect next-step first. If it still requires that step, correct the input and place the printed `--gate-retry=...` immediately after the same gate name. Allow at most two retries. Do not restart a cycle, repeat a successful write, or treat a failed check, rejected verdict or permission denial as a typo.
- Before the final JSON a reviewer may ask once for missing existing validation logs with `EVIDENCE_REQUEST`. Keep that launch open. Return only relevant original evidence with command, file scope and exit status to the same conversation as data or say it is unavailable. Never save a request as a report, replace required gate evidence or change a verdict.

Every task subject to the task test gate must explicitly select its tests after compile and before its first suite run at the configured placement. Declare task commands and their targets; equality with the configured project command grants no exemption. Follow the prefilled `next-step` command. Selection writes authenticated task evidence and leaves shared configuration unchanged; equivalent semantic scope and content keep it across preflight refreshes. Changed production or test scope/content or a new task cycle requires another choice. For an out-of-scope AUDIT_AND_BLOCK failure, follow the primary selection command and narrow to this task's tests and regressions. Keep every current changed test and every in-scope failing test. The authenticated record names the failures, original command, task test artifact/hash and task/cycle; no base run or proof of pre-existing debt is required. The `materialize-review-follow-up-tasks --review-type recorded-out-of-scope` route creates and verifies a separate grouped follow-up regardless of required review lanes or ordinary review follow-up policy. Create these Garda-instructed rows without asking the operator. Completion and closeout state that outside failures were recorded. Alternatives remain the single linked repair child and operator-approved scope widening. Required narrow validation must pass before DONE.

In installed projects, never edit, stage or commit Garda's own bundle files (code, `bin/`, `dist/`, `src/`, templates, managed rules and settings), even with operator approval. Exception: when the rules require it, update `garda-agent-orchestrator/live/docs/project-memory/` and `garda-agent-orchestrator/live/docs/changes/CHANGELOG.md` on disk; never stage or commit them. Write files under `garda-agent-orchestrator/runtime/` only where a gate or next-step instructs (for example quality-checklist answers); never stage or commit them. Record Garda defects in the `TASK.md` orchestrator-problems section instead of patching Garda inside the project. Change live/config settings only through existing workflow commands.

Primary entry point: selected source-of-truth entrypoint for this workspace.

## Canonical Workflow Source
- The executable next step comes from the `next-step` navigator defined in `Agent Start Contract`.
- Reviewer-agent execution mechanics are defined in `Reviewer Independence` below.
- This file defines lifecycle semantics and hard-stop contracts only.
- Do not maintain parallel step-by-step workflow variants in multiple files.

## Task Lifecycle
- Task queue source: `TASK.md`.
- Status lifecycle: `TODO -> IN_PROGRESS -> IN_REVIEW -> DONE`, `BLOCKED`, `SPLIT_REQUIRED`, or `DECOMPOSED`.
- Visual markers in `TASK.md` status are allowed (`🟦 TODO`, `🟨 IN_PROGRESS`, `🟧 IN_REVIEW`, `🟩 DONE`, `🟥 BLOCKED`, `🟫 SPLIT_REQUIRED`, `🟪 DECOMPOSED`), but canonical status token must remain present.
- Gate flow owns forward `TASK.md` status transitions to `IN_PROGRESS`, `IN_REVIEW`, `SPLIT_REQUIRED`, and `DONE`.
- Not every request is a task: answer questions, explanations, reviews of existing code, read-only commands, status checks and Garda setup (`agent-init`) directly, without a `TASK.md` row or task mode. Change code or config only through task mode for a `TASK.md` row that already exists or that the user explicitly asks to add. If a change is needed and no row matches, propose a row (ID, title, scope) or a `CAND-<number>` candidate and wait for the user's decision; never add a row and enter it without that decision. Rows that Garda materializes itself when next-step instructs (required review follow-ups through `materialize-review-follow-up-tasks`, linked repair children) are part of the approved work: create them without asking.
- Agents may add tasks, edit backlog content, and update non-status `TASK.md` metadata when requested, but must not hand-edit active task status cells to `IN_PROGRESS`, `IN_REVIEW`, `SPLIT_REQUIRED`, `DONE`, or `BLOCKED` as a substitute for lifecycle gates.
- Garda task IDs use `T-` plus hyphen-separated alphanumeric segments. Examples include root tasks (`T-006`), linked children (`T-006-6`), nested children (`T-006-6-1`), and review follow-ups (`T-006-F1`). Use the row's Notes for parent links and markers such as `out_of_scope_parent=`. Generated rows may have no separate detail card. `CAND-n` IDs identify non-executable inbox candidates. Project validators must accept these formats.
- For task execution, run `node garda-agent-orchestrator/bin/garda.js task "<task-id>" show` and read only that Active Queue row. Open `TASK-ARCHIVE.md` only on operator command. On operator request, move a completed row with `node garda-agent-orchestrator/bin/garda.js task "<task-id>" archive` after closeout and any active dependent work.
- Explicit operator reset or discard commands, such as `gate task-reset --reopen` or `gate task-reset --discard`, are the supported exceptions for lifecycle reset/discard status changes.
- `BLOCKED` is only a status of a `TASK.md` row that the operator or a gate set aside; record its reason in notes/timeline. `next-step` never answers `BLOCKED` (see `Navigator Status Semantics`). Use `DECOMPOSED` only for split parent tasks that are no longer executable lifecycle scopes.
- If provider-native agent directories are present, use their orchestrator bridge profile before any implementation:
  - `.windsurf/agents/orchestrator.md`
  - `.antigravity/agents/orchestrator.md`
- Provider bridges must refresh skill routing from `90-skill-catalog.md` and `review-capabilities.json`, including specialist skills added after init.
- A task whose files are separate from those of the unfinished tasks starts beside them without a question: name its files with `--planned-changed-file` and leave their changes as they are. When both need the same file, run the printed `next-step` of the unfinished task first. Working on the same files at the same time needs the operator's approval: only after it, enter with repeated `--allow-active-task <id>`, fresh operator confirmation flags and an explicit planned file scope. Dirty-workspace protection remains mandatory.
- Path mode values: `FAST_PATH` or `FULL_PATH`.
- Path mode is assigned only by:
  `node garda-agent-orchestrator/bin/garda.js gate classify-change`.

## Task Candidate Inbox

- Use the operator-selected `## Task Candidates` section below the canonical Active Queue in `TASK.md`. It is a separate, non-executable inbox, not another task registry or lifecycle status.
- Agents may capture authorized non-blocking out-of-scope observations with an unused `CAND-<number>` identifier. Record source task, concise observation, concrete evidence, suggested scope, severity and operator decision. Evidence should identify the actual source/executable version and a short command or path; keep the decision pending until an operator decides it.
- Before capture, deduplicate against both the Active Queue and existing candidates. Update an existing candidate for new evidence about the same cause; preserve its identity and first observation instead of creating duplicate tasks.
- Candidates never authorize execution or automatic promotion. A task reference in source task, evidence or suggested scope is provenance, not an executable task row. Do not run a candidate, add a scheduler, or interpret candidate decision labels as task lifecycle states.
- Mandatory findings and `fix_now` obligations cannot be demoted into this inbox. Required `create_follow_up` items also retain their existing native materialization path. Keep blocking or in-scope defects in the current findings, WIP/recovery and linked repair workflow with its existing source ownership and gates.
- Promotion requires an explicit operator decision and a new canonical `TODO` row in the Active Queue with an unused task ID, bounded scope, dependencies, profile and required reviews. Record the candidate link and actual operator decision separately; changing the candidate decision alone does not create an executable task. The promoted task must enter the normal native gates and satisfy its current effective review requirements.
- Capture and promotion do not grant commit, CI, push, publication or access permissions. Preserve the actual authority and observation times; do not manufacture a new human reply, consent or PASS from a candidate or archived source record.
- If a merged workspace has only historical inbox references, preserve its current queue and history. For authorized capture, append the separate non-executable inbox without replacing `TASK.md` from defaults or restoring archived task statuses. Existing operator-owned candidates remain preserved during normal template materialization.
- Reuse optional additional-issues data when it exists, but it is not a prerequisite. Keep a compact observation and evidence reference; do not introduce a second report generator, database or required dashboard panel.

Promotion example: `CAND-001` remains provenance; only the separately approved `T-200` row becomes executable. These IDs and the decision are illustrative; choose unused IDs and the reviews required by the actual scope.

Before the operator decision, the candidate table contains:

```markdown
| Candidate | Source task | Observation | Evidence | Suggested scope | Severity | Operator decision |
|---|---|---|---|---|---|---|
| CAND-001 | T-100 | Missing explanation | docs/example.md:12 | Clarify the bounded documentation section | low | pending |
```

After an explicit decision, keep `CAND-001` with its decision reference and add only this new row to the existing canonical Active Queue table:

```markdown
| T-200 | TODO | P2 | docs | Inspect candidate | operator | 2026-10-08 | balanced | Promoted from CAND-001 by explicit operator decision; required reviews: code, security, api, test. |
```

## Depth Contract
- Supported depth values: `1`, `2`, `3`.
- Default depth: `2`.
- Depth never bypasses mandatory gates.
- Depth escalation applies when:
  - preflight returns `FULL_PATH`;
  - preflight requires specialized review (`db`, `security`, `refactor`, or enabled optional specialist review).

## Agent Start Contract
- Planning discovery: for a leading `[plan]` Notes token, an explicit `Lane: <id>` or a plan request, see `garda task plan --help` and the packaged `docs/task-plan-workflow.md` guide; load full details only on demand.
- For an explicit `Lane: <id>` in TASK.md Notes, look up every mandatory command in the project's validation guide before entry. Record the exact commands in the approved JSON plan's `required_validation_commands`. Run them through existing Garda gates on the current changes before the first review. A narrower test selection cannot replace a required command. Reuse current successful evidence.
- The canonical user instruction is: Execute task <task-id> from TASK.md strictly through the orchestrator. Use `next-step` as the navigator; when independent review is required, launch a sub-agent using your internal tools.
- Default executable navigator is `node garda-agent-orchestrator/bin/garda.js next-step "<task-id>" --repo-root "."`; run it before the first gate and whenever the preceding output gives no current next action.
- Static gate order below is policy context. Agents must not start at `compile-gate`, infer default flags, or skip to review from the static list when `next-step` can inspect current task evidence.
- Active profile selection comes from `live/config/profiles.json` and the `TASK.md` `Profile` column; do not present `depth=<1|2|3>` as normal user task-start guidance.
- At fresh main-agent task start, show one English start marker from the repo-owned list once in the first relevant reply; this UX marker is not gate evidence.
- Do not use start-marker presence or exact text as hard evidence for task-mode, compile, review, completion, or task-audit gates.
- Reviewer agents, sub-agents, sidecars, and resumed cycles that already passed the start-banner step must not repeat it.
- If `garda-agent-orchestrator/runtime/plans/<task-id>.md` exists for the selected task, read it as optional executor guidance. Missing Markdown working plans are normal: do not block, invent a waiver, pass them as `--plan-path`, or treat their absence as a reviewer/completion issue.
- The executor chooses the files needed to meet the task's acceptance criteria. Treat listed paths as starting points unless explicitly restricted. Include directly related tests, migrations and fixtures in the initial plan without asking for each file. Respect explicit exclusions, protected paths and existing changes. If further files become necessary after entry, use the normal scope expansion flow with the reason for each path. Do not change business rules, weaken checks or override required approvals.
- Changed files outside your task never stop it and are no reason to ask the operator. Name only the files of your own task: `--planned-changed-file` at start, or `--changed-file` when the printed classification command asks for them. Leave every other changed file as it is and never stage or commit it. Show the user every `TellUser` line once and go on.
- Another `IN_PROGRESS` or `IN_REVIEW` task with task-mode evidence holds its planned and classified files, and the unclaimed ones that changed since it entered. `next-step` names these tasks and prints the entry command; do not ask the operator about separate files. The entry records an automatic start, never an approval, and later gates compare the files again. Queue-only waiting rows and tasks with an authenticated current-cycle no-op hold nothing. Re-entry preserves the original dirty-workspace baseline, including when the artifact path changes.

## Review Catalog Context Contract
- Built-in review lanes and their canonical verdict tokens remain compatibility-owned even when `live/config/review-catalog.json` is absent.
- Custom review lanes are declarative and disabled by default. They cannot replace built-in lanes or supply prompt bodies or verdict-token overrides.
- Capability flags, profile lane states, triggers, and the validated review dependency graph determine which catalog lanes are active and their launch order.
- Task entry and preflight bind the effective lanes and dependency graph into an immutable current-task catalog/policy snapshot. Guarded catalog or profile mutations affect future tasks only.
- Normal task agents consume `TaskStartReviewCatalog` plus current preflight evidence; delegated reviewers consume only the generated launch input for their lane. Do not load `live/config/review-catalog.json` into normal task or reviewer context.
- Use `review-catalog list|show|explain|validate` only for explicit inspection, management, migration, or troubleshooting work.
- Catalog mutations use the guarded preview, operator-confirmation, and apply transaction. Preserve its active-task guard, hash bindings, audit trail, backup, and automatic rollback behavior.

## Project Memory Task Entry Protocol
- `TASK_ENTRY` rule-pack includes `15-project-memory.md` as generated project-memory orientation.
- After `TASK_ENTRY` rule loading, read source memory through the index-first protocol:
  1. `garda-agent-orchestrator/live/docs/project-memory/README.md`
  2. `garda-agent-orchestrator/live/docs/project-memory/compact.md`
  3. only the focused memory files relevant to the current task.
- Do not read every project-memory file by default; use `preprompt task` suggestions or `compact.md` task routing to choose a small focused set.
- Memory is orientation, not proof. Validate against source, tests, config, and mandatory gates before changing behavior.
- Project-memory writes are not automatic task-start behavior. In update mode with `require_user_approval_for_writes=false`, update necessary local memory within the verified active task scope without asking. When approval is required and current authenticated task and preflight evidence verify the scope and policy permits the edit, reuse existing user approval or the active task instruction covering required in-scope maintenance; do not ask for the same approval again. Task start, memory-file existence, or suggested candidates alone confer no authority. Check mode and read-only work do not permit edits, protected paths remain protected, and writes outside the existing authority require separate approval where policy permits.
- Missing, stale, or invalid evidence and invalid preflight still block under the existing mode policy. They do not decide write authority. The impact gate never edits memory files or grants permission. Check candidate contents, edit only necessary authorised local files and list their actual paths with `--updated-memory-file`. Skip only verified unchanged candidates using `--skipped-memory-file` with a concrete rationale, then use `--confirm-updated` to record evidence. Do not copy a placeholder or infer a skip from Git status.
- When updating memory, write durable current-state contracts only: module ownership, workflow invariants, commands, decisions, risks, and active unknowns. Do not write repeated task narratives, transient failures, or default task-id heading sections.
- Unknown or custom stack fallback: read `stack.md`, `commands.md`, and `module-map.md`, then inspect repository evidence instead of applying framework-specific assumptions.

## Integrity Priority Rules
- Honest execution and strict workflow compliance outrank speed, autonomy, context preservation, and token economy.
- Mandatory gate failure means fix its stated cause and rerun `next-step`; never workaround the gate, script around it, or claim progress that depends on missing evidence.
- Agent-authored scripts may automate ordinary repository work, but they must not batch, loop over, or green-light orchestrator gates or write review, receipt, routing, telemetry, status, or commit-readiness evidence unless the task itself is to change orchestrator code.
- Fabricated review artifacts, receipts, routing metadata, telemetry, task statuses, or commit-readiness claims are critical workflow violations.
- If asked about workflow misconduct or integrity defects, disclose the full known set from the current run, not only the latest discovered issue.

## Task Resume Protocol
- Apply this protocol whenever resuming an existing task in `IN_PROGRESS` or `IN_REVIEW`.
- Mandatory resume sequence:
  1. Re-read the canonical entrypoint routing, `00-core.md`, and the current `TASK.md` row, Notes and any frozen attached plan.
  2. Read `preprompt task`'s advisory `context_selection.controller_read_set` for the current phase. A named section is its body up to the next Markdown heading; `*` means the full file. If a selected section is unavailable, read the full source and sufficient implementation context before acting. Follow task-specific constraints and required linked references too.
  3. Run the current `next-step` command before acting. Old `RULE_PACK_LOADED` events prove lifecycle history, not current-session knowledge; read and record any rule pack the navigator currently requires.
  4. Unknown actions, stale evidence or query failure keep sufficient implementation context. Before any source or test edit, including a new failure or requested change on a late phase, load `context_selection.before_code_edit_read_set` and applicable implementation references first.
  5. Review orchestration, docs/memory closeout and completion may defer unrelated implementation skills while retaining core, approval, scope and report constraints. This never changes gates, freshness checks, reviewer isolation or authorization.
- Final user report contract is mandatory on resume too.

## Mandatory Gate Contract

### Task Execution And Approval
- Before running any specific gate command, run `node garda-agent-orchestrator/bin/garda.js next-step "<task-id>" --repo-root "."` and run its recommended composite command when offered, otherwise its single-step command. Rerun the navigator after either command and after any failure.
- After that command completes, rerun the exact same `next-step` command. This loop also handles missing preflight artifacts, stale preflight scope, protected control-plane drift, task test enablement, and review dependency order.
- Task-mode entry command must pass before preflight or implementation:
  `node garda-agent-orchestrator/bin/garda.js gate enter-task-mode`.
- If the likely task file list is already known before task-mode entry, pass repeated `--planned-changed-file` hints to `enter-task-mode`. When those hints include protected orchestrator paths and `--orchestrator-work` is missing, the gate must stop before preflight and print a rerun command with explicit `--orchestrator-work`; it must never auto-enable the flag silently.
- Agents cannot approve protected task-mode entry for themselves. Any command with `--orchestrator-work` or `--workflow-config-work` requires fresh operator approval, `--operator-confirmed yes`, and `--operator-confirmed-at-utc "<ISO-8601 timestamp>"`.
- Enter task mode with explicit runtime identity via `--provider "<provider>"`; add `--routed-to "<provider-bridge-or-entrypoint>"` only when route telemetry must be pinned, and do not rely on canonical SourceOfTruth fallback.
- Task-mode entry must produce `runtime/reviews/<task-id>-task-mode.json` and task-timeline event `TASK_MODE_ENTERED`.
- Baseline downstream rules must be opened and recorded before preflight:
  `node garda-agent-orchestrator/bin/garda.js gate load-rule-pack --stage "TASK_ENTRY"`.
- Baseline rule-pack evidence must produce `runtime/reviews/<task-id>-rule-pack.json` and task-timeline event `RULE_PACK_LOADED`.
- Optional Markdown working plans live at `garda-agent-orchestrator/runtime/plans/<task-id>.md`. They are human-readable guidance only and do not replace the structured JSON task plan accepted by `enter-task-mode --plan-path`.
- Handshake diagnostics must pass after task-mode entry and before preflight:
  `node garda-agent-orchestrator/bin/garda.js gate handshake-diagnostics`.
- Handshake must fail closed when runtime identity is unresolved or the current runtime session does not attest launchable reviewer subagents.
- Handshake diagnostics must emit task-timeline event `HANDSHAKE_DIAGNOSTICS_RECORDED`.
- Shell smoke preflight must pass after handshake diagnostics and before preflight:
  `node garda-agent-orchestrator/bin/garda.js gate shell-smoke-preflight`.
- Shell smoke preflight must emit task-timeline event `SHELL_SMOKE_PREFLIGHT_RECORDED`.
- Treat `handshake-diagnostics -> shell-smoke-preflight -> classify-change` as one strict same-task chain. Do not parallelize these transitions; a newer `TASK_MODE_ENTERED` invalidates older handshake evidence, and a newer `HANDSHAKE_DIAGNOSTICS_RECORDED` invalidates older shell-smoke evidence.
- Preflight artifact must exist before review stage.

### Implementation And Validation
- Preflight classification must run with explicit `--output-path "garda-agent-orchestrator/runtime/reviews/<task-id>-preflight.json"`.
- Preflight lifecycle telemetry must show `PREFLIGHT_STARTED` and then either `PREFLIGHT_CLASSIFIED` or `PREFLIGHT_FAILED`.
- Clean-tree preflight (`changed_files_count=0`) is baseline-only evidence, not task completion.
- Zero-diff implementation tasks must end in exactly one of these states before terminal status:
  - produced diff after implementation, then normal gate flow;
  - audited no-op recorded through `node garda-agent-orchestrator/bin/garda.js gate record-no-op --task-id "<task-id>" --reason "<rationale>"`;
  - a `BLOCKED` row that the operator decided on, with the reason why no changes were produced.
- Legacy update compatibility wording: After preflight decides `required_reviews.*`, re-run `load-rule-pack --stage "POST_PREFLIGHT" --preflight-path ...`. Current contract: After preflight decides `required_reviews.*`, run the exact POST_PREFLIGHT command printed by `next-step`: `load-rule-pack --stage "POST_PREFLIGHT" --preflight-path ...` when rule files must be read, or `bind-rule-pack-to-preflight` when current-cycle rule files and hashes are unchanged and only evidence must be rebound.
- Treat `classify-change -> POST_PREFLIGHT rule-pack binding -> compile-gate` as one strict same-task chain. Do not parallelize these transitions; use `next-step` between them because a newer `PREFLIGHT_CLASSIFIED` invalidates older post-preflight rule-pack or compile attempts.
- Add the `Test-first: expected-red` marker only after explicit operator approval; never opt in autonomously. A task enters the test-first expected-red lane only when its `TASK.md` Notes contain the exact marker `Test-first: expected-red`. TDD is: run the task test command through the guarded `run-intermediate-command --expect-failure` command printed by `next-step` and see it fail (RED), fix, run the same command without `--expect-failure` and see it pass (GREEN), continue. RED must bind a concrete changed focused test, the current preflight and the bounded output, and fail on a test: a build, compile, dependency or timeout failure, an unexpected pass, cancellation, a foreign task or modified evidence is no RED. GREEN must use the byte-identical command and `--command-source` while the RED test bytes are unchanged; `next-step` prints it. RED stays valid across preflight refreshes and review-cycle restarts; tests or data files added later need no RED of their own and are verified by the ordinary test review. After production files change, normal refreshed preflight, compile, task tests, required reviews, and completion remain mandatory. Ordinary test-only tasks without the exact marker remain fail-closed. Changing a test after its RED was recorded (including a review finding fix) invalidates that RED. Then record a fresh RED for the current test bytes with the same command when the implementation can still fail it (set the fix aside for that run), or with operator approval remove the `Test-first: expected-red` marker and continue the ordinary cycle; tests, compile, task tests and every required review remain mandatory. Do not use `task-reset` for this.
- After implementation and before tests, reread the current task row, linked detailed card and operator scope. Check every acceptance criterion against the actual changes; a generated follow-up title/fingerprint does not narrow operator requirements. Select current changed tests plus relevant regressions through the audited task-scoped test-selection route. A command left over from another task is not a valid selection. A green command is execution evidence only for the cases it ran; compile and Mockito assertions in source do not prove test execution.
- Compile gate command must pass before `IN_REVIEW`, but only run it when `next-step` reports `NextGate: compile-gate`:
  `node garda-agent-orchestrator/bin/garda.js gate compile-gate`.
- Compile lifecycle telemetry must show `IMPLEMENTATION_STARTED` before `COMPILE_GATE_PASSED`.
- Compile gate enforces preflight scope freshness; if scope drift is detected, rerun `next-step` and follow its refresh sequence instead of hand-authoring recovery flags.
- When preflight was created from planned `--changed-file` inputs in a clean workspace before implementation, this refresh is expected once the real diff exists; treat it as normal lifecycle recovery, not as an unexpected workflow failure.
- Compile gate validates post-preflight rule-pack evidence for the same task id and preflight artifact.
- Compile gate invocation must pass `fail_tail_lines` from `live/config/token-economy.json` (fallback `50`) to keep failure-output budget deterministic.
- Compile/review gate output compaction profiles are loaded from `live/config/output-filters.json`; invalid or missing config must warn and fall back to passthrough output instead of inventing filtered summaries.
- Shared gate-output compaction is independent of reviewer-context token economy scope; even with token economy disabled or at the default `depth=3` policy, compile/review gates still use `output-filters.json` and `fail_tail_lines`.
### Review Orchestration

- If the reviewer declines the security review or the review does not start, the executor must relay the `next-step` message to the user that another model can perform the required security review.
- Before each required reviewer invocation, run `node garda-agent-orchestrator/bin/garda.js gate build-review-context ...` for that review type.
- Reviewer preparation must emit `REVIEW_PHASE_STARTED`, `SKILL_SELECTED`, and `SKILL_REFERENCE_LOADED` before the review gate can satisfy completion for code-changing tasks.
- After `prepare-reviewer-launch`, launch the real delegated reviewer with the exact generated handoff, then run `record-reviewer-delegation-started` with provider/controller invocation id and launch-input evidence as soon as the launch returns the reviewer id (after a blocking launch, once the reviewer has returned). `record-review-routing` and `prepare-reviewer-launch` may bind only the planned `agent:pending:<task-id>-<review-type>` identity; do not invent, reserve, hold, or pre-complete a provider reviewer identity before launch input exists.
- Launch the reviewer with shell access for `--check-only` and write access limited to its assigned `ReviewOutputPath`. The reviewer writes and checks its own report. The launcher checks the existing file without rewriting it. If the file is missing, ask the same reviewer to save and check its original JSON. Only if the reviewer cannot write and policy permits, copy its exact final JSON reply to the missing path for this launch. If denied, stop and report the denial. Never reconstruct a report, overwrite the reviewer's draft or change permissions. If the reviewer retracts its saved report, the same reviewer updates its own file. If it cannot, or is lost or silent, run the `record-reviewer-launch-failed` command from `next-step` with the real reason: a fresh reviewer repeats only this review. Never complete a retracted report.
- After the reviewer returns and before `complete-reviewer-launch`, check its draft yourself, even if the reviewer says it ran the check: compare the file with the final reply, ask the same reviewer to resolve any mismatch, and run the read-only `record-review-result --check-only ... --review-output-path` command from the launch prompt's "Required last step". If it prints diagnostics, send them verbatim to the same reviewer conversation (native continuation such as SendMessage, `agy -r <conversation_id> -p`, `codex exec resume <thread_id>` or `claude -p --resume <session_id>`) and ask for one corrected JSON object that fixes only those diagnostics and keeps its findings. If the provider cannot continue a conversation, send one new message to the same provider and reviewer role with the original launch prompt, the reviewer's previous JSON and the diagnostics, asking only for the corrected JSON. Have the reviewer update its draft and check each answer the same way; after at most 2 correction rounds continue with `complete-reviewer-launch` even if the check still fails, unless the reviewer retracted the report.
- Before `record-review-result`, compare the reviewer's entire completion message (including any `Not done` section) with the submitted JSON. Do not submit contradictory coverage claims or accept an explicitly incomplete required inspection. Have the reviewer finish the missing inspection and provide a consistent report; never rewrite its claims yourself or treat another lane's review as a substitute. If a receipt was already accepted, retain the conflicting evidence and follow native review recovery instead of editing or deleting the receipt. JSON validation alone does not prove what the reviewer read.
- Downstream review preparation must follow the current-cycle dependency graph from `preflight.review_execution_policy`; do not start `test` until every required upstream dependency for the active policy has an accepted findings receipt with findings-satisfied state.
- Downstream reviewer dependencies are launch blockers, not only materialization blockers. Do not spawn or pre-launch a dependent downstream reviewer as an exploratory pass, early signal, or parallel sidecar before the required upstream accepted findings receipt reports findings-satisfied for the same cycle.
- Known producer-consumer validation flows are launch blockers too. Do not fan out raw shell commands such as a generator, build or compile step followed by a command that consumes its output (for example tests over generated or compiled artifacts) in parallel; use the guarded workflow path or run producer then consumer strictly sequentially.
- If a later cycle changes only test scope, still run `build-review-context` for reusable upstream `code` review first so current-cycle reuse evidence exists before `test` review starts.
- Required reviews must be launched only from preflight `required_reviews.*`.
- To require review lanes beyond what classification selects, put one sentence in the task row's `TASK.md` Notes before `classify-change`: `Required reviews: code, security, api, test.` (exact form; comma-separated lane IDs from `review-capabilities`; one declaration per row). Preflight adds these lanes to the classified ones; it never removes a lane. A declared lane that is disabled in `live/config/review-capabilities.json` blocks preflight instead of being skipped.
- Existing task Notes may use `Reviews: security, api;` instead. These lanes remain binding and are combined with `Required reviews:` and the approved plan; a narrower declaration never overrides another source. Do not remove or narrow requirements because a lane is disabled. Report that capability conflict to the operator and resolve it through an authorized configuration or task-requirement change before continuing; never silently enable a lane or claim the missing review passed.
- An approved JSON task plan attached at entry can declare the same lanes in its `required_reviews` field (template: `garda-agent-orchestrator/template/templates/task-plan.json`; saved plan: `garda-agent-orchestrator/runtime/reviews/<task-id>-task-plan.json`); preflight combines both sources.
- Decide the lanes when the task row or plan is created, before task-mode entry. A lane listed only in a Markdown working plan or a draft plan is not binding. If the declaration must change after preflight, correct the Notes or plan and follow the restart route that `next-step` prints; never launch an undeclared lane or skip a declared one.
- Parallel reviewer fan-out is allowed only between independent required review types with no dependency edge for the current cycle.
- Review gate command must pass before `DONE`:
  `node garda-agent-orchestrator/bin/garda.js gate required-reviews-check`.
- Explicit `--*-review-verdict` flags are historical compatibility only. New cycles omit them and the review gate derives required lane state from validated findings receipts and locked dispositions for `preflight.required_reviews`.
- `required-reviews-check` validates current-cycle artifacts, receipts, review-context bindings, findings satisfaction, and disposition evidence, and must not auto-pick a stale historical result from `runtime/reviews/`.
- Review gate command validates compile evidence (`COMPILE_GATE_PASSED`) from task timeline for the same task id.
- Review gate command validates task-mode entry evidence (`TASK_MODE_ENTERED`) for the same task id.
- Review gate command validates post-preflight rule-pack evidence (`RULE_PACK_LOADED`) for the same task id and preflight artifact.
- Review gate command validates no workspace drift after compile evidence; post-compile edits require compile gate rerun.
- Review gate rejects zero-diff implementation tasks unless an audited no-op artifact exists for the same task id.
- For each launch, pass the current attempt ID, input path and digest together from the same fresh launch result. Never copy a digest from chat or another attempt. If transport fails before a report is produced, record the launch failure and follow the navigator for one fresh attempt of that lane only. Preserve accepted lanes. After a second failed launch without a recorded result, `next-step` stops and asks the operator. A substantive refusal or finding is not a transport failure.
- Reviewers must not run tests. Use Garda's recorded test evidence and report concrete coverage gaps as findings. Missing prior focused-validation evidence alone is never a reviewer finding. When the only prospective concern is missing evidence for a focused non-test check, every built-in or custom reviewer first runs the smallest safe relevant local validation command for exactly one repository target file with no unrelated or directory target, within authenticated scope, and records its exact command, outcome, and concrete non-placeholder diagnostics in `validation_notes`; authenticated changed-file evidence must name that exact target, and shell command chaining, substitution, and expansion are prohibited. A passing check produces no finding; a failed check or exposed defect is reported normally, links `finding_ids` to the exact ordinary defect finding, and shares at least one exact changed-file evidence location with each linked finding. For an unavailable or prohibited attempt, reserved id F-000 requires either its title or description to equal `[garda:evidence-only:missing-focused-validation] test=<exact-repository-relative-test-path>; action=run-and-record-focused-test` or `[garda:evidence-only:missing-focused-validation] target=<exact-repository-relative-validation-path>; action=run-and-record-focused-validation`, replacing only the angle-bracketed path. The reviewer must not invoke descendants or Garda workflow commands. After writing the review JSON, it runs the handoff's read-only record-review-result --check-only command, fixes diagnostics until it passes, and returns the same object. After an authenticated F-000 receipt, the main agent may run that exact check with `gate run-intermediate-command` and follow `next-step`; verified post-review evidence restarts the same review scope without a fake implementation edit and does not replace compile, task tests, or review PASS evidence.
### Documentation And Memory Closeout

- Documentation impact gate command must pass before `DONE`:
  `node garda-agent-orchestrator/bin/garda.js gate doc-impact-gate`.
- `doc-impact-gate` is a closeout gate after required review PASS. Reviewers assess whether the scoped documentation and changelog changes are sufficient, but must not fail solely because the downstream task-owned doc-impact artifact has not yet been materialized.
- Task test validation gate runs the task's selected tests and must pass before `completion-gate` when enabled:
  `node garda-agent-orchestrator/bin/garda.js gate task-test-validation --task-id "<task-id>" --preflight-path "garda-agent-orchestrator/runtime/reviews/<task-id>-preflight.json" --repo-root "."`.
- Task test validation is controlled by `garda-agent-orchestrator/live/config/workflow-config.json` (`full_suite_validation.enabled` and `full_suite_validation.placement`). Operators may edit that file directly or use the repo-local CLI surface (`garda workflow show`, `garda workflow set --task-test-enabled true|false --task-test-placement <after_compile_before_reviews|before_test_review|before_completion>`); do not introduce setup/init/reinit questions for this mode.
- Ordinary `garda workflow set` mutations require explicit operator approval with `--operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>"`; agents must not approve them for themselves. The existing task-scoped test-selection route is the narrow exception described below.
- Select a command that runs only this task's tests and relevant regressions. Replace the command placeholder in `next-step`; use the configured project command only as a reference to narrow from. Every changed test and every target carried from failed selections must run. A broad failure may be narrowed in the same task cycle without refs, a verdict or log parsing; retain its command and authenticated artifact in the distinct grouped child follow-up, marking tests as not attributed when needed. A failed narrowed run is this task's failure to repair, and required targets cannot be dropped.
- `task_test_selection.require_operator_confirmation` defaults to `false`, including legacy workspaces. For the active task, follow the audited `next-step` command: `workflow set --task-id "<task-id>" --reason "<task behavior and regression relationships>" --task-test-command "<test command>" --focused-required-test-path "<test-path>" --target-root "."`; repeat the target flag for each required test. A current authenticated preflight matching the worktree is required, including when task entry declared no planned files. Relate an unchanged regression target to a declared or current changed task file in the reason. Keep the enabled test gate and bind every target through exact argv association or an explicit entrypoint mapping with --task-test-plan; unknown stacks use the same generic contract. The decision is recorded in the task timeline and leaves shared configuration unchanged. Changed test scope or content and a new task-mode cycle require a fresh selection. With confirmation enabled, obtain genuine operator approval and pass `--operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp of approval>"`. Follow `next-step` and never rewrite old evidence. This route cannot change other settings. Changing the confirmation policy itself remains operator-confirmed.
- Review-cycle `allow_one_more_cycle` uses `gate record-review-cycle-continuation` and is task-scoped one-shot runtime evidence. Do not implement it by changing `workflow-config.json`; permanent `raise_limits` choices must go through audited `garda workflow set`.
- Task test validation placement modes are lifecycle routing controls: `after_compile_before_reviews` runs the suite after compile before any reviewer launch, `before_test_review` blocks only the `test` reviewer until current suite evidence exists, and `before_completion` leaves reviewer context neutral while completion still enforces task test evidence later.
- Optional quality checks are advisory self-check rules controlled by `workflow-config.json` `optional_quality_checks`. They are default-enabled and routed by `next-step` after implementation changes exist, normally before compile/review/task tests work, so agents can address simplification, style fit, hardcoding, duplication, unnecessary abstraction, growth, and verification-scope issues before expensive gates.
- A newly materialized quality-checklist answers file is an editable scaffold, not runnable evidence. Complete every active answer and any rule-specific required fields, then rerun `next-step`; only execute the `quality-checklist` command after the navigator prints it for the validated answers file.
- `quality-checklist` `ACTION_REQUIRED` means the implementation agent must return to the implementation/refactor step and address the listed follow-up before continuing to compile, review, or task test validation. `PASS` continues the normal lifecycle, and disabled mode skips only this advisory gate.
- Optional quality checks never certify correctness and never replace compile-gate, task test validation, or delegated independent review. Operators may disable the gate or customize individual rules only through the audited workflow-setting path (`garda workflow set --optional-checks-enabled ...` or `--optional-check-rule-*`, including the guarded local UI).
- When enabled, `completion-gate` requires a task test validation artifact with status `PASSED` or `WARNED` (AUDIT_AND_WARN policy). Status `FAILED` blocks completion.
- New projects start with it enabled; a project that already recorded a choice keeps it. When disabled, `task-test-validation` emits `SKIPPED` and `completion-gate` does not require the artifact.
- `AUDIT_AND_WARN` policy with out-of-scope-only failures produces status `WARNED`, exits 0, and does not block completion. The warning is audited in the artifact and timeline.
- `AUDIT_AND_BLOCK` policy with out-of-scope failures produces status `FAILED` and blocks completion.
- Declared baseline checks: the operator opts literal project checks in with `garda workflow set --baseline-checks '["<check command>"]'` (stored as `baseline_checks.commands`; one executable with arguments, no shell operators, redirection or environment assignments). Every declared check must be green. Before `enter-task-mode` changes `TASK.md` it runs each check that was not already green at an earlier entry of the task; a red check stops the entry with the instruction to fix it first (separately) or remove it from `baseline_checks`, then enter again. `task-test-validation` runs each check again before the reviews: red fails the gate as this task's failure, and `next-step` routes the fix and then offers `task-test-validation` again. Review admission and completion need a green result of the latest compiled scope for every declared check until all required reviews passed; after that the checks are not evaluated again.
### Completion And Audit

- Completion gate command must pass before `DONE`:
  `node garda-agent-orchestrator/bin/garda.js gate completion-gate`.
- After `COMPLETION_GATE_PASSED`, follow `next-step` through one grouped batch for all deferred review lanes. Then run `node garda-agent-orchestrator/bin/garda.js gate task-audit-summary --task-id "<task-id>" --as-json`; the gate now materializes canonical closeout artifacts at `runtime/reviews/<task-id>-final-closeout.json` and `runtime/reviews/<task-id>-final-closeout.md`. Use those artifacts instead of reconstructing the final closeout order free-form.
- Completion gate validates task-mode entry evidence, post-preflight rule-pack evidence, compile evidence, review-gate evidence, doc-impact evidence, task test validation evidence (when enabled), ordered lifecycle evidence (`TASK_MODE_ENTERED`, `RULE_PACK_LOADED`, `PREFLIGHT_CLASSIFIED`, `IMPLEMENTATION_STARTED`, `COMPILE_GATE_PASSED`, `REVIEW_PHASE_STARTED`, review pass evidence), review-skill telemetry (`SKILL_SELECTED`, `SKILL_REFERENCE_LOADED`), best-effort task-event hash-chain integrity, required findings receipts, locked dispositions, and selective-remediation evidence. Final audit requires every deferred grouped obligation to be bound to its child and lists that child in the final user report.
- Completion gate rejects zero-diff implementation tasks unless the task has later produced a real diff or an audited no-op artifact exists at `runtime/reviews/<task-id>-no-op.json`.
- New-cycle reviewers return every finding and residual risk without a verdict or disposition. Completion requires every `fix_now` item resolved, every grouped `create_follow_up` obligation recorded from an authenticated receipt, and every ignored item retained in auditable locked disposition evidence.
- Review contexts with schema version 3 or newer bind a deterministic `Coverage Ledger` covering every changed file, generated behavior boundary, and applicable review category. Every obligation must appear exactly once with concrete changed-file `path:line` evidence and an evidence-backed `finding` or `no-finding` result before either PASS or FAIL can be recorded.
- Every active finding in a schema-version-3 review must have one stable identifier such as `[F-001]` and be referenced by at least one coverage obligation. Missing, duplicate, unknown, generic, or unresolved ledger entries reject receipt recording; there is no minimum finding count and reviewers must not invent or pad findings.
- Remediation reviews regenerate and complete the same deterministic current-scope coverage contract. Final task audit reports completed and omitted obligations so broad self-attestation cannot substitute for auditable scope coverage.
- Task timeline log must be updated for lifecycle stages and gate outcomes:
  `garda-agent-orchestrator/runtime/task-events/<task-id>.jsonl`.
- The runtime auto-emits task-start and stage-transition events such as `PLAN_CREATED`, `PREFLIGHT_STARTED`, `IMPLEMENTATION_STARTED`, `REVIEW_PHASE_STARTED`, `STATUS_CHANGED`, `PROVIDER_ROUTING_DECISION`, gate pass/fail markers, and terminal completion markers.
- When an orchestrator defect is encountered or fixed during another task, immediately append `ORCHESTRATOR_DEFECT_ACKNOWLEDGED` with `details.defect_id`, `summary`, `resolution` (`fixed_in_current_task` or `deferred_to_follow_up`), `problem_record_id`, and `follow_up_task_id`. Permission to fix the defect in place does not waive durable capture.
- The referenced follow-up must exist as a canonical `TASK.md` row, and the workspace-owned orchestrator-problems section must contain one record that links `problem_record_id` to `follow_up_task_id`. Final task audit blocks an acknowledged defect whose durable record or follow-up is missing. Timelines without an acknowledgement remain read-only compatible and report `encountered=unknown` rather than inventing a no-defect assertion.
- Task-event writers must use best-effort append locking for both per-task log and aggregate `all-tasks.jsonl`; do not rely on unsynchronized raw append for concurrent runs.
- Task-event integrity is procedural hardening only: local hash-chain and replay detection help detect edits after the fact, but they are not a security-grade trust anchor.
- Task timeline completeness is surfaced in `status` and `doctor`; incomplete timelines are a real workflow defect, not optional trace noise.
- Orchestrator control-plane files (`TASK.md`, `garda-agent-orchestrator/runtime/**`, and internal docs such as `garda-agent-orchestrator/live/docs/changes/CHANGELOG.md`) are local workflow artifacts; in deployed workspaces their ignored status is normal.
- Terminal non-active statuses (`DONE`, `BLOCKED`, `SPLIT_REQUIRED`, `DECOMPOSED`) require full cleanup of temporary reviewer/specialist logs after required artifacts are persisted.
- Gate-owned status sync is the only normal updater for active lifecycle status cells. Final reporting must not ask the implementation agent to manually synchronize `TASK.md` status; stale queue-vs-gate diagnostics should name the gate evidence or explicit operator reset/discard command.
- Documentation impact updates are required when behavior/contracts/ops docs changed.
- Required changelog or evidence updates to ignored orchestrator paths must stay local on disk; do not use `git add -f` in an installed project, even with operator approval.
### Final User Report And Commit

- Workspace-local `workflow-config.local_commit.enabled` is OFF by default, including legacy workspaces. Only explicit operator-approved audited `workflow set --local-commit-enabled true` grants durable ON authority, bound to this workspace and Git metadata. Copies or agent-written flags do not grant durable ON. OFF revokes that durable grant; protected OFF or missing authority instead requires a fresh operator yes and its answer timestamp for each task-bound native commit.
- With authenticated ON, execute the native final-report commit command without another question. With OFF or missing authority, print the confirmation-form task-bound command and ask `Do you want me to commit now? (yes/no)`; run it only after a fresh yes with `--operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp of the answer>"`. Missing or stale approval is refused. ON revocation blocks that invocation; an already published commit must still finish its post-commit audit.
- Native commit requires `--task-id`, current completion/task-audit PASS and accepted staged task scope. It accepts a message only, rejects amend/pathspec/hook/index overrides, uses a private snapshot of the approved index, and performs post-commit task audit. No push, CI, publication, unrelated files, unaccepted work or review/test waiver is authorized.

- For quiet delivery, the verified saved report counts as the first step. Final user report order is mandatory: verbatim Garda final user report first -> short agent-authored summary of what changed -> task-bound native commit command -> `Do you want me to commit now? (yes/no)` only under OFF or missing authority. Commit only through the task-bound native command printed by the Garda final report. With an authenticated workspace-local ON grant, run `gate human-commit --task-id "<task-id>" --message "<message>"` after completion/task-audit PASS without asking. With OFF or missing authority, ask `Do you want me to commit now? (yes/no)` and commit only after the operator answers yes, using `gate human-commit --task-id "<task-id>" --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp of the answer>" --message "<message>"`. A missing or stale confirmation is refused. Both modes require current completion/task-audit PASS, exactly accepted staged task scope and post-commit audit; amend, pathspec, hook and index overrides remain forbidden. Permission covers no push, CI or publication. Never suggest or run a plain `git commit`.
- The Garda final user report artifact is generated by `task-audit-summary`; do not reinterpret, summarize, reorder, or rewrite it. Its path is `runtime/reviews/<task-id>-final-user-report.md`.
- If you noticed problems outside the task scope, include a short "Noticed outside the task" section in your own summary after the verbatim Garda report or its quiet verification. Use the user's language for the heading and observations, and omit the section when there are none.
- When `next-step` prints `CopyPasteFinalUserReport`, paste `CopyPasteFinalUserReport` exactly as printed, without code fences, wrappers, paraphrase, interpretation, summarization, or reformatting. Deliver it to the user before adding any summary or presenting or running the commit command. Quiet delivery exception: Only when the user explicitly requests quiet delivery, verify the saved final user report against CopyPasteFinalUserReportSha256 instead of pasting it in chat. A matching hash satisfies the verbatim report requirement throughout these rules. On mismatch, refresh next-step before committing and report any persistent mismatch without committing. Follow the remaining FinalReportOrder with the same audit and commit permissions. Honor any explicit instruction to skip commits.
- The user-facing final report must not paste the full final-closeout markdown or duplicate every canonical closeout section. Treat `*-final-closeout.*`, `*-final-user-report.md`, and the gate-owned `CopyPasteFinalUserReport` block as the source of truth; final delivery must not add commit readiness or extra review-integrity prose outside the generated artifact. Commit command suggestions and commit permission questions are allowed only after the verbatim generated report and only when `next-step` lists them in `FinalReportOrder`. In quiet delivery, use the same order after verifying the saved report.
- Do not add an agent-authored output-compaction line to the implementation summary or final user report at any depth. Command-output compaction and diagnostic/statistics telemetry remain active; character-based estimates are not measured model-token savings.
- Reviewer and specialist agents must be closed after findings receipt persistence.
- HARD STOP: do not skip `enter-task-mode`; compile/review/completion evidence is invalid without explicit task-mode entry.
- HARD STOP: do not skip `load-rule-pack`; reading the top-level router alone is not enough to prove downstream rule loading.
- Files that were already changed before `enter-task-mode` do not stop a task. They stay outside its scope unless the task row, the approved plan or you name them, also when they change again while you work; never review, stage or commit them with the task. If you changed such a file for the task yourself, run the `classify-change` command that the gate prints beside its `TellUser` line.
- HARD STOP: do not launch required reviewers without `build-review-context`; completion requires review-skill telemetry.
- HARD STOP: do not force-stage ignored orchestration control-plane files just because gates, changelog, or reviews reference them.
- HARD STOP: do not set or hand-edit the `TASK.md` status to `DONE` until completion gate is `COMPLETION_GATE_PASSED`, every review finding is either resolved or explicitly deferred with `Justification:`, and the generated final user report is delivered in mandatory order; completion finalization performs the normal queue sync.
- HARD STOP: a mandatory gate/tooling failure (`Unknown gate`, missing CLI, build dependency errors, stale bundle mismatch) is no license to bypass the orchestrator or to go on without the gate. Fix the cause when it is in your reach and rerun `next-step`; otherwise report it to the operator with the exact command and stderr.
- HARD STOP: do not use agent-authored scripts to batch, loop over, or "green-light" orchestrator gates or to write review, receipt, routing, telemetry, status, or commit-readiness evidence unless the task itself is to change orchestrator code.
- HARD STOP: do not fabricate review artifacts, receipts, routing metadata, telemetry, task statuses, or claims that a task is commit-ready when the required gate evidence is absent.
- If compile command or workflow infra files are hotfixed inside current task, scope is expanded and full re-run is mandatory: preflight -> compile gate -> required reviews gate -> doc impact gate -> completion gate.

## Reviewer Independence
- Mandatory reviews can never be skipped.
- Mandatory reviews must be spawned as fresh-context sub-agents on every provider. The implementation agent must not satisfy a required review in-place.
- Reusing a prior review artifact or receipt is valid only through explicit current-cycle reuse evidence. Reusing the same reviewer session for a new mandatory review is not valid fresh-context launch evidence.
- After the review receipt is persisted by `record-review-result` or `record-review-receipt`, close or release the reviewer sub-agent session.
- Provider launch contract:
  - Codex: use sub-agents with isolated review context.
  - Cursor: use delegated reviewer sub-agents with isolated context.
  - Claude Code: use Agent tool/sub-agents with `fork_context=false`.
  - Gemini: use delegated reviewer sub-agents with isolated context.
  - Qwen: use delegated reviewer sub-agents with isolated context.
  - GitHub Copilot CLI: use `task` tool with `agent_type="general-purpose"` (one reviewer per isolated task run; never a built-in specialized agent such as `code-review`, which ignores the Garda reviewer report contract).
  - Windsurf: use delegated reviewer sub-agents with isolated context.
  - Junie: use delegated reviewer sub-agents with isolated context.
  - Antigravity: use delegated reviewer sub-agents with isolated context.
  - Providers or bridges without delegated reviewer support are not eligible to satisfy the mandatory review workflow until delegated launch support exists.
- If runtime identity is missing, contradictory, still relies on canonical SourceOfTruth fallback, or does not attest launchable reviewer subagents, rerun `enter-task-mode` with explicit runtime identity before `handshake-diagnostics` or `build-review-context`.
- Launch required reviewers in dependency order. If `test` depends on a current-cycle upstream `code` result, finish the upstream accepted findings receipt and findings-satisfied materialization before any downstream reviewer launch.
- Reviewer execution mode must be recorded in review receipts and telemetry:
  - `reviewer_execution_mode`: `delegated_subagent`.
  - `reviewer_identity`: provider-assigned reviewer id with `agent:` scope.
  - Historical `same_agent_fallback` receipts may be read for diagnostics only; they do not satisfy a fresh mandatory review cycle.
  - Gate diagnostics must explain whether each review has valid delegated fresh-context execution evidence.

## Remediation Review Modes
- `reviewer_execution_mode` remains `delegated_subagent`; `review_execution_mode` independently records review scope as `FULL` or `DELTA`.
- The first accepted review for every effective lane is always `FULL`. `DELTA` is bounded repair verification chained to authenticated exhaustive coverage, never an initial or standalone review.
- Refining `--task-intent` wording with unchanged task scope, acceptance criteria and verification requirements preserves passed lanes. The restart event binds both wordings to the task; subsequent reviewers receive the latest intent while earlier reviews retain their original evidence. Requirements belong in TASK.md scope, the linked task card, operator decisions or the approved plan. A change to those criteria/artifacts, or an unapproved review policy change, requires every required lane in `FULL`. Intent-only requirements without durable scope, and changes to intent-derived verification obligations, fail closed to `FULL`; record new requirements in the criteria before acceptance.
- A workspace profile enables `DELTA` only by explicitly declaring a valid schema-2 `review_remediation_mode_policy`. Profiles without that field and schema-1 policies that have not passed through init migration, including legacy workspaces, resolve fail-closed to `FULL`-only behavior.
- The immutable task profile snapshot owns the mode policy for the active lifecycle. Editing profile configuration never changes an already locked task snapshot.
- Every built-in review lane is eligible for `DELTA` by default under schema 2. A profile may add custom review-catalog lanes by stable lowercase kebab-case ID or remove individual lanes from `delta_eligible_review_types`, including all lanes, to force only those lanes to `FULL`. Eligibility remains bounded by configured file/line/consecutive-review limits and requires unchanged task criteria, policy, catalog, dependency graph, full-scope membership, and authenticated baseline lineage.
- Ambiguous or global impact, generated churn, protected control-plane/policy changes, API/auth/security/database/schema/dependency/infrastructure/secret/lockfile boundaries, unavailable impact, oversized changes, periodic-full thresholds, stale or altered evidence, and dependency invalidation force `FULL`.
- A `DELTA` context carries exact remediation targets plus complete prior-scope lineage. Findings outside the delta remain preserved until authenticated reconciliation resolves or disposition-locks them.
- Status, profile output, stats, receipts, and task-audit reports expose the configured/legacy policy state and observed `FULL`/`DELTA` modes. These are diagnostics over gate-owned contracts, not alternate routing authority.
- For new cycles, validated findings plus locked disposition state form the release gate; reviewer-authored verdicts are forbidden.
- Historical verdict tokens remain readable for audit-only compatibility:
  - code: `REVIEW PASSED`
  - db: `DB REVIEW PASSED`
  - security: `SECURITY REVIEW PASSED`
  - refactor: `REFACTOR REVIEW PASSED`
  - optional specialist verdicts when enabled and required:
    - api: `API REVIEW PASSED`
    - test: `TEST REVIEW PASSED`
    - performance: `PERFORMANCE REVIEW PASSED`
    - infra: `INFRA REVIEW PASSED`
    - dependency: `DEPENDENCY REVIEW PASSED`

## Navigator Status Semantics
- `READY`: go on. Run the stated command, or do the work that `Next` and `Reason` name and rerun `next-step`. Do not stop, and do not ask the operator for permission; only a command that itself needs the operator's approval still waits for it.
- `WAITING_FOR_OPERATOR`: ask the operator the question in `Next` and `Reason` in plain words. After the answer run the stated command, or rerun `next-step` if none is stated. Never answer the question yourself.
- `DONE`, `DECOMPOSED` and `SPLIT_REQUIRED` keep the meaning they have in `TASK.md`.
- A failed gate or check is not a stop: read its output, fix the cause and rerun `next-step`. If the failing tests have nothing to do with the task, run the check once more before you look for the cause.

## BLOCKED Semantics
- `BLOCKED` is a queue status only: the row is set aside, and no next stage of that task may start.
- Resume it only after the recorded cause is resolved.
- Record `blocked_reason_code` in `TASK.md` notes or task-event diagnostics. Do not hand-edit the active status cell to `BLOCKED` as a substitute for a failed mandatory gate or explicit operator decision.
- When broken infrastructure needs the operator, report: the exact command, `cwd`, chosen CLI path, and `stderr`.

## DECOMPOSED Semantics
- `SPLIT_REQUIRED` means a scope-budget guard, review-cycle auto-split guard, or strict decomposition `split-required` decision latched the parent task before ordinary continuation. Do not run classify, compile, review, task test validation, completion, or final closeout gates on a `SPLIT_REQUIRED` parent.
- A `SPLIT_REQUIRED` parent clears only when linked child tasks are added so `next-step` can transition it to `DECOMPOSED`, or when an explicit operator reset/discard command clears the task.
- `DECOMPOSED` means the parent task was intentionally split because scope-budget, review-cycle, or strict-decomposition guardrails made the monolithic lifecycle too large.
- A `DECOMPOSED` parent is not an executable lifecycle scope: do not run classify-change, compile, review, task test validation, or completion gates on the parent.
- `next-step` must route a `DECOMPOSED` parent to the next unfinished child task; nested decomposed parents should resolve to the next unfinished leaf child.
- Parent completion freezes the decomposition origin and `parent_audit.enabled`. Explicit manual-at-creation groups always complete automatically; runtime splits complete automatically when the setting is off. Native child SOURCE acceptance, immutable graph identity, WIP custody and genuine original failures remain mandatory. A merely configured global test command is not an original execution obligation.
- When the frozen audit is on, follow `next-step` through the dedicated `parent-audit` phases: original executed validations, generated combined-diff input, fresh delegated reviewer launch, actual launch identity, returned findings and native acceptance. Do not run the ordinary leaf lifecycle on the decomposed parent. Review each original requirement and integration once. No findings completes the parent; findings create exactly one grouped F-task. Accepting that task's ordinary SOURCE closes the parent without repeating aggregate review or reopening original children.
- Failed or interrupted aggregate attempts resume through native phases without reset and do not consume the one completed audit. Retained runtime parents require an explicit native compatibility choice and reason; never infer it from current global settings or rewrite historical events.
- Enter the routed child task and refresh preflight, then record its task-scoped test selection. Keep current-child tests covered and exclude suspended siblings. Keep an already-suitable command through the same selector. Operator confirmation is required only when `task_test_selection.require_operator_confirmation` is enabled; refresh the selection during the active child cycle when scope changes.
- Existing legacy `BLOCKED` rows whose notes clearly say "Paused for split", "Split into ...", or "Continue via child tasks" may be treated compatibly as decomposed parents until a safe migration updates the status cell.
- When review-cycle auto split is enabled, the guard should move the parent to `SPLIT_REQUIRED`; the agent should create maximally small child tasks, rerun `next-step` on the parent so the gate transitions it to `DECOMPOSED`, and execute those children through normal gates.
- For a strict decomposition `split-required` decision, linked children must match the decision artifact: each proposed child id is explicitly linked from parent notes, exists as a `TASK.md` row, is parent-derived, and uses profile `strict`. Extra linked parent-derived children outside the artifact, missing child rows, non-parent-derived child ids, or non-strict profiles keep the parent blocked instead of relaxing strictness.

Task test validation uses `gate task-test-validation` and `--task-test-*`. Legacy `full-suite-validation`, `--full-suite-*` and config `full_suite_validation` remain aliases of the same contract (`task_test_validation` is accepted too). Stored event IDs, artifact names and binding keys retain their names for evidence compatibility. A new entry, re-entry or reset never inherits an executable selection. Select the current task tests again.
