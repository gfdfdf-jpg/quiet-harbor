# Finding a runtime decision

Start with the command that produced the output. The paths below refer to a
source checkout. A command does its work and records evidence, and the navigator
later reads that evidence to choose the next step. When a route looks wrong,
compare the inputs used by the reader with the evidence recorded by the command
that ran before it.

## Entry points

| Question | Where to look |
| --- | --- |
| Which command ran? | The [launcher](bin/garda.ts) loads [the CLI](cli/main.ts). [Runtime startup](cli/runtime-main.ts) parses global flags and expands aliases before [dispatch](cli/commands/command-dispatch.ts). Follow `handleGate` in the [gate router](cli/commands/gate-command.ts) for the individual handler. |
| Why was this step selected? | The [next-step handler](cli/commands/gate-next-step-handler.ts) passes CLI options to the [navigator](gates/next-step/next-step.ts). `resolveNextStepDecisionRoute` evaluates the checkpoints, and the [decision engine](gates/next-step/next-step-decision-engine.ts) defines their precedence. |
| What can next-step change? | Inspection only plans [effects](gates/next-step/next-step-effects.ts). `executeNextStepEffects` in the navigator inspects again and rejects a stale plan before running it. |

## Task stages

| Stage | Command and evidence | How next-step reads it |
| --- | --- | --- |
| Startup and scope | `runEnterTaskModeCommand` in the [task-mode flow](cli/commands/gate-flows/task-mode/task-mode-flow.ts) uses [entry scope](cli/commands/gate-flows/task-mode/task-mode-entry-scope.ts) for planned files and [entry protection](cli/commands/gate-flows/task-mode/task-mode-entry-protection.ts) for protected work. | [Startup routing](gates/next-step/next-step-startup-routing.ts) |
| Workspace classification | [Workspace classification](cli/commands/gate-flows/compile/compile-flow-classify-workspace.ts) reads the Git snapshot and classifies the changes. The [classify flow](cli/commands/gate-flows/compile/compile-flow-classify.ts) then applies task policy and writes the preflight. | [Workspace readiness](gates/next-step/next-step-preflight-workspace-readiness.ts) compares the preflight with current files. |
| Compile | `runCompileGateCommand` in the [compile flow](cli/commands/gate-flows/compile/compile-flow.ts) | [Compile route](gates/next-step/next-step-compile-route.ts) |
| Required tests | For `task-test-validation`, follow `runFullSuiteValidationCommand` in the [validation flow](cli/commands/gate-flows/full-suite/full-suite-validation-flow.ts). The [task test config](gates/full-suite/task-full-suite-config.ts) shows which tests were selected. | [Test routing](gates/next-step/next-step-full-suite-routing.ts) |
| Review reuse | `runBuildReviewContextCommand` in the [context flow](cli/commands/gate-flows/review-context/review-context-flow.ts) accepts a current review or checks [earlier evidence](cli/commands/gate-flows/review-context/review-context-flow-historical-reuse.ts). | [Reuse decisions](gates/next-step/next-step-review-reuse-decisions.ts) |
| Reviewer launch | The [prepare handler](cli/commands/gate-review-handlers/launch/review-launch-prepare-handler.ts) chooses between [publication](cli/commands/gate-review-handlers/launch/reviewer-launch-publication.ts) of a new attempt and [recovery](cli/commands/gate-review-handlers/launch/reviewer-launch-recovery.ts) of an interrupted one. | [Launch route](gates/next-step/next-step-reviewer-launch-route.ts) |
| Review result | Follow `record-review-result` to the [result handlers](cli/commands/gate-review-handlers/result/review-result-handlers.ts). `writeReviewArtifactsWithRollback` in [artifact storage](gate-runtime/review/review-artifacts.ts) restores the files if publication fails. [Family rollback](cli/commands/gate-review-handlers/result/review-artifact-family-rollback.ts) covers rejected findings. | [readReviewArtifactState](gates/next-step/next-step-review-artifact-readers.ts) checks the saved evidence, and [verdict authority](gates/next-step/next-step-review-verdict-authority.ts) maps verified findings to a verdict. |
| Restart | `runRestartReviewCycleCommand` in the [review restart](cli/commands/gate-flows/recovery/recovery-flow-review-cycle.ts) handles review fixes. The [coherent restart](cli/commands/gate-flows/recovery/recovery-flow-coherent-cycle.ts) starts a fresh task cycle. | [Failed-review recovery](gates/next-step/next-step-failed-review-recovery.ts) and [preflight recovery](gates/next-step/next-step-preflight-recovery.ts) |
| Closeout | `handleCompletionGate` in the [task handlers](cli/commands/gate-task-handlers.ts) runs the [completion check](gates/completion/completion.ts). [Finalization](cli/commands/gate-flows/completion/completion-finalization.ts) publishes DONE and owns its rollback. | [Closeout routing](gates/next-step/next-step-closeout-routing.ts) and [completed closeout](gates/next-step/next-step-completed-closeout.ts) |
| Follow-up tasks | The [follow-up flow](cli/commands/gate-flows/review/review-follow-up-task-flow.ts) calls [task materialization](gates/review/review-findings-follow-up-tasks.ts). For grouped tasks, `handleTaskAuditSummary` in the task handlers finishes the closeout. | [Post-review routes](gates/next-step/next-step-post-review-routes.ts) |
| Parent audit | The [parent audit handler](cli/commands/gate-parent-audit-handlers.ts) runs each phase. | [Parent navigation](gates/parent-audit/parent-audit-navigation.ts) |

## Other directories

| Directory | What it holds |
| --- | --- |
| `core` | Shared building blocks: paths, checked file and Git reads, hashing, file transactions and command quoting. |
| `gate-runtime` | The [task timeline](gate-runtime/timeline/task-events-io.ts), filesystem locks, review artifacts and output filters used by the gates. |
| `lifecycle` | Commands that change an installation: [update](lifecycle/update/update.ts), rollback, uninstall, cleanup and backups. They hold the [lifecycle lock](lifecycle/lock/lifecycle-lock.ts). |
| `materialization` | Writes the managed files of a workspace: [install](materialization/install.ts), [init](materialization/init.ts), [reinit](materialization/reinit.ts) and rule refresh. |
| `policy` | Resolves profiles and review lanes. The [effective review snapshot](policy/effective-review-snapshot.ts) is the result that preflight records. |
| `runtime` | Skills and [skill packs](runtime/skill-activation.ts), config loaders and the derived [SQLite catalog](runtime/sqlite-catalog/sqlite-catalog.ts). |
| `reports` | The [static report](reports/static-html-report.ts) and the [local UI](reports/ui/local-ui-server.ts), both built from the same report data. |
| `schemas`, `validators` | Config and plan schemas, and the `status`, `verify` and [`doctor`](validators/doctor.ts) checks. |

## When the suggested command looks wrong

- For unexpected files, compare the [entry plan](gates/next-step/next-step-startup-entry.ts)
  with the [files selected for the first classification or a refresh](gates/next-step/next-step-workspace-scope.ts).
- For a repeated test command, check [which tests the task requires](gates/next-step/next-step-full-suite-readiness.ts)
  before tracing the [recovery path](gates/next-step/next-step-full-suite-recovery.ts).
- For a request to update project memory, compare the recorded documentation impact
  with [the current memory state](gates/next-step/next-step-project-memory-closeout.ts).

For nested parents, start at `inspectParentCompletion` in the [parent state](gates/parent-audit/parent-audit-state.ts).
The recursive reads share `withNativeParentReadScope` in the [parent proofs](gates/task-audit/task-audit-summary-parent-obligation-proofs.ts).
Only the outermost call rechecks the qualified result and releases the scope.

## Before a change

Compare the prior cycle with the current scope before changing reuse decisions.
For a structural change, use the [architecture check](../docs/architecture-check.md)
and compare the same affected tests before and after the edit.
