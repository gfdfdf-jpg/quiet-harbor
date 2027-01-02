# Changelog

## 2.0.0-rc.46

Unreleased development candidate. The latest stable release is 1.4.4.

- Review selection separates required checks from suggestions. Follow-up tasks honor their own explicit review requests.
- Reviewers can submit a report before the launcher receives the reviewer ID. Garda waits for delegation evidence before accepting the result.
- Parallel tasks get clearer ownership and file conflict guidance. Temporary coordination files no longer count as task changes.
- Review corrections and completion use evidence from the current review cycle.

## 2.0.0-rc.45

Unreleased development candidate. The latest stable release is 1.4.4.

- Reviewers can submit reports directly to Garda. The launcher can relay the original report when direct submission is unavailable.
- Task authors can request specialist reviews with reasons in Notes. After implementation the navigator shows the selected reviews so the author can add any missing ones.
- Ordinary documentation edits preserve valid build, test and review results. Concurrent tasks retain their own evidence across unrelated commits.
- Completed tasks report accepted follow-ups from their original evidence. The reference stand processes result archives in smaller groups.

## 2.0.0-rc.44

Unreleased development candidate. The latest stable release is 1.4.4.

- Reviewers return JSON through the launcher. Garda checks and saves the original report and any corrected reply.
- Navigation retries interrupted reads, keeps a neighbour's late documentation out of the current task and preserves review receipts during a validated closeout retry.
- Test-first keeps the observed target of a custom file-based check. Large sweep groups now run in smaller batches with independent controls.

## 2.0.0-rc.43

Unreleased development candidate. The latest stable release is 1.4.4.

- Ordinary documentation added or edited during closeout keeps the current build and review evidence when the reviewed implementation is unchanged.
- Completion can revalidate a snapshot interrupted by concurrent review publication. Risk-only follow-ups explain how to record a verified audit without editing a file.

## 2.0.0-rc.42

Unreleased development candidate. The latest stable release is 1.4.4.

- Navigation reports when build diagnostics or failing tests point to pending files owned by one other active task. The hint preserves the required checks and existing recovery commands.
- Reviewer handoffs use shorter instructions for submitting reports. Startup guidance explains how an executor can use a coordinator for an independent review.

## 2.0.0-rc.41

Unreleased development candidate. The latest stable release is 1.4.4.

- A launcher can deliver an independent reviewer's original JSON over stdin when the assigned draft file is missing. Completion checks the started launch and the report before saving it.
- Test-first recovery carries declared report files into GREEN and can use a later capture that identifies the selected cases.
- Split-task navigation avoids redundant workspace checks. The reference stand exercises delivery of FULL and DELTA reports and distinguishes the Windows filesystem work of different recovery stages.

## 2.0.0-rc.40

Unreleased development candidate. The latest stable release is 1.4.4.

- Filtered Node test runs now count only confirmed cases from retained TAP or spec output. Retry hints avoid repeating filters that skipped the requested case.
- Parent completion now directs the executor to pending nested follow-ups, including those added while the parent status is being written.
- The reference stand separates navigation, execution, recovery and measurement without changing its scenario expectations.

## 2.0.0-rc.39

Unreleased development candidate. The latest stable release is 1.4.4.

- Staging unchanged files after completion preserves focused validation carried across an approved review policy change. Active reviews and staged-only reviews retain their original checks.
- Review coverage diagnostics no longer credit inconsistent completion counts.
- The reference stand verifies optional follow-up edits, recorded failure rechecks and interrupted builds with changed inputs. Failed field checks now leave a failed summary with the verified scenario results.

## 2.0.0-rc.38

Unreleased development candidate. The latest stable release is 1.4.4.

- File requests between active tasks now identify circular waits and suggest a handoff order. Owners can release eligible unchanged files after pausing their work.
- Test selection can proceed beside an authenticated audit without changes. Independent tasks keep their own files.
- Review corrections follow the affected review scope. Reset now accounts for retained scope approvals, and split work preserves working tree line endings.

## 2.0.0-rc.37

Unreleased development candidate. The latest stable release is 1.4.4.

- Before suggesting a deferred fix, the navigator checks DELTA eligibility, review history and cited files. The executor can estimate the edit against the active profile limits and skip uncertain work without delaying closeout.

## 2.0.0-rc.36

Unreleased development candidate. The latest stable release is 1.4.4.

- Follow-up profiles use the strongest applicable reviewer recommendation and risk level, independent of finding count.
- A failed mandatory check can reopen implementation after review. Passing builds and validations can be reused when their bound inputs are unchanged.
- Completion audits recognize a corrected response from the original reviewer and keep reports on a consistent workspace snapshot.
- Declared test scripts retain their role during remediation. A dead local configuration writer without a pending transaction no longer blocks reads.

## 2.0.0-rc.35

Unreleased development candidate. The latest stable release is 1.4.4.

- Task validation isolates independent changes in a shared workspace and keeps reviewed builds current for planned documentation.
- The navigator identifies pending work from other tasks before a split or project-wide acceptance check.
- Completion audits reconcile findings that a later review verified as fixed.

## 2.0.0-rc.34

Unreleased development candidate. The latest stable release is 1.4.4.

- The built-in free profile trusts declared test entrypoints. Required case checks retain a reviewer even when another domain review is requested.
- New installations select follow-up profiles by severity for ordinary tasks. Updates preserve existing profile choices.
- Follow-up notes preserve test-first declarations. Validation guidance now distinguishes missing coverage from inconclusive matching.
- The shipped review schema accepts exceptions raised by the code under test.

## 2.0.0-rc.33

Unreleased development candidate. The latest stable release is 1.4.4.

- Audits reuse verified no-change decisions when the review policy is refreshed and the evidence still matches.
- Expected-red reviews can cite exceptions raised by the code under test. Failures to start a test still do not count.
- The built-in free profile skips routine review for exact test selectors. Ambiguous selections require test review without automatically adding code review.
- The synthetic stand checks recovery and review counts and publishes a compact summary.

## 2.0.0-rc.32

Unreleased development candidate. The latest stable release is 1.4.4.

- Agents can add related project files to tasks and follow-ups by listing the paths before editing. The original task requirements and mandatory checks still apply.
- Reviewer handoff explains how to record a provider that returns only a canonical task name.
- Local commits ignore inherited Git transport settings and still reject workspace and index overrides.
- Checklist events go to the project's task history. A verified full replacement review can stand on its own when a superseded review file is lost.

## 2.0.0-rc.31

Unreleased development candidate. The latest stable release is 1.4.4.

- Task resets report incomplete cleanup, preserve started follow-ups and respect custom history locations.
- Local commits check the accepted files before writing to Git. Recovery keeps the original task scope when other changes were present at entry.
- Test selection handles renamed files and ambiguous short names. Required plan commands survive a parent audit.
- Restoring suspended work preserves executable permissions and keeps child files separate. A submodule revision change invalidates earlier validation.
- A finished review can be recorded before startup recovery. Independent reviews survive an equivalent rebuild when their original order, files and results are verified.
- Completed tasks can recover missing Markdown reports from the original JSON when the regenerated bytes match the recorded completion.
- The synthetic stand checks large checkpoint families without loading all the records into memory at once.

## 2.0.0-rc.30

Unreleased development candidate. The latest stable release is 1.4.4.

- `git add` of a task file without editing it no longer stops the task with `repeated-state`. Git counts the lines of a staged file differently from a new one, and the classification kept the earlier count while `next-step` used the new one. The stored count now depends on the Git index too.
- A review stays valid when only the record of the passed compile was lost or damaged and the code, the commands and the test results are the same. A running reviewer also finishes when a document or a new test outside the reviewed files is added; the new file is handled after the result is recorded. When a reviewed file changes, the review repeats as before.
- `gate required-reviews-check` no longer takes `--skip-reviews`, `--skip-reason` and `--override-artifact-path`. A skipped required review was always refused, so the options never worked; the agent rules no longer describe them.
- A validation from an approved plan is printed with a limit of 60 minutes. Single focused tests keep 2 minutes.
- When a focused run is refused because files changed after the classification, the message says so and separates the reason from the command.
- When a changed test is already in the current classification, only a new test selection is asked for. Before, the text also asked for another classification.
- The quality checklist prints the path of its questions once, and the path is right for a custom reviews folder.
- `gate restart-review-cycle` lists required reviews that have not run yet as `not_run_yet_review_types` instead of among the preserved ones.
- The first example of a focused test in the command rules names the current classification with `--preflight-path`.
- New projects have the tests of each task turned on. `update` turns them on in existing projects unless the settings journal shows that somebody changed this setting. Only the tests of the task run, not the full suite.
- `agent-init`, `status` and `setup` call this setting `Task tests` instead of `Mandatory full-suite`. Setting keys and commands did not change.
- `agent-init` writes the answered language and brevity into `00-core.md` and `USAGE.md` and lists what verification found when it fails. When only the project memory was accepted so far, it ends successfully with `AgentInit: MEMORY_ACCEPTED`.
- `reinit` keeps the `agent-init` checkpoints as they were instead of marking unfinished ones as done.
- `setup --dry-run` writes nothing. It shows the plan, prints `Setup: DRY_RUN` and is refused while a task is active.
- `gate task-reset` checks the task row in `TASK.md` before it deletes any history. When the status cannot be written because of a broken header, a damaged row or two rows of one task, nothing is deleted and the reason is named.
- Closing a task no longer removes reviewer scratch files of another task whose id starts with the id of the closed one.
- A failed closeout or a failed handover of failing tests to a repair task restores only its own rows in `TASK.md`. Before, the whole old file came back and a change another task made meanwhile was lost.
- When another repair task is linked and the handover is repeated, the first copy of the parent's edits is kept. Before, a second, empty copy replaced it and restoring gave nothing back.
- After `git mv` the old file name counts as part of the task when a task is split or its failing tests are handed to a repair task.
- `gate task-reset --reopen` refuses while a started review follow-up still needs the evidence of the parent, and names that task. It also removes the note about follow-up tasks when it deleted their record.
- A running reviewer is not thrown away when the agent reloads the rules or when another review has to be prepared again.
- `required-reviews-check` called before the build or the task tests is refused without recording a failure, so a passed test result still counts.
- After files changed, a damaged startup record no longer replaces the restart that asks for approval with one that is refused.
- With a damaged task entry the startup commands give one piece of advice: run `next-step`.
- A review follow-up task passes a review that leaves only residual risks. The risks are listed in `TASK.md` under `Open LOW review findings`. Critical, high and medium findings block as before. Update a project while none of its review follow-up tasks is in progress: their reviews recorded by an earlier version do not match this rule.
- An open low finding of a reused review is marked `files changed since the review; recheck` when any task file changed after that review.
- The final report of a follow-up task that changed code names the validation of its parent that did not run.
- New projects create one follow-up task per parent in the `strict` and `docs-only` profiles too. Existing projects keep their setting.
- A `.txt` file is documentation only in a documentation folder, under a document name such as `README.txt` or by its exact configured path. Others, such as `robots.txt` or `meson_options.txt`, need the build, the tests and the code review.
- When a selected test is not recognised by its name, the classification is refreshed before the tests run, not after.
- The refusal to add a README or a settings file to a task says that the file can simply be edited.
- Repeated tests are compared by their counts too when a lost build record is restored without a test report file.
- A review can cite line 1 of an empty file.
- File names with brackets, such as `app/[id].ts`, are read literally when the files of a closed task are checked.
- `init --dry-run` works before the first install and prints `Init: DRY_RUN`. `reinit` updates `USAGE.md`.
- A workflow settings file that holds `null` is refused with one clear line by the quality checklist. When a settings merge fails during `init`, the status says that nothing was written.
- The unused catalog of desktop client names was removed. It did not affect the choice of a provider.

## 2.0.0-rc.29

Unreleased development candidate. The latest stable release is 1.4.4.

- Removed the unused `GARDA_EXECUTION_PROVIDER` setting. `next-step` identifies the provider from session markers.
- When files were changed again after `git add` and a classification, `next-step` prints the classification of the current files at once. Before, it offered the test selection, the selection refused and asked for a new classification, and so on in a circle. Later edits of `TASK.md` and the project change log no longer block the test selection.
- After a repair, a review that waits only for the refreshed quality checklist is described as the ordinary next step instead of an invalid trust-boundary analysis. A real fault keeps its full text.
- The result of recording a review counts blocking findings and residual risks on separate lines. The decision about the review is unchanged.
- `cleanup task-purge` and the retention of finished tasks remove every review file Garda writes for a task: the snapshot and the signed history of its reviews, accepted claims, rejected reports with their corrections and failed task entries. Before, these files stayed forever. Files of active tasks and of tasks with a similar id are not touched. The retention keeps the final report, the receipts and the signed navigation record of the final closeout, so a finished task stays `DONE`.
- The large modules behind the navigator, reviews, reports, updates and cleanup were divided by subject. Commands, messages and records did not change.

## 2.0.0-rc.28

Unreleased development candidate. The latest stable release is 1.4.4.

- When a reviewer has to be launched, `task <id> advance`, `next-step` and `prepare-reviewer-launch` print only that a new reviewer is needed, the one line to hand to it, the one command to run after the launch and the path of the launch file. The reviewer prompt, the other command variants, hashes and paths stay in `reviewer-launch.json`, including the copy-paste prompt for a client that cannot give a reviewer a file path.
- `workflow set --task-test-command` for a task prints only the recorded command, its test files and the next command instead of all project settings.
- `task <id> finish` records the project-memory result itself and goes on when nothing in the project memory has to be updated. It still stops when the memory needs an update and for the documentation question. The recorded and the printed mode is the one the project is configured for now, not the mode of an older record.
- The suggested commit command no longer uses the task title as the message. It asks to describe the actual change in plain words, without task numbers.
- The review context no longer mentions operator decisions when a task has none.
- The suggested documentation rationale no longer contains an instruction to update the project memory first. The project-memory step and its order before the documentation decision are unchanged.
- The messages about a missing or outdated rule pack, a missing classification and an outdated shell check name the Garda path of the installed project in `NextCommand`, so the printed command starts.
- After a reviewer returned, `complete-reviewer-launch`, `next-step` (also with `--verbose`) and `preprompt task` print one command to record the review: `task <id> advance --reviewer-phase returned`. This also covers a finished review of another lane and a review that was running when the review policy changed. `gate record-review-result` keeps working and is printed only where `advance` cannot record the report: no report file was bound to the launch, or a rejected report was corrected.
- `gate human-commit --task-id` prints one line after a successful commit: that the commit was created, its short hash and the number of files.
- When the project allows local commits, a finished task no longer prints an empty `CommitQuestion:` line or the sentences that ask for approval before the commit. Without that permission nothing changes.
- `gate restart-review-cycle` no longer asks for an impact analysis. The options `--impact-analysis` and `--impact-analysis-path`, the form with eight topics and the guessing from its words are gone, and the printed restart command runs as it is. Which reviews repeat is still decided by comparing the changed files with the previous review; when no comparison is available, every required review repeats, as before. An ignored file named only inside that form is no longer accepted; one named by the failed review or the task plan still is.
- After a change, `next-step` asks again only the quality-checklist questions the change reaches. When only tests changed, these are the question about tests and the question about wrong input; the other answers stay and are recorded as taken over from the earlier answer for the same non-test files. An answer that still required an action is always asked again. When anything else changed, all questions are asked again as before, and when nothing changed, all answers stay.
- Files that were already changed when a task starts no longer stop it and lead to no question. The agent names only the files of its own task; the files the task row or the approved plan names belong to it too. All others stay outside the task, untouched and uncommitted, and the entry prints one line for the user with their number. When such a file changes again while the task runs, classification, reviews, completion and the commit go on without it, and the gate that notices it prints one line for the user; before, the task stopped with a question. An agent that changed the file for the task itself gets the exact command that takes it in. A changed file of Garda's protected control plane still stops the task.
- The test selection step says at once that a command which does not name each test file itself also needs `--task-test-plan`, and prints the exact JSON with the changed test files filled in. The check itself is unchanged.
- When a selection declares a changed file as a test and no file changed since the last classification, only the classification is refreshed. Rules, handshake, shell smoke, checklist answers, focused runs and the passed compile stay valid and are not repeated. The carried compile result names the original run and its time. Any changed byte repeats everything as before. So does a task that was classified from staged files.
- A finished task stays `DONE` in `next-step`, the task audit, the parent audit and the summaries, whatever happens to its files later. `gate human-commit` still refuses a file of the task that changed after the review; a project-memory update by a later task is no reason to refuse.
- When the test files of an earlier selection changed, the printed selection command asks for a new description of what the tests check instead of repeating the old one.
- Adding a file to a running task before the file exists only records it as part of the task. Garda compiles once later, when the files are ready, and claims no compile result until then.
- When the task-mode file that pins the task policy is lost, damaged or replaced by an older version, `next-step` restores its exact bytes from a kept copy that the signed task history confirms. `task <id> advance` does this by itself. The task continues where it was and finished reviews stay valid. The operator reset remains only for a file whose copy is lost or changed too, and commands that refuse because of the file name `next-step` as the way on.

## 2.0.0-rc.27

Unreleased development candidate. The latest stable release is 1.4.4.

- A task that starts from an approved saved plan takes the already modified files the plan names as its planned scope, so classification and all later steps accept them without asking. Files the plan does not name stay protected. A plan that names only patterns does not answer the question about modified files.
- Every mandatory review category must be assessed again. A report that leaves one out is invalid; the message names each missing category with its question, and the same open reviewer completes the report. Marking a category or the wrong-input rule of the quality checklist as not assessed is no longer possible, and the checklist question shows a short filled example instead. A review or checklist recorded with such an open answer has to be repeated.
- While quality-checklist actions are open and a check of the approved plan has no passing result, `next-step` prints the exact command of that check. When all of them passed, it says so and asks for the open actions and a new answer; Garda never changes an answer itself. The question about tests says that Garda runs the compile check, the task tests and the checks of the plan itself later.
- When a new reviewer has to be launched, `next-step` says so in its first line and that no operator decision is needed. It prints the exact line to hand to the reviewer, and the printed start command names the reviewer's client. The advice to stop stays only for a client that cannot start any reviewer.
- The review context says that no operator decision is recorded when a task has none, also when `TASK.md` has no `## Operator Decisions` section. A damaged decision stays `invalid`, and its reason is named.
- The reviewer launch text says to read the handoff files as UTF-8 and gives the Windows PowerShell command that shows letters outside ASCII correctly.
- A finished task whose files were changed only by its finished follow-up tasks stays `DONE` in `next-step`. Any later change is reported as before. A task audited from its staged changes keeps the old behavior. This needs the file states that completion records since 2.0.0-rc.26.

## 2.0.0-rc.26

Unreleased development candidate. The latest stable release is 1.4.4.

- A task whose files are separate from those of the other unfinished tasks starts and resumes without asking the operator. When both need the same file, `next-step` names it and leads to the unfinished task first. What another task changes, finishes or commits meanwhile no longer stops a task.

## 2.0.0-rc.25

Unreleased development candidate. The latest stable release is 1.4.4.

- When the launch file of an already recorded review is lost or damaged and the review has to be proven again, `next-step` repeats only that review instead of offering a launch preparation that is refused every time.
- After a failed task test, selecting the same tests again leads to one more run instead of the same selection step without end. If they fail again, `next-step` asks to fix the cause in this task.
- When a task whose profile has no code review changes code, the code review is added to this task and the work goes on; before, the task stopped at a refusal. A task that asks for a security review gets it in the same way. The profile itself does not change. Only a project that has the review switched off still refuses and names the command that keeps the code edit out of the task.
- `required-reviews-check` run while a review still has to be launched or recorded is refused before it records a failure, so the test evidence of the task no longer has to be repeated.
- Repeating the task tests during closeout says that the result is still valid and names the next step instead of failing.
- Review categories and the quality-checklist question about wrong or outdated input now say in plain words what to read in the changed code and its tests. Three categories have clearer names (`input-validation`, `external-data-checks`, `wrong-input-handling`), and the rule `trust_boundary_adversarial_analysis` is now `wrong_input_handling`. `garda update` renames it in the workflow config and keeps the project's own text and on/off choice. A project rule that already uses the new id is kept as `project_wrong_input_handling`. The obligations and evidence rules are the same, and finished reviews with the earlier names stay readable.
- A review category that a reviewer cannot assess no longer stops a task. The same reviewer is asked to complete its report, then one fresh reviewer repeats the review. If categories still stay open, the review is recorded with them named as not assessed in the receipt, the completion result, the audit and the final report. They are never shown as assessed, and blocking findings fail the review as before.
- When the main agent cannot assess the wrong-input rule of the quality checklist, it can answer WARN with an empty matrix and its reason. The task continues, the reviewers are asked to look at it, and the final report names it as not assessed.
- When a selected task test command runs a changed check script without a mapping, the first refusal of `workflow set --task-test-command` names everything that is missing and prints a corrected command that works.

## 2.0.0-rc.24

Unreleased development candidate. The latest stable release is 1.4.4.

- `task <id> start` no longer asks which modified files belong to the task when the approved saved plan already names them.

## 2.0.0-rc.23

Unreleased development candidate. The latest stable release is 1.4.4.

- **Changed for readers of `next-step --as-json`:** `next-step` never answers `BLOCKED` any more. `READY` means the agent goes on: it runs the stated command or does the work the answer names, and a commandless step prints one plain `YourWork` line. The new status `WAITING_FOR_OPERATOR` means that the operator decides first: the answer holds the question, and an `AskOperator` line says what follows. `BLOCKED` stays a status of a `TASK.md` row. In the local UI a task that needs a decision shows "Waiting for the operator". Gates, reviews and completion refuse exactly as before.
- When a check required by the approved plan is missing or failed, `next-step` prints the exact command to run it. After a failure it says what to do next, including one more run when the failing tests have nothing to do with the task. While such a check runs it asks to wait, and after a timeout it offers a longer limit for the operator to confirm. A check written as `a && b` is run part by part and counts as done when every part passed; for a command Garda cannot run it asks the operator.
- `next-step` for a `TODO` task whose Notes have a clause `Depends on: T-1, T-2;` names the unfinished tasks and gives the command for the first one instead of starting the task. `task <id> start` still starts it when the operator wants it first.
- While a task test run is still active, and after a change made when the reviews had passed, `next-step` answers `READY` and says what the agent does itself: wait for the run, or revert the change.
- `workflow set --task-test-command` no longer refuses a correct selection because of the wording of `--reason`. If a selected test's relation to a changed file is missing, one message names everything that is missing and prints a corrected command.
- A task test plan whose command names only a module, such as `-Only kotlin-gradle`, is refused with a plan mapping that works for that target, and the CLI reference describes the same rule.
- Swift, Dart, Flutter and Elixir builds are recognised in the compile and task test commands. An unconfirmed build is named once per compile result instead of on every `next-step`.
- `task <id> stats` and `status` answer without write permission for the runtime folder. A command that has to write there fails at once, names the folder and asks to repeat the same command with write permission, instead of waiting for a lock.
- A reviewer who may not assess a mandatory category returns the rest of the review and marks this category `not_assessed` with a reason. The report is recorded as incomplete, never as a pass, and `next-step` leads to a fresh reviewer.
- A review command run while the preflight file is lost says that the file is missing and names `next-step`, instead of reporting a path outside the repository.
- When files change after a recorded review and the preflight file is lost as well, a small fix repeats its review in `DELTA` instead of `FULL`, and after the review gate `next-step` still asks for the user's approval.
- When files change after the review gate passed, `classify-change` run by hand no longer skips the user's approval of a new review cycle: it refuses and names `next-step`.
- A test result that a reviewer could not identify is found again in a new run: the JUnit report of Node's own test runner is read, and a lost record of the first run no longer repeats the same step forever.
- When a stored file of a finished review is lost or damaged after the review gate, `next-step` repeats the review that needs it and the task can be completed; the loss of a replaced review's file is only named in the final report.
- `next-step` repairs a task history whose last line was cut off by a power loss, and restores a deleted one from its signed copy, so finished reviews stay valid; without such a copy it names the command that starts the task again with the source changes kept.
- A task status that could not be written to a locked or read-only `TASK.md` at task entry is written later by `next-step` instead of stopping the task test selection.
- After three `restart-coherent-cycle` failures before its first step, `next-step` stops and names the cause to fix instead of offering the same command again.
- When the launch control file or the lane reservation of a review in progress is lost or damaged, `next-step` repeats only that review with a fresh reviewer instead of stopping for an operator reset. Finished reviews stay valid, and the damaged file is kept beside the original path.
- When files change while a reviewer is running, the abandoned launch can be recorded as failed and a fresh reviewer continues with the new code instead of `next-step` repeating a refused command.
- When only the task test result is lost while a reviewer is running and the code did not change, the result is rebuilt and the running review is kept.
- A launch prepared for an earlier version of the code no longer counts as a failed launch of the new version, and a launch recorded as failed can no longer be completed.
- A prepared launch file that contradicts the task history leads to a restart of only that review instead of a repeated refusal.
- A finished review that relies on a selected test case is recorded and kept when only documents change, and repeats in DELTA after a small fix instead of in FULL.

## 2.0.0-rc.22

Unreleased development candidate. The latest stable release is 1.4.4.

- `next-step`, `record-review-result --check-only` and the `--dry-run` previews of init, update, rollback, uninstall, cleanup and gc no longer create a lock in the project.
- A task test run over a Gradle and a Maven module with the same test class no longer warns about report paths of the other build tool when the test's own report was found. A missing report is still named when it was found nowhere or when the module declares both build tools.
- The reviewer self-check accepts the assigned report path when its Windows drive letter is written in another case. A different file is still refused.
- After a review-cycle restart, `previous_preflight_sha256` names the replaced preflight instead of the new one.
- Very long output no longer turns a successful compile, task test, focused or parent validation command into a failure. The exit code decides the result, a truncated focused run is still refused as review evidence, and a truncated task test run does not settle an earlier recorded failure.
- A Maven failure of a Scala, Kotlin or Groovy test class is tied to its test file, as for Java. A failure outside the task is now recognised as such instead of staying unattributed.
- A concrete review observation is no longer rejected because another sentence in it says "no issues". A remark without anything concrete is still rejected.
- For a started reviewer launch, `next-step` also prints the `record-reviewer-launch-failed` command: a report its reviewer retracted and cannot replace is never completed, and a fresh reviewer repeats only that review.
- `record-review-result` and `--check-only` refuse a report whose content differs from the one the completed launch bound, and name the next step. Line endings and other transport changes are still accepted. A different report saved over the bound file is no longer overwritten.
- A failed reviewer launch keeps the SHA-256 of the unused draft in the task history, and its verdict when the draft is a valid report.
- After two failed launches of one review of the same code without a recorded result, `next-step` stops and asks the operator. A silent reviewer found by a new session counts as a failed launch.
- `restart-coherent-cycle` and `restart-review-cycle` no longer refuse their own printed command when the handshake report was lost: the recorded passed handshake keeps the answer about isolated reviewers.
- A file whose path reads like a credential, such as `docs/authorization.md` or `src/auth/token.ts`, keeps its digest in every per-file list Garda records. Before, the digest was hidden as a secret, the unchanged file looked changed, and `next-step` and `advance` kept refreshing the preflight. Real secret values stay hidden.
- `next-step` reports `READY` instead of `BLOCKED` when the step is ordinary work of the agent without a ready command: filling the quality checklist, editing, writing the failing test, creating planned files, waiting for a running check or collecting its results.
- With full parent audit and review enabled, a parent split during execution waits for its one aggregate audit again instead of becoming `DONE` with its last child.
- When a process stops while completion is recording `DONE`, `next-step` repeats `completion-gate` instead of asking for a task reset. A row marked `DONE` by hand is still refused.
- When a process stops after writing the review files but before their `REVIEW_RECORDED` event, `next-step` repeats `record-review-result` with the saved report instead of preparing the next review forever.
- A lost preflight can be restored again after a finished review when the task test selection names no additional review; the code review no longer runs twice.
- After the process that ran a declared project check was killed, `next-step` offers the recipe command again instead of waiting forever, and the command no longer fails on the lock the killed process left. A run that had finished with intact evidence is evaluated without another attempt. While the check itself is still running, no second one starts.
- When a declared recipe has used all approved attempts, `next-step` stops for the operator and names the recipe and its `max_attempts` limit instead of offering a run that is refused.
- Repeating `gate human-commit` after an interruption records the missing acceptance of a commit that holds exactly the audited files and content, also when that commit was created or amended by other means.
- An approved JSON task plan can require specific checks before completion. Garda reuses current successful results and reports missing checks without enabling project-wide tests.
- A test report from an earlier run no longer blocks a selected Node.js, pytest, CTest, Jest or Vitest command that writes to the same file.
- The background update check no longer runs inside the project folder. On Windows only its short npm request, or its start when `NODE_OPTIONS` preloads a module by relative path or package name, can still delay deleting a project or worktree. Its background processes stop when the cache directory is gone and do not create it again.
- On Windows a finished update check is no longer lost when another process reads the cache file at that moment.
- `task <id> advance` runs every classification refresh `next-step` prints, for example after the TASK_ENTRY rules were loaded again. At a recovery or restart step it names who must act instead of stopping as `unclassified`.
- When a task's `Lane:` needs a plan with required validation commands, `next-step` prints the exact `task plan save` command before task entry.
- After a `doc-impact-gate` record without a project-memory answer, `next-step` and `task <id> finish` ask for that answer instead of repeating a current `project-memory-impact`.
- A task entered by a version that did not record its profile policy is sent to the operator reset at once, not to a `classify-change` that refuses it.
- A change limited to Markdown, MDX, reStructuredText, AsciiDoc or Textile documents no longer requires a Refactor review because of a default path pattern such as `contracts/`. A project's own patterns still apply.
- The [task navigator reference](docs/cli-reference.md#garda-next-step) describes how to restore a grouped follow-up's original review reports when entry is blocked.

- A passing test command such as `-Dtest=CartTest#a,OrderTest#b` no longer counts for cases of a suite that its filter did not name. `next-step` asks for the missing cases before a reviewer starts.

- The default review execution mode is now `code_first_optional`: the code review runs alone first, after its PASS every other required specialist review (db, security, refactor, API, performance, infra, dependency and custom review lanes) runs in parallel, and the test review runs last. Without a required code review the specialist reviews start together. Projects that set a mode explicitly keep it, and an active task keeps its frozen policy.
- Review-cycle auto-split records a skipped baseline check when no task or project test command is available. Each child still runs its own required checks.
- After narrowing a timed-out test run, Garda creates the grouped follow-up from the recorded failure without running the command again. The timeout proposal shows the next available numeric child ID.
- An agent of a provider outside the registry (for example Dot, Muse or a local model run through OpenCode) can enter task mode with its own name in `--provider`; the name is recorded as written and gets the `unknown` reviewer capability policy, so mandatory reviews still run through a clean-context reviewer launched by the agent's own tool. Registered names and aliases resolve as before, an empty or unsafe name is refused, and `SourceOfTruth` stays limited to registered providers.
- A review follow-up task (`-F<n>`) runs only the code review and, when required anyway, the test review. Without a closure policy its critical, high and medium findings and residual risks are fixed now; low findings are fixed together with them, and a review with only low findings passes and is linked under `## Open LOW review findings` in TASK.md. A grouped follow-up task from several review lanes can get a closure policy in the dashboard (1.4.4 port).
- Only a confirmed review follow-up task (provenance, canonical `Child of` binding and parent materialization record) gets the code+test review set and the LOW rule; repair children, parent-audit corrections and manual `-F<n>` rows keep every review, and a stale Open LOW line is cleared (1.4.4 port).
- A follow-up task is confirmed only when the parent's materialization artifact under runtime/reviews lists it with the same group fingerprint; a hand-written TASK.md row keeps every review and strict findings (1.4.4 port).
- One matching parent reference per lane artifact confirms a grouped follow-up task, and the runtime/reviews containment check is case-insensitive on Windows (1.4.4 port).
- Each review's FULL or DELTA mode follows its own last review, whichever review started the restart; a kept review whose reuse is rejected repeats as a DELTA when allowed, and the FULL message names the real reason (1.4.4 port).
- A rejected reuse under a shared FULL fallback names its reason, and an unchanged review gets a true FULL message (1.4.4 port).
- `next-step` dead ends: the coherent-scope task reset is an operator decision, a hand-written grouped follow-up row is refused with a recorded reuse code, the scope-widening command lists every changed file outside the entry plan, and `bind-rule-pack-to-preflight` is offered whenever the rule pack can bind (1.4.4 port).
- The grouped materialization refusal no longer tells the operator to remove a row Garda published earlier, removing a malformed or case-mismatched row reopens materialization, and the printed planned-file list omits workflow-config paths the task does not own (1.4.4 port).
- The verified timeline index keeps `actor` and `task_id`, so a test-first contract readmission routes to the preflight refresh (1.4.4 port).
- An ordinary-text document stays a document whatever its redaction or line evidence: a changed masked line, a redaction line mismatch or an exceeded line budget no longer makes the change global (1.4.4 port).
- The document shebang check reads the current file when no line evidence exists, follow-up confirmation is tied to the publication registry and disposition sha, the task report uses the same confirmation, and malformed or case-variant grouped child rows get the coded refusal (1.4.4 port).
- A per-finding follow-up task stays confirmed when a later review of the same type rewrites the live disposition file; the immutable disposition snapshot keeps the bound bytes (1.4.4 port).
- `gate human-commit` commits a task that renamed files with `git mv`: the old path of a rename that the task's audited preflight recorded for an accepted file is committed as its deletion; any other staged path outside the accepted scope is still rejected (1.4.4 port).
- A finished reviewer's report recorded through stdin or from another file whose bytes changed in transport (for example a trailing CRLF added by the shell) is recorded from the reviewer's own verified bytes instead of requiring a new full reviewer; the bound output is restored only when the submitted bytes do not match, `ReviewOutputMode` still shows how the report was submitted, and bytes that cannot be verified are still rejected (1.4.4 port).
- If writing the `## Open LOW review findings` line to TASK.md fails after the review result is saved, the next recorded result of another lane of the same follow-up task restores the line from the saved receipt, re-checked inside the TASK.md transaction so a newer result is never overwritten (1.4.4 port).
- `gate human-commit` accepts a rename source only from a staged `R` rename record of the audited preflight, so an unrelated staged deletion paired with a task file by a working-tree record stays rejected (1.4.4 port).
- The plain-text final report prints Garda's own follow-up arrow as `->` instead of `-&gt;`; text that comes from reviewers stays escaped (1.4.4 port).
- After a repair task for a broad test failure that names no existing test file finishes and the parent's work is restored, `next-step` asks to rerun the original test command instead of looping on a new repair handoff, and names the out-of-scope policy only for attributed failures (1.4.4 port).
- The reviewer contract and the infra, performance and test reviewer skills ask for every changed hunk and both-way checks of new validation rules, and no longer read as permission to leave defects for a later round (1.4.4 port).
- `next-step` no longer repeats work it already did in the same call: the origin of a preserved delta review and the timeline invocation file reads are each done once, and the task audit checks a completed task's grouped follow-up lanes with the same completed-task validation evidence as `next-step` (1.4.4 port).
- A reviewer launched with a blocking task tool, whose report was written before `record-reviewer-delegation-started` could run, is recorded on the first attempt: report age, review work and the composite `complete-reviewer-launch` report check are measured from `prepare-reviewer-launch` of the same attempt. A report older than that preparation is still refused, and `next-step` relaunches only that review (1.4.4 port).
- The final report measures each review from `prepare-reviewer-launch` to the recorded result, so a blocking reviewer launch no longer shows a few seconds of review time (1.4.4 port).
- The reviewer self-check (`record-review-result --check-only`) and `record-review-result`, also when the composite `task advance` records the result, refuse a report for its own content exactly as `required-reviews-check`, completion and task audit do, with the same check and message: a selected case the terminal review leaves UNRESOLVED (or an expected-red case without its assertion failure) in a report that would otherwise pass, and a trivial report of a required review. A report that already fails by its own blocking findings is still recorded as FAIL for remediation. A review recorded earlier with such a case makes `next-step` repeat only that review instead of rebuilding another review's context (1.4.4 port).
- For a task marked `Test-first: expected-red`, `next-step` (and the composite `task start`/`task advance`, which print its route) before any change says to write only the failing test first, rerun `next-step` for the `--expect-failure` command (with planned files: classify only that test with the offered `classify-change` command), record RED and only then implement the fix, instead of asking to implement the planned files (1.4.4 port).
- For a task marked `Test-first: expected-red`, `next-step` now asks for the GREEN of a retained RED with the ready-to-run command: the RED's exact `--command`, `--command-source` and every `--selected-case` it recorded, instead of a `<task-test-command>` placeholder that agents filled with other commands that never counted. A missing or rejected selected-case run before or after the quality checklist likewise names the latest recorded command whose `--selected-case` claims cover those cases. When that evidence cannot be read, the placeholder stays. What the gates accept is unchanged (1.4.4 port).
- Test-first (`Test-first: expected-red`) is now simply RED, fix, GREEN: run the task test command with `--expect-failure` and see a test fail, fix, then run the same command (same `--command` and `--command-source`, printed by `next-step`) and see it pass. A build, compile, dependency or timeout failure is no RED and the refusal says how to make the tests run (for example `-am` for a Maven submodule). RED no longer needs a test-only scope, stays valid across preflight refreshes, review-cycle restarts and a stash/pop of unchanged test bytes, and tests or data files added later need no RED of their own; only a change of the RED test bytes asks for a fresh RED (1.4.4 port).
- Test-first follow-ups: GREEN now counts only when the passing run actually ran the RED tests with their RED bytes (a run without `--preflight-path` no longer counts); a RED test renamed or moved after review no longer keeps the RED stale once a fresh RED is recorded at the new path; a test that fails with `SyntaxError` or `ImportError` after the tests started is accepted as RED, while cargo, dotnet and Kotlin/Gradle build failures are refused, and the refusal suggests a minimal stub when the class under test does not exist yet; a `git stash`/`stash pop` of unchanged test files no longer makes passed reviews repeat (1.4.4 port).
- The launching agent now runs the same read-only report check itself before completing a reviewer launch and sends any errors back to the same reviewer (at most 2 rounds), so a reviewer that cannot run commands, such as Antigravity in print mode, no longer needs a full new review for a format error (1.4.4 port).
- A task-test or full-suite failure is reported as out of scope only when it points to a file or directory that exists in the repository. A Go module path in a `FAIL <package>` line now stays the task's own failure instead of looping on selection narrowing.
- Task-test validation and selection refuse out-of-order repeats when the current review cycle is intact.
- Documentation edits preserve passed reviews when re-executed task validation produces the same results.
- Restoring a lost task-test result and recognizing an equivalent task-test rerun now also work when the task test command runs Maven and then another runner (for example Vitest). Only Java targets need Maven reports; a Java target without a report still blocks.
- Test file names alone no longer change security review requirements or reopen domain reviewers after a test-only fix.
- Jest snapshots in test scope follow the shared test support review rules.
- Setup and reinit show `AGENTS.md` as the default source of truth, skip the token-economy question, and ask about Claude Code permissions only when Claude is active. Garda ignores only the local Claude settings file and accepts saved init answers.
- `next-step` at DONE reads the empty planned scope from the verified completion timeline instead of reopening the task-mode artifact, which removes extra Windows ACL probes.
- Losing the task-test result after reviews restores authenticated evidence when available or reruns the task tests. Equivalent results on unchanged sources preserve passed reviews.
- Runtime compaction, batch purge and GC retain review and gate receipts, final closeout and user reports, and the task ledger. Explicit single-task purge deletes the selected task's runtime evidence.
- Baseline reviewer skills point to the generated handoff for shared review instructions and retain their review lenses and standalone advice.
- Baseline checklists cite applicable rule IDs in findings and omit PASS/FAIL output examples.
- Security review covers OWASP Top 10:2025 risks including injection, SSRF, unsafe deserialization, cryptographic failures, misconfiguration, and mishandled exceptions.
- Next.js guidance covers current App Router caching, Node.js Proxy, async request APIs, runtime configuration, and React Server Components security updates.
- Prisma review covers v7 configuration, generated client imports, driver adapters, connection pooling, and config-based skill discovery.
- SvelteKit guidance recognizes Date and other devalue types in server load data and transport hooks for custom types.
- ASP.NET Core guidance places routing before CORS, authentication, and authorization and clarifies where endpoint rate limiting runs.
- Angular guidance uses the stable zoneless provider and accounts for the Angular 21 default.
- Laravel guidance uses the streamlined Laravel 11 middleware and policy setup and accounts for upgraded applications that retain their HTTP kernel.
- Vue guidance targets Vue 3, Pinia, return-value navigation guards, and Vite environment variable conventions.
- The local UI keeps up to 4096 Windows ACL checks in its cache, so refreshing large task lists no longer re-reads permissions for every timeline.

- Task entry can suggest the `fast` profile for a small, low-risk documentation edit.
- Direct and composite task start show the same `fast` suggestion and keep profile selection explicit.
- The navigator offers a ready `--decision atomic` command for a tiny, low-risk classified change.
- A default `billing` hint in source paths needs corroborating content when the diff is readable. Strong security triggers still require review.
- Security scoped diffs include files identified by changed security content, including files outside security-sensitive paths.
- An operator-closed sibling no longer protects stale review scratch from the existing cleanup rules.
- An update refusal lists blocking tasks with their titles and statuses and gives UI and CLI instructions for finishing or resetting them.
- Coherent restart retains a recorded plan-drift override and current test bindings when the interrupted compile evidence still matches.
- Early navigator refusals skip project-memory document reads. Task audit and closeout still validate the required evidence.
- SQL statements added in source files trigger DB review and appear in the DB scoped diff.
- Security words and SQL statements added in test files no longer require a security or DB review; the same lines in production files still do.
- The DONE output asks agents to paste the Garda final report verbatim before their summary and commit guidance.
- FULL code review is required when a newly delegated performance obligation was absent from the original authenticated reviewer context.

- A profile without its own follow-up task setting now creates review follow-up tasks with the `balanced` profile instead of one level lighter, so a follow-up that needs a security review is not lowered to `fast`.
- New projects send MEDIUM review findings to follow-up tasks in the `balanced` profile. Existing projects keep their saved policy; use `profile policy apply` to change it, or set `--medium fix_now` to fix MEDIUM findings at once.
- Task-test selection no longer counts another task the operator closed in `TASK.md` as active while its timeline is still open, matching update discovery.
- Recorded out-of-scope test failure follow-ups are created as `⬜ DRAFT`. Direct and composite task entry require the operator to promote draft rows to `TODO`.
- A recorded out-of-scope failure follow-up row is inserted right under its parent task and the parent's existing follow-up rows, not at the end of the queue.
- A refused task-test selection reason now says exactly what it needs: for an unchanged test, one clause with the full test path, the full path of a changed task file and a verb such as `verifies`, with a ready example built from the task's own paths.
- GitHub Copilot reviewer launch guidance now forbids built-in specialized agents such as `code-review`; they ignore the Garda reviewer report contract and force a full reviewer relaunch.
- A split-required WIP restore preview no longer fails on Windows when a task has hundreds of suspended runtime files; Garda reads the Git index once instead of passing every path on the command line.
- A split no longer suspends the task's own linked task card when that card is untracked or Git-ignored, so the navigator can still read the card after the split.

- The navigator identifies operator decisions when review correction or parent decomposition evidence is damaged or an approved workflow-config update requires a task reset. While the task-test owner is alive, it keeps `full-suite-validation` blocked and offers the read-only task reopen preview.

- `next-step` reuses validated review artifact reads, defers advisory and help code, and keeps its final Git and ACL freshness checks. Plain-process regression tests bound code-file loads and child processes.

- The published CLI loads its CommonJS runtime from a single bundle. Loaded-code checks bind the bundle source bytes and recheck the current file before trusting evidence.

- The runtime bundle runs only when its exact bytes match the digest in the publication manifest, also through entry stubs. A stale bundle, a missing manifest entry or a missing bundled module is refused and never falls back to leftover per-file output. Garda keeps no code cache of its own for the bundle, and `gate record-review-result --check-only` enables no compile cache in any spelling, including after global flags and as `--check-only=<value>`.

- Init and update apply pending path defaults and review capabilities after a terminal `TASK.md` row closes a readable active timeline. Open tasks and unknown task state still defer these changes.

- Updating 1.2.0 commands refreshes the managed rule contract and adds the required appendix guidance while preserving project command fences, the selected skill-pack example, and project notes. Legacy commands containing HTML comments retain the conservative refresh behavior.

- Install and update preserve an existing canonical `TASK.md` when the only proposed change is table formatting.

- During coherent recovery, `next-step` reoffers classification after a failed preflight supersedes the previous artifact. Strict decomposition rechecks resume with the newly classified scope and current review counts.

- The review-cycle guard's `mark_blocked` guidance gives the operator the confirmed task-reset command and the audited command to enable reset when needed.

- Update and rollback accept an operator-closed task with a terminal `TASK.md` row and a readable active timeline. Refusals for open tasks include the confirmed task-reset command.

- `workflow set` no longer treats the shipped order of optional quality rule scope and changed-file regex lists as a rule change. A config with the default rules keeps no-op settings no-op and asks operator confirmation only for real mutations.

- The navigator refreshes handshake and shell-smoke evidence when a rule-pack reload after the review gate opens a new diagnostics anchor. It uses the TASK_ENTRY artifact for classification, compile, required reviews, completion, and effect execution. If POST_PREFLIGHT was loaded elsewhere, the navigator directs agents to reload it into that artifact. Both focused-run instructions name the evaluated preflight. Rule-pack bind refusals resolve relative preflight paths against the selected repository.

- An API, performance or refactor review that a change's scope newly requires runs once on its own; it no longer counts as a task criteria change that repeats every passed review in FULL. A newly required security or trust-boundary obligation still repeats every review.

### Added

- `record-reviewer-delegation-started` and `task <id> advance --reviewer-phase started` take optional `--reviewer-provider` and `--reviewer-model` for a reviewer that runs on another provider or model than the orchestrator. The values are stored in the hash-bound reviewer launch artifact, copied from there into the review receipt (and kept by a reused receipt), and shown on the review line of the final report. They are descriptive only; no trust, reuse or freshness decision reads them, and without them every artifact stays unchanged.

- `gate materialize-decomposition-children` creates the child TASK.md rows and the parent provenance note (`Decomposition source: orchestrator`) of an authenticated split, so child rows no longer have to be added by hand. It takes the work packages of a current `split-required` decomposition decision, or, for a scope-budget or review-cycle SPLIT_REQUIRED latch, a root-cause work-package contract passed with `--work-package-contract-path`. Each child gets its objective as title, its profile, its obligations, its validation and an exact `Required reviews:` declaration. The command refuses a partial hand-made set of rows or links, writes nothing then, and is idempotent once the rows exist. A decision split needs both the artifact and its recorded event in the signed part of an intact task timeline; an unsigned legacy-prefix event does not count. The command always checks Git against the parent preflight the decision recorded and refuses while parent implementation WIP is not suspended, also when the parent was edited again after an earlier capture, because child links skip the suspension. It reads TASK.md inside the repository with a size bound, checks eligibility and writes under one queue lock hold, and on a failed evidence write restores only its own queue change. `next-step` offers it at the split route while no child row exists; when the split leaves no implementation WIP, the command is offered directly instead of behind `--execute-effects`. Parent edits made after a suspended capture get a guarded recapture effect that keeps the earlier capture, so the route does not dead-end. The parent still becomes DECOMPOSED through the existing `next-step` transition and its unchanged checks.

- `task <id> start` and `task <id> advance` run mechanical startup steps through the existing gates up to the next agent action. Each step comes from a fresh `next-step` resolution with a typed descriptor, never from printed command text. Start enters task mode only with the provider, scope and approval passed to it. Advance runs handshake, shell smoke, classification and quality-checklist scaffolding effects; after the implementation it continues to the reviewer boundary with the preflight refresh, POST_PREFLIGHT rebinding, recording of completed quality answers, compile, the first run of the selected task tests and the review context. Both stop at rule reading, choices, operator approval, failures and unclassified steps, report the failed gate with the completed prefix, and count agent invocations apart from internal resolutions. `next-step` stays inspection-only, and its JSON retains the existing fields; eligible steps add a display-only recommendation. A stop prints every navigator warning and the operator-decision lines of a review-cycle stop with the same labels as the default `next-step` answer (`next.warnings` and `next.operator_decision` in `--as-json`).

- `next-step` prints two one-line hints; they are advice only and Garda never checks them. At the TASK_ENTRY rule step, when no JSON task plan is attached and no Markdown working plan exists, it suggests writing a short plan in `runtime/plans/<task-id>.md` before coding. That is the working-plan path the navigator reads, also with a custom reviews root. At the first POST_PREFLIGHT rule step after a real diff is classified (files read from the workspace, also a new empty or binary file; explicit `--changed-file` values only with changed lines or renames, so not planned-only files) and before the first compile, it suggests compacting the context and re-reading the rules, or asking the operator, if the agent has not compacted since the implementation. Both appear in the default text, `--verbose` and `task <id> start|advance` stops (`next.hints`); `next-step --as-json` is unchanged.

- Applying an update requires complete task discovery and no active tasks. Finish active tasks on the installed Garda version before updating.

- Native focused and selected-case observations retain their original execution evidence through authenticated timestamp-only preflight refreshes. A separate execution identity binds task, worktree, run, epoch and complete semantic preflight content; incompatible intermediate classifications and newer failed or unfinished attempts remain blocking.

- Custom reviewer contexts bind complete captured skill inputs and authenticated HIGH-risk acceptance during creation and current validation, while preserving the immutable built-in runtime exemption.

- Custom review catalog previews bind complete skill inputs and HIGH findings. Applying HIGH content requires exact operator-confirmed risk acceptance; authenticated local audit evidence becomes reusable only after successful publication.

- `skills scan <path>` reports bounded local skill content findings without executing inputs. HIGH findings exit 1; `--strict` also fails on MEDIUM. Skill validation now displays MEDIUM findings alongside existing HIGH failures.

- Skill validation reports known content red flags in bounded instructions, metadata and declared references without executing them. HIGH findings fail validation; MEDIUM findings remain available with file, line and escaped excerpts.

### Changed

- The reviewer evidence manifest stays readable with ordinary file-read tools. A string value of 4096 or more characters (for example retained Maven report bytes in `content_base64`) is written to a content-addressed file beside the manifest (`<task>-<type>-evidence-manifest-values/<sha256>.txt`, base64 of UTF-8 text stored decoded) and replaced by a reference with the file path, its sha256 and the sha256 of the original value. The review context JSON keeps every original value; the manifest stays bound by its sha256 in the launch handoff.

- The guarded decomposition decision is no longer a formal step. `record-strict-decomposition-decision` reads the TASK.md notes of the task and the task cards they reference (`Card: <path>.md` or a linked card). When they plan sub-cards, an `atomic` or `single-cycle` decision must pass one `--plan-disposition "<task id>: <how this row honours it>"` per planned sub-card task, with exact ids and no repeats, unless the card names this row as one of its sub-cards. Only an explicit task-scope statement is a file cap (for example "Scope: at most two files" or "6-file cap"); a number of files in a description, such as what a fixture emits or changes, is not. A decision must pass `--estimated-changed-files` when the task has a plan, the current preflight already changes files, or, before any preflight, the Git workspace already has changes; a decision recorded with a baseline but without an estimate is asked again once the preflight changes files. An estimate over a soft cap needs `--plan-cap-revision` with the justification, which the decision records, prints and puts in its task event; over a cap the card calls hard it can only split, also when a revision lifts a smaller soft cap. The estimate may not be below the files the current preflight already changes. The decision reads that preflight and the review timeline from `--preflight-path` and `--events-root` when given and records which ones it read; `next-step` passes its own non-default paths in the offered command and asks again when the recorded inputs differ from the ones it navigates with. An unreadable preflight counts as missing for both the decision and `next-step`, so the offered command records instead of throwing and `next-step` regenerates the preflight. TASK.md, plain card references and linked task cards are read only as regular files inside the repository with a size bound; a FIFO or device is never opened. Otherwise the gate refuses and prints the `split-required` command with the planned child ids. The decision records the estimate, the detected plan and the changed-file and failed-review counts at decision time. Afterwards `next-step` routes back to `record-strict-decomposition-decision` when the current preflight changes more files than the estimate or the cap, or when failed non-test reviews reach a checkpoint at a third of the review-cycle guard limit counted from the recorded decision; a decision recorded before this change keeps only the checks its own fields allow. The decision is now asked for before implementation: notes that plan sub-cards or a file cap are risk signals before the first preflight, and three or more planned changed files are one at the first preflight while it has no diff yet; before, a task without risky wording got the decision only from the real diff after the code was written. A split recorded after implementation (late split) no longer dead-ends: `next-step` stops generating quality-checklist inputs for the split parent, so the WIP capture does not take and later reject them, and it plans the WIP suspension only when the parent still has implementation WIP. `--estimated-changed-files` is classified as a non-filesystem CLI input. No new operator step is added.

- `next-step` recommends `task <id> advance` for eligible mechanical steps using the runner's shared typed selector. Non-default runtime roots, review-cycle blocks and unchanged repeated-state or step-limit stops retain the single-step command. Compact text prints the composite once, verbose text keeps the single-step alternative, and JSON adds `recommended_action` without exposing execution descriptors. Stops retain all existing boundaries and direct the agent back to the navigator for full instructions and artifacts.

- The reviewer handoff package carries each rule once. The findings contract stays in the prompt template and the JSON template in the output template; the review context names both by path and sha256. The evidence manifest replaces verbatim copies of review-context values with a JSON pointer into the hash-bound review context JSON plus the value's sha256, and names the selected skill once. The launch prompt no longer repeats rules that the hash-bound templates carry; exhaustive-review and self-check rules are repeated there only when no role prompt is bound. A review with an empty authenticated scope receives only the empty-scope rules. All bindings and their checks are unchanged; a reviewer launch prepared before the update no longer matches and must be prepared again, and a review recorded before the update is not reused.

- Reviewer skill metadata and declared reference reads share one bounded, identity-checked input owner while retaining existing hashes, limits, containment checks and binding fields.

- `next-step` text prints each command once. A single command stays under `Next action`, and its `Commands` entry points there. `TaskTestPerformance` no longer repeats the task test command, and optional-skill commands that are already the route command are not listed again. The `Compact:` pointer is one line and appears only on implementation steps, steps without a printed command and the TASK_ENTRY rule step before code. `--as-json` is unchanged and still carries the full `compact_hint`.

### Fixed

- Reviewer launches print the bound findings JSON template from the report contract. The reviewer can self-check the draft by path or stdin and must fix every diagnostic before returning it. The controller still records through the bound output path. The printed check, including the one in a correction handoff, uses the review context bound to the launch and never creates files, including a canonical copy of a legacy context.

- Task test results whose command never started (a refusal before execution, or a runner that could not be resolved or launched) record `command_executed: false`, retain earlier executed-failure evidence by digest and create no follow-up or carried test obligation. A timeout retry that cannot start keeps the earlier attempt's executed outcome. A rejection after the run keeps its exit code, attribution and task test plan and stays blocking.

- Before it creates a follow-up row for a recorded out-of-scope failure, the materialize step reruns the recorded command once. A pass creates no row, and completion and the final report say the command failed, then passed on recheck. Any other result creates the row from the original evidence and adds the recheck result. Rerunning the step simply runs the command again.

- Init and update restore the shipped schema-2 review remediation policy for built-in profiles that omit it. Doctor and status explain the FULL-only fallback for profiles that still omit the policy.

- Translating or renaming a parent in TASK.md after a split no longer blocks child materialization or automatic parent completion when the last child finishes.

- The quality checklist is recorded once when its trust-boundary matrix selects cases that have no current focused run. Before, `next-step` offered the checklist first, the gate froze PENDING validation phases, the focused run made that record stale and the checklist had to be recorded again. Now, when the completed answers select cases that no focused run of the current preflight covers, `next-step` routes to `run-intermediate-command` for those cases first and then offers the checklist. The printed run template binds each case through `--selected-case`. The compact `Instruction` line keeps every one of those claims even when a long Reason is cut. Answers with ACTION_REQUIRED, which record why a case cannot run yet, are still recorded first. That route waits for the planned diff and an expected-RED run, like a declared validation run. The gates check the run and the checklist as before.

- `classify-change` also refreshes the POST_PREFLIGHT rule-pack binding when the current task-mode cycle already read the required downstream rule files and their hashes, rule set and review decisions are unchanged. Before, this took a separate `bind-rule-pack-to-preflight` call. It runs that gate with its own checks and records its usual `RULE_PACK_LOADED` event and rule-pack artifact. A binding that is already current, for example after byte-identical preflight evidence is restored, is not rebound. The rebinding uses the same `--rule-pack-path` as the classification. It stamps only the rule-file hashes it checked, from one read of each file. If it fails or throws, the step fails and names a recovery command on the same preflight, task-mode and rule-pack paths. `load-rule-pack` now appends its event before it publishes the artifact, so a failed append leaves the previous artifact untouched. `load-rule-pack` holds one lock across the event append and the publication, hashes the stage exactly as the redacted artifact publishes it, and refuses to publish when another load changed the artifact while it was being built. Every rule-pack reader (task entry, compile, review, completion) and the rebind decision now accept a stored stage only when it matches the `stage_sha256` its latest `RULE_PACK_LOADED` event recorded. A stage recorded without that digest, for example by a task started on 1.4.x, needs one `load-rule-pack` reload. A refused binding prints a `load-rule-pack` remediation with the files to read on the same preflight and rule pack, and `next-step --preflight-path` builds its rule-pack load and bind commands for that preflight. An `enter-task-mode` command beside unfinished tasks names the attached plan's files instead of a placeholder. Any other rule-pack state still goes through the navigator's `load-rule-pack` or bind route. JSON output (`--as-json`) keeps the bare preflight on stdout and reports the binding on stderr.

- When an authenticated grouped review follow-up already names protected orchestrator files, the first `enter-task-mode` command `next-step` offers now declares `--orchestrator-work`, those files as planned files and the operator-confirmation placeholders. The operator is asked once at start instead of after the code exists. This also holds when another unfinished task leads to the overlap confirmation prompt. Under the Garda self-guard the route goes to operator maintenance, as it does for an attached plan with protected files. The confirmation requirement is unchanged.

- A rebuilt passing task-test run can reuse its review only when every declared report was freshly captured by that run and the complete set of report paths and SHA-256 digests matches the reviewed run. Missing, extra, stale or changed reports require a fresh review. Changes to timestamps inside a report also change its digest.

- The validation-inspection retry bound now also covers recipe and source identity: its content witness includes the frozen identity of every recipe the inspection read (recipe, executable, inputs and scope sources), so a race that repeats after only a recipe source changed is retried instead of being reported to the operator as unchanged. A prepared coherent RED recovery now checks Garda's validation authority before RED and reports a typed authority rejection as itself, never as missing RED. An audited readmission before implementation started (allowed only when every classified and live changed path is a recognized test, including rename sources and destinations and deleted paths) is an agent step: a same-path `classify-change` refresh binds the admission and keeps the checkpoint, which binds its preflight path and authorized scope, and the recovery then records RED and resumes. After implementation started, RED recorded under the earlier admission cannot carry across, so it is a marked operator decision with the task reopen preview. A lost approval asks the operator to re-approve the contract and rerun the Navigator; the recovery is never restarted onto the same checkpoint. A prepared review recovery (only a pre-release 2.0 build published one) whose validation fails on that typed error is a marked operator decision with the reopen preview, because its checkpoint binds the exact preflight. The expected-RED review reader keeps the typed authority error instead of wrapping it. The Navigator checks this boundary before offering a stale-workspace refresh. Before compile and during docs-delta inspection, a broken workflow-config audit routes directly to the operator. Re-approval can create a missing audit. For malformed history, the Navigator and workflow set name the file, physical line and defect, and workflow set refuses to append until the operator restores the authentic record. The one-line `project-validation-evidence` instruction no longer derives or offers a contract re-approval from rejection text: only the typed operator decision names it. `workflow set` now runs update's merge of the optional quality-checks block on the config file as parsed whenever it writes an existing config, so set and update write the same block in every baseline state and layout. This covers a stale, unversioned or current baseline; in the source checkout, moved Garda rules are kept as their custom rules with their enabled state. Every optional quality-checks key whose written value differs from the file is audited, including when the operator also requested that key. Keys Garda wrote by itself are listed in the new `automatic_fields` (`AutomaticFields:`, and in the audit record), while `requested_fields` lists only what the flags set. `--garda-self-guard on` stays confirmation-free only when no migration rides along in the write.

- Remediation snapshots retain only line evidence the previous release's capture kept, charge the original line budget and enforce the validation byte cap. Unsupported controls, line separators and misaligned redaction withhold evidence. Changed documents with a redaction mismatch require FULL review. New DELTA decisions require line evidence version 2. A fix measured against an older base repeats in FULL, and authenticated in-flight DELTA reviews can finish.

- `task <id> start` and `task <id> advance` now run `build-scoped-diff` themselves instead of stopping with "no typed execution descriptor". Every scoped-diff route (lane preparation, review reuse, strict-sequential upstream reuse, post-review recovery and rebind) carries the step pinned to the preflight digest it was selected for; the gate refuses another preflight generation before any work, and every run, including a manual `gate build-scoped-diff`, refuses to publish when the preflight changed while its diff was being built. New optional flag: `gate build-scoped-diff --expected-preflight-sha256`.

- Remediation line evidence no longer loses per-line evidence for files with a lone CR or U+2028/U+2029, or with an `Authorization: Bearer|Basic` value split across a line break. The persisted delta-base `line_analysis` can now be `redaction_line_mismatch` when redaction changes the line count; `line_count_limit_exceeded` is reserved for files above the per-file line limit. Entries with either failure carry no line evidence, so remediation still falls back to FULL review.

- An agent mistake in a post-review gate on the unchanged reviewed tree no longer forces a preflight refresh, an operator-confirmed `restart-coherent-cycle` or new reviews. When `doc-impact-gate` records a project-memory flag that the recorded `project-memory-impact` status contradicts, `next-step` routes back to `doc-impact-gate` with the corrected flag instead of `completion-gate`; the offered flag now follows the recorded status. After a completion failure the preflight stays current while the workspace still matches its scope fingerprints and the failed step is known (detected by `next-step` or already rerun by the agent); otherwise the previous refresh route stays. A reclassification that re-records the reviewed classification (same scope, content, criteria and required reviews) opens no new execution cycle: `next-step` reruns compile and the other preflight-bound evidence steps on it, re-binds each passed review through review reuse without a fresh reviewer, and completion keeps the reviewed cycle. Such reruns are bounded: when a completion failure repeats one an earlier identical reclassification already answered (compared with per-round sequences, hashes and timestamps masked), after at most two identical reclassifications of one reviewed classification, or when the full task history cannot be read, `next-step` stops with the cause named and offers a new review cycle only after the user approves it. The wrong records stay in the task timeline. A real code, scope, criteria or review-requirement change still takes the existing restart route.

- The task-test selection that `next-step` offers (`workflow set --task-test-command ... --task-id ...`) is no longer refused when the installed workflow config holds an older optional quality-checks baseline than the shipped one. The selector counted the baseline version that Garda stamps by itself as a second requested setting. The selection writes only its own audit, so the live config and its baseline stay unchanged until an ordinary `workflow set` or update migrates them as before. A second setting the operator actually requests is still refused.

- `task <id> start`, `advance` and `finish` no longer count the read-only `task-reset --reopen --dry-run` preview as a second command to choose from. An operator step that also shows the preview (for example the protected-plan maintenance route with `doctor`) stops as an `operator` boundary again instead of an agent choice, and nothing is run. When only the preview is left, the stop is also `operator`. An agent command shown together with the preview stops or runs exactly as it did without it. The preview stays in the printed commands.

- `next-step` no longer stays on a failed classification whose cause is gone. When the latest `PREFLIGHT_FAILED` reports a protected control-plane or workflow-config change and the workflow-config files match the task-mode baseline again, the protected manifest matches and no protected path is in scope, it offers the failed classification again instead of the maintenance route with `doctor` only. The retried gate runs all of its checks. A BLOCKED answer without an agent command (none, only `doctor`, `status`, `why-blocked`, `next-step`, or only operator-only `--confirm` commands) now always gets the read-only `task-reset --reopen --dry-run` preview for the operator, unless the step is the agent's own stated work (editing files, filling the named answers file, running the printed focused check, waiting, or the named capability decision) or an operator decision on the explicit allow-list. The preview never counts as progress for the stand and tests: the walk and the meta-test fail for any route outside those two lists that needed it. The failed classification is re-offered once per content change of the protected files (workflow-config files, the manifest-covered control-plane files and the trusted manifest): each protected `PREFLIGHT_FAILED` records a content witness, so a rollback is seen even when the restore keeps the old file times, a retry that failed while the files were still changed does not block the re-offer after the rollback, and a retry failing on unchanged content is not offered again. A missing or unreadable witness counts as unchanged, and nothing is re-offered when the Git workspace cannot be read. The operator decision of a not-ready final report now keeps its marker in the rendered answer, so it is no longer reported as a dead end.

- A rejected declared validation (`project-validation-evidence`) now says who resolves it. A rejected or cancelled run of an admitted recipe offers the exact `gate run-intermediate-command --recipe-id <id>` fresh run again; a rejected native check routes to the focused run the agent declares; an invalid trust-boundary matrix names its violations and routes to the checklist answers. A task/validation contract conflict, a review-lane conflict, a changed contract approval or evidence Garda cannot inspect is marked as an operator decision. The blocked grouped follow-up audit is marked as an operator decision too. When the read-only reopen preview is the only command, the text output keeps the route's full reason and its one-line instruction instead of presenting the preview as the next action.

- A rejected declared validation is routed from Garda's typed errors and evidence facts only, never from its text, so a case id or path that spells a Garda diagnostic cannot turn an agent fix into an operator stop or a wrong run. A timeline, scope or recipe identity change during the validation inspection now offers a retry of `next-step` with a fresh inspection; the retry is bounded: it carries `--inspection-retry <attempt>:<content witness>`, and the same race on unchanged preflight and timeline content, or a fourth race in a row, becomes a marked operator decision. A preflight the recipes did not freeze offers the preflight refresh; a stable preflight equal to what the recipes froze is not a race and is reported to the operator instead of retried. A contract change after an already recorded audited admission offers the preflight refresh instead of an operator stop; any other approval change, and an unknown inspection error, stay operator decisions. Bound declared phases without a selectable execution say so instead of "could not inspect", and an operator decision on this step is no longer re-read from its text.

- Task-mode entry lists only blocking protected drift. A compatible workflow config admitted at entry is no longer named as drift to approve, and once the operator restores the other drifted files `next-step` offers the plain entry again instead of repeating the orchestrator-work approval. The raw drift list (`manifest_changed_files`) and snapshot hash stay recorded for audit, the repair reason names the admitted config the repair also trusts, and a restored route says when only compatible config remains drifted; compatibility admission also requires that the manifest snapshot holds no entry for the file.

- The optional quality-checks baseline version advances to `2026-11-22.t409` because ordinary `scripts/` files no longer activate the ops rules. A config that still holds the exact block of an earlier release (v1.2.0, v1.3.0 through v1.4.3, the 1.4.4 candidate or the previous 2.0 default, with or without the cadence key) is recognised as that default, stays compatible at task entry and is refreshed by update, including its ops regexes; a custom config keeps its handling.

- The navigator and the completion gate judge the persisted reviewer report digest with one predicate, so a hand-edited digest spelling no longer repeats a recovery the gate refuses. Only the `review_output_sha256` key binds the report; a persisted completion without it is routed to the lane restart instead of a recovery that would drop the binding. Agent-supplied completion recovery through `task <id> advance` now sends the stated command's `--record-invocation`, and the identity recheck before the event append has direct coverage.

- The shard failure summary lists failed TAP leaves only; suite aggregates reporting `subtestsFailed` are no longer listed as separate failures. The aggregate check stops at the block end or the next test line and reads `failureType` only at key indentation, so a truncated block or quoted error text cannot hide a leaf.

- An operator-edited 1.4.3 `40-commands.md` no longer stays frozen as `preserved: unmarked Skill Packs section` after the selector insertion. The next refresh migrates the remaining unmarked Garda headings to managed markers once. Unchanged Garda text takes the current template. Operator additions keep their text but move to just after their section, and whitespace-only gaps between shipped lines are not kept. A customized Skill Packs section is wrapped in markers unchanged, and later refreshes never replace it. A Garda section the current template no longer has is dropped when unchanged; with operator additions it stays whole, heading included. A heading whose ownership is uncertain still keeps the whole file unchanged with the existing warning.

- A task history whose signed chain starts after an unsigned legacy prefix (`PASS_WITH_LEGACY_PREFIX`) continues through task-test selection, task-mode startup reuse, recorded out-of-scope failures, launch supersession, closeout linkage recovery and the other readers that only use signed events. Evidence found only in the unsigned prefix still authenticates nothing: orchestrator defect records in an edited prefix no longer bind closeout follow-ups or audit blockers, and a reviewer launch recorded only in the prefix makes `next-step` hand the task to the operator (restore the authentic timeline, or preview `task-reset`) instead of offering a launch preparation that its handler refuses.

- A restart over a preflight whose bytes differ from the last classified `output_sha256` is refused with the `next-step` restore route when retained evidence can restore the classified bytes, also when the replaced copy carries no task intent. Without retained evidence the earlier intent check still applies, so a replaced copy without an intent passes it there; this keeps the restart from becoming a dead end. A compile-reconstructed lost preflight keeps the classified intent instead of the task title; a zero-diff policy refresh no longer takes the intent of a replaced copy; and a DONE task checks post-DONE drift against its authenticated classification, so a replaced copy with a wider scope no longer hides drift.

- Full-suite test selection refuses the invocation when a changed test is created or deleted while it runs, instead of reusing a stale existence answer.

- Review reuse no longer trusts a review context that an earlier `build-review-context` only saved after refusing reuse. A rebuilt context matches a passed review only through the reuse hash recorded in its receipt or through previous context bytes bound to that receipt. A changed task criterion always requires a new review, and on the hash-matching path so does a changed review depth or other review-context reuse input, however many times the context is built. Reuse after a test-only change or a scope preserved by a remediation decision, which tolerates a changed scope without a hash match, now also requires the review depth to be the reviewed depth or the depth the current classification prescribes (resolved as `next-step` resolves it); the reviewer source of truth cannot change within a task mode (the context build refuses the contradictory runtime identity), and task criteria and the rule, coverage and execution contracts are checked on every path. A refined agent description and an approved review-policy change still keep passed reviews.

- Keep TAP failures in scope when diagnostics reference a changed file, while attributing each failed leaf by its own location.

- Guide protected task entry after a failed tree read or a refusal requiring operator-approved orchestrator work. Roll back coherent-scope receipts when a canonical append fails without changing the timeline, and route unverifiable pending restarts to an audited one-action task reset.

- Recover interrupted reviewer launch publication with the artifact digest pinned by `next-step`. Both launch gates refuse changed bytes and direct the agent back to `next-step`. `task <id> advance` can recover from verified inputs, and the navigator supplies the `--recover-publication-sha256` gate command when direct recovery is needed.

- Coherent scope widening keeps a worktree-bound approval receipt, publishes against the approved timeline head, and resumes only its own classification. Fresh entry verifies protected files from native bytes, and the navigator checks the manifest without scanning the tree. Interrupted Windows test runs with unverified ancestry require operator confirmation, while warning-only TAP results require attribution of each failed leaf. Recorded child rechecks retain compatible target and support mappings.

- Grouped review follow-ups are published once after completion passes. The final report lists the same child for all lanes, including reused reviews. Interrupted publications can resume without duplicating the child.

- Task-mode entry checks protected files named by the attached task plan together with `--planned-changed-file`, so a protected plan stops at entry instead of before classify. Plan entries are normalized like the flags. A plan directory that contains a protected root, or a glob whose literal prefix can start a protected path, also counts as protected. For a fresh entry with such a plan, `next-step` prints the entry command with `--orchestrator-work` and the operator-confirmation placeholders as an operator step, so `task <id> start` stops before it. With the Garda self-guard on, `next-step` routes to `operator-maintenance` instead.

- Coherent recovery with expected RED now pauses before implementation and compile, then finalizes the same prepared transition after genuine current RED and GREEN. Compile retains the effective output-filter source of the pending request; repeating the command preserves the run and completes only once.

- Rejected validation from an older lineage offers its authenticated owning focused or recipe command for a fresh run. Test helpers and fixtures can share RED coverage with their using changed tests while retaining byte freshness; read and integrity errors keep their actual cause.

- A quality-checklist case reference or `--selected-case` claim is accepted only when the cited file contains the case identifier, on every stack. Previously a passing run with the right selector could bind and observe a case cited from the wrong file, even a production file. The refusal names the pair and asks for the declaring file and the identifier as written there. The selector may stay the full runner ID. A pending checklist recorded before the update with such a pair asks for corrected answers through `quality-checklist`. Operator-approved recipe targets keep their declared binding.
- Task-test selection no longer refuses a task whose changed files include literal brackets, such as a Next.js `[...nextauth]` route. The glob check now applies only to the selected test targets.
- An operator-approved extra review cycle (`allow_one_more_cycle`) now survives the rework it was approved for. The preflight refresh and the first review-cycle restart after the approval belong to that cycle; a second restart, a failed non-test review, or task completion still ends it. Previously the required preflight or restart ended the approval before any reviewer could launch.
- `next-step` no longer derives the runtime provider from environment variables, so an agent on a machine with several clients installed is not offered the name of another one. The first entry command keeps the provider placeholder and asks the agent to pass its own client name in `--provider`. The commit guard still treats every provider marker as an agent shell.
- Before a task has its own current test selection, `next-step` no longer shows the test command left in the shared `workflow-config.json` as this task's command. That command can belong to another active task, so the summary names no command (`command=not selected for this task`, an empty `full_suite_validation.command` in JSON) and the route offers only the task test selection. The shared config is unchanged and the gates keep checking the task-bound selection.
- A failed-review restart no longer widens the remediation scope with planned but unmodified files. `restart-review-cycle` now treats a named file that Git tracks unchanged against HEAD as not changed, as `classify-change` already did, so such files no longer count as added non-test paths, force FULL reviews or block the scope boundary; a real new change still widens it. A lane moved to FULL authenticates against its own current preflight scope instead of the failed lane's DELTA union, and a narrowed or forged FULL scope is still refused. When the persisted remediation authority would make `build-review-context` refuse a lane, `next-step` offers the coherent-cycle restart instead of repeating the failing command.
- Validation output no longer grows without bound. Housekeeping removes a cleaned run folder seven days after finalization (folder age for older manifests), releases failed runs made outside task mode after seven days, and finalizes a run left RUNNING for over a day by dead processes as failed without touching its reports. Runs with a live process, tampered reports and failed runs of an unfinished task are kept as before. A manifest written for another path of the repository, such as a WSL mount, is skipped without a warning.
- When a targeted-test `run-intermediate-command` run timed out for the current preflight, `next-step` no longer offers the same command again unchanged. It offers that command with an explicit `--timeout-ms` (twice the observed run time, rounded up to whole minutes) as an operator-confirmed step and names the `--selected-case` split as the alternative. The default limit is unchanged.
- The `project-memory-impact` route now explains the suggested command when no memory file was edited: `--confirm-updated` records a review without edits, with every candidate as `--skipped-memory-file`, and an outdated candidate must be edited and listed with `--updated-memory-file` instead. It also names the candidate memory lines that mention a changed module (path, file name or its trailing words), so a possibly outdated statement no longer has to be searched by hand. These lines are pointers for review only.
- The final report order now names the exact staging step before the local commit command: `git add --` with only the task's own audited, committable files, never bundle, runtime or unrelated dirty files. Without it `gate human-commit` refused an empty staged scope. Staged-scope tasks get no staging step. The commit command now uses the CLI entry of the checkout (`node bin/garda.js` in a source checkout), like the other navigator commands, instead of always printing the installed-bundle path.
- After a review-cycle restart, `next-step` offers the task's previous test selection for one-step re-confirmation instead of a blank selection command, when that selection still covers every changed test. The selection stays bound to its preflight and target bytes, so a refresh still expires it and it is never reused silently; the offered `workflow set` command carries the previous command, targets and reason and records a new audited selection for the current preflight.
- A fix that continues after `restart-review-cycle` refreshed the preflight for a failed `fix_now` review, before that review runs again, keeps the failed-review restart route (`restart-review-cycle` for the failed lane with the current changed files). Previously, a deferred finding of another review made `next-step` stop at `post-review-source-mutation-guard` with no command. The failure must still authenticate from its receipt in place and the task timeline, and a later task, coherent-cycle or review-gate boundary, reviewer launch, recorded review or another review's phase ends it. When the guard does block, it now always names its routes: an operator-confirmed task intent change through `restart-coherent-cycle` that repeats every review in FULL, or restoring the frozen state (the change goes to the follow-up task) and rerunning `next-step`.

- Failed-review recovery pauses with `REVIEW_CYCLE_RECOVERY_PENDING` and a nonzero exit when current validation is missing. Follow `next-step` to obtain the required execution and scoped suite, then resume the same checkpoint without repeating preflight or compile. Changed task, source, policy, compile, request or checkpoint evidence remains blocking; repeated completion does not publish another restart.

- During remediation, changes to ordinary existing test files require only the test review lane regardless of changed-line count. Added or deleted tests, shared helpers or harness, and production changes retain wider review requirements; the ordinary structural threshold outside remediation is unchanged.

- Dirty-worktree admission preserves contained literal directory queries while retaining exact-file checks, malformed-query rejection and directory replacement protection.

- Local UI acceptance now includes an installed native browser fixture for canonical loopback requests, hostile origins, invalid tokens and protected-effect ordering, with controlled hostname checks explicitly separated from actual DNS rebinding.

- Staged fingerprints and dirty-worktree admission fail closed when Git authority queries fail or return malformed output, while preserving successful empty results and literal-path rename/deletion controls.

- Launcher compatibility checks now exercise real offline pack/install and compiled published runtimes in hostile workspace layouts, plus explicit source and materialized-bundle invocation, with package and platform provenance.

- Packaged documentation now includes the linked selftest design and 2.0 acceptance contract, preserving their relative links after installation.

- Task-planned handwritten files under `bin/`, `build/`, `out/` and `dist/` stay visible to scope detection and review. Snapshot caches track planned-file changes, and reviewers see a bounded summary of excluded untracked build output. Ordinary explicit file lists retain their filtering; the 1.4.4 native planned-source contract (exact canonical paths only) applies.

- Test failure output keeps node:test failures: the spec reporter's failure mark and TAP `not ok` lines are summarized; TAP results with a `# TODO` or `# SKIP` directive are not counted as failures. Up to the profile's `max_matches` distinct failure lines are shown (16 in the default profile; failing suites take lines too). When there are more, the list ends with `... and N more distinct error(s)`, and the summary header keeps the total count. The full log is still stored.

- When a reviewer fails to launch and only that review restarts, a kept review that was itself reused from an earlier cycle stays passed: `next-step` no longer reports its findings execution bindings as stale after `build-review-context` accepted it.

### Breaking changes

- The `orchestration` and `orchestration-depth1` skills are no longer shipped. Task execution follows the `next-step` navigator and the mandatory rule files; `preprompt task` resume read sets now select only `80-task-workflow.md` sections for workflow guidance, and provider bridges route to that file. The specialist-review trigger matrix moved to the optional appendix `live/docs/agent-rules/90-review-trigger-matrix.md`, outside mandatory rule-pack loads. Update and `setup` remove an installed copy of either skill when it is byte-for-byte a copy that a Garda release shipped; the update rollback snapshot restores it if the update fails. A modified or unrecognised copy is kept: it is not activated, suggested, listed as a custom or available skill, or required by layout checks, and its content is still scanned. A copy whose line endings were converted counts as modified and is kept. `setup` also keeps a copy reached through a link, while an update with such a link stops at its existing rollback-snapshot step ("Refusing to copy symlink or junction source") before changing anything. To remove a kept copy, delete the whole skill directory; deleting only reference files that its `skill.json` still declares makes the skill content scan in `verify` fail. The update output and report list what happened to each id, and `check-update` and `--dry-run` show what an update would do. An older global 1.x launcher that runs its own `verify` against an updated 2.0 workspace reports the removed skill paths as missing; use the workspace's own Garda CLI instead.
- Installed launchers keep their own runtime instead of automatically executing a recognized cwd, ancestor or managed-bundle runtime. `--target-root` selects data only. Invoke a known source or bundle CLI path explicitly to select its code; independent reviewer launch attestation remains required.
- Garda 2.0 requires Node.js 24 or newer. Node 24 LTS remains the primary runtime; the configured CI and release matrix now uses Node 24 and Node 26. Node 22 users should stay on Garda 1.4.x, which retains Node 22.13+ compatibility. Runtime version diagnostics remain warning-only for older versions.
- `classify-change` no longer prints the full preflight JSON on stdout by default. It prints a short summary with the preflight artifact path and sha256. Scripts that parse its stdout as JSON must add `--as-json`, which restores the full JSON output. The preflight artifact and its hash are unchanged.
- `next-step` text defaults to a compact answer in the same shape as a `task <id> start|advance` stop: status, next gate, title, reason (a reason over 1,200 characters keeps its first 1,197, as before), every warning, the operator-decision lines of a review-cycle stop, required reviews and the review launch batch, the working-plan and final-report artifacts, and every command. Two or more commands are headed `Commands (run exactly one, then rerun the Navigator):`. A command whose descriptor is an operator boundary gets an `OperatorBoundary:` line in both texts; only startup routes have such descriptors, so a missing line does not mean that no operator decision is needed. The compact answer also keeps known non-blocking notes and, next to optional-skill commands, their task-start instruction and selected skill details. The Markdown working plan path, the task-start review and skill guidance and the other optional-skill lines appear there only on steps where the agent works on the repository. `--verbose` prints the full text, including the `Next action` block, task test validation config, profiles, project memory, optional-skill and task-start guidance, review policy, invalidation impact and the per-type review-cycle counters. `--as-json` is unchanged. Scripts that read the dropped text lines must add `--verbose` or use `--as-json`.

## 1.4.4

### Highlights

- Fewer repeated reviews: after a failed review Garda measures the fix, keeps the reviews it does not reach and repeats a small fix as a DELTA review.
- Many navigator dead ends and loops are fixed; a blocked step names the next command or the operator decision it needs.
- Test-first is simply RED, fix, GREEN with the same command.
- Garda works with more languages and build tools; discovery, classification and validation no longer depend on Node.js.
- Garda Compact previews large command output and lets agents page through or search the rest.
- A refreshed local UI, and faster `next-step` and other commands.

### Reviews

- Unrelated unchanged files, routes or policies no longer force every review to run in full. Changed task criteria or review policy still do.
- DELTA reviews cover at most 4 files and 240 changed lines, with a FULL review after three DELTAs in a row; settings may lower these limits. A FULL review names its reason.
- Documents, test-only fixes, files changed while other reviews run and a newly required API, performance or refactor review no longer repeat passed reviews they do not reach. A new security requirement still repeats every review.
- A file changed after all reviews passed needs a revert or the user's fresh approval before a new review cycle.
- A task with an empty diff needs no reviews or task tests.
- Lost or damaged review evidence is restored from its verified copy; otherwise only the affected review repeats.
- Reviewer reports are checked the same way by the reviewer's self-check, recording, completion and the task audit. The launching agent runs that check too and returns errors to the same reviewer, so a reviewer that cannot run commands no longer needs a new review for a format error.
- Deferred findings from all review lanes go into one grouped follow-up task. Such a task runs only the code review (and the test review when needed); a round with only low findings passes and is listed under `## Open LOW review findings` in `TASK.md`.
- Better file classification: more test and source layouts across stacks, security review triggered by file names, ORM entities and more CI and infrastructure tools. Classification errors require FULL review.
- Reviewer prompts include the exact findings template; evidence that quotes code or CLI output is accepted. Optional `--reviewer-provider` and `--reviewer-model` appear in the receipt and final report.

### Task flow and navigator

- `next-step` no longer loops or dead-ends after reverted files, a failed compile, an outdated classification, turned-off task tests, a failed completion record, an unverifiable scope widening or a foreign follow-up row; where only the operator can decide, it says so.
- Test-first (`Test-first: expected-red`): run the task test command with `--expect-failure` and see a test fail, fix, then run the same command and see it pass; `next-step` prints the exact commands. Build, compile and timeout failures do not count as RED, and RED survives restarts and preflight refreshes until the RED test itself changes.
- Task-test selection handles bracketed paths, Go packages and Maven output, explains refusals with a ready example, skips rerunning a command that already passed and offers a longer timeout after a timeout.
- Out-of-scope test failures are rerun once before a follow-up row is created, as `⬜ DRAFT` under its parent.
- Split tasks: the split is decided before implementation, `gate materialize-decomposition-children` creates the child rows, and a final combined audit is optional.
- Task plans can declare review lanes (`required_reviews`); a `Required reviews:` marker in task notes forces lanes.
- The final report shows the exact `git add --` step; `gate human-commit` handles renames.
- `next-step` detects the agent provider from session markers only (`GARDA_EXECUTION_PROVIDER` overrides).
- Agents no longer turn every request into a task.

### Local UI

- New layout, readable task tables and a remembered light, dark or system theme.
- Task details show progress, blockers, review attempts, the final report and a copyable next command.
- Task-scoped test selection in settings; backup deletion previews and confirmation.

### Setup, update and cleanup

- Init, reinit and update refresh Garda-owned rules from the templates and keep project sections; rollback restores them.
- Update works in linked Git worktrees; `update`, `check-update` and `rollback` have their own `--help`.
- Installed projects get project-neutral guidance and local copies of the linked docs; the project change log is never overwritten.
- New installations clean up old evidence daily and the compile cache weekly; review receipts, final reports and the task ledger are kept.
- The commit guard recognises Claude Code and Gemini CLI; agents commit through `gate human-commit`.

### Stacks and Windows

- Setup guidance for unsupported toolchains, CMake with `ctest`, and your own build and test commands. Non-ASCII file names work everywhere.
- Security review covers OWASP Top 10:2025; guidance updated for Next.js, Prisma 7, SvelteKit, ASP.NET Core, Angular 21, Laravel 11 and Vue 3.
- Windows: more reliable process-tree stops, correct line-ending handling, network and WSL paths, large split restores.

### Breaking changes and upgrade notes

- Updates refuse while a task is active. Finish active tasks first.
- `garda update git` no longer builds from source; use `garda update` (npm) for releases.
- Installed Garda bundle files cannot be added to task scopes or committed.
- New projects send MEDIUM findings to follow-up tasks (`balanced` profile); existing projects keep their policy.
- Out-of-scope follow-ups start as `⬜ DRAFT`; set them to `TODO` before an agent can enter them.
- A task started on 1.4.3 continues after the update; its next reviews run in full once, and it may ask to reload a rule pack or correct its quality checklist.
- The optional quality-checks baseline moves to `2026-11-22.t409`; custom configs are kept.

## 1.4.3

- Fixed workspace verification for compiled-only npm installations: deployed bundles require their executable dist/src runtime instead of the intentionally excluded TypeScript src tree.
- Added compiled-runtime layout regressions and a packed-package setup/verify smoke check. Missing runtime entrypoints and required runtime directories still fail verification.

## 1.4.2

### Extensible Review Catalog

- Added a guarded review catalog for built-in and repository-specific review lanes. Operators can inspect, validate, explain, create, update, enable, disable, bind, and order custom lanes through `garda review-catalog` and the local UI.
- Added profile-owned review states and dependency graphs. The effective catalog, lane policy, and launch order are frozen when a task starts, so later configuration changes cannot alter an active review cycle.
- Added a compatibility-preserving migration flow for existing workspaces. Missing catalog files continue to use the built-in review lanes, custom lanes remain disabled by default, and migration uses preview, confirmation, one-time receipt, transactional apply, audit, backup, and rollback controls.

### Faster And Safer Review Remediation

- Added authenticated `REUSE`, `DELTA`, and `FULL` remediation modes. Bounded fixes can receive a focused delta review when the original exhaustive review, scope lineage, policy snapshot, and evidence remain valid; ambiguous, stale, protected, oversized, or dependency-invalidated changes fall back to a full review.
- Hardened review reuse, dependency ordering, launch receipts, failed-launch recovery, post-review source-mutation detection, evidence-only remediation, and cross-cycle scope binding so stale or unrelated evidence cannot satisfy a current task.
- Added a controlled correction path for malformed reviewer output, including immutable input/output provenance, isolated retry artifacts, response reconstruction, and fail-closed handling for unsupported or tampered corrections.
- Added profile-driven follow-up task policies, safer grouped follow-up handling, review-limit enforcement, and more coherent recovery for interrupted, reopened, decomposed, remediated, or already-completed tasks.

### Workflow And Operator Experience

- Added declarative lifecycle-phase and workflow-settings manifests to keep CLI help, runtime routing, configuration, documentation, and UI behavior aligned.
- Added an authenticated test-first implementation lane for explicitly marked test-only expected failures, followed by the normal refreshed compile, validation, and review cycle after implementation.
- Improved optional quality-check routing: agents must complete the generated answers before execution, and remediated checks are rerun when their evidence is no longer current.
- Improved `next-step` diagnostics and routing for dynamic review lanes, remediation, scope recovery, closeout, full-suite retry, and review-skill selection while reducing repeated review-index and workspace reads.
- Added review-catalog and delta-review controls to the local dashboard, clearer task status markers, and better visibility into profile policies, decomposition, follow-up behavior, review execution modes, and closeout state.
- `garda uninstall` now preserves `TASK.md` by default. Removing the task queue requires the explicit `--keep-task-file no` override and reports recovery information unless backups are also explicitly skipped.

### Reliability And Compatibility

- Fixed clean-checkout release validation on Node 22 for Windows, isolated review-catalog tests from ignored materialized configuration, serialized mutable review-cycle fixtures on concurrent Linux runners, and made the Windows package-install performance ceiling resilient to shared-runner filesystem variance without weakening the functional timeout.
- Strengthened semantic-cycle rebind and resume transactions, mutation-journal recovery, lifecycle-event reconstruction, full-review reuse, correction rollback, materialized follow-up reconciliation, and frozen-policy handling across configuration drift.
- Fixed review-catalog transaction cleanup so lock-release failures are reported without throwing from `finally`, while simultaneous operation and cleanup failures retain both causes.
- Fixed downstream review and rule-pack validation for repositories that keep the task-mode artifact at an explicit non-default path; the supplied path remains constrained to the repository boundary.
- Added end-to-end coverage for review catalog schema, materialization, CLI and UI management, guarded compatibility migration, dynamic launch order, remediation modes, reports, and legacy workspace behavior.
- Existing workspaces remain compatible without a mandatory catalog migration. Profiles without an explicit remediation-mode policy remain on conservative full-review behavior until the operator deliberately migrates or configures them.

### Upgrade Notes

- After updating, run `garda review-catalog validate --target-root "."` to inspect the effective built-in and custom review configuration.
- Use `garda review-catalog migrate --target-root "."` only when you want to preview an explicit normalized catalog for a legacy workspace; the first call is read-only and does not enable custom lanes.
- Existing active task snapshots are not rewritten by catalog or profile changes. Start a new task cycle to adopt newly configured lanes, dependencies, or remediation policies.

## 1.3.0

### Workflow And Reviews

- Strengthened delegated review provenance from launch through receipt: clean-context identities, immutable launch inputs, serialized lane transitions, output hashes, findings validation, and failure recovery now remain bound to the current task cycle.
- Added deterministic reviewer coverage ledgers and exhaustive findings contracts. Reviewers must cover every assigned file, behavior boundary, and applicable category, continue after finding defects, and report distinct evidence-supported findings without an artificial quota.
- Added profile-level finding policies, guarded preview/apply flows, future-task-only policy snapshots, selective remediation evidence, and safer reuse rules for accepted review results.
- Replaced internal finding-policy and preset identifiers in the local UI with user-facing labels across all 20 language packs, clarified the review-failure cadence setting, and localized the not-due-yet quality-check state.
- Hardened coherent-cycle, dirty-baseline, split-WIP, protected-manifest, full-suite-repair, and post-completion recovery so interrupted work resumes through explicit scoped evidence instead of synthetic state.

### Performance And Test Reliability

- Reduced repeated `next-step` work by batching Git status, diff, index, tree, and object probes; sharing request-scoped workspace snapshots; caching immutable task-queue, review-history, runtime-metric, and toxin evidence; and avoiding full global status construction on ordinary navigator routes.
- Partitioned the largest review and gate test suites, bounded subprocess cleanup, improved Windows lock handling, and retained deterministic timeout and failure telemetry for focused and sharded runs.
- Kept runtime-mutation journal files out of task scope without suppressing user-owned lookalikes, and widened only test-harness observation deadlines so reviewer lock tests remain reliable under full-suite load.

### SQLite Projection

- Added a workspace-local SQLite catalog with canonical-first ingestion, generation-bound reconciliation, integrity checks, repair/rebuild commands, connection leases, bounded recovery, and deterministic fallback to canonical files.
- Adopted SQLite only for benchmark-qualified stress-tier bulk task-activity aggregation and added a hash-bound project-memory search index. Small and trust-sensitive paths remain on canonical readers; SQLite is still a disposable projection and never authorizes lifecycle, review, security, cleanup, configuration, or completion decisions.
- Kept Node 22 runtimes without embedded FTS5 fully supported: the capability probe now selects canonical-file fallback, while FTS5-dependent integration coverage runs only when the runtime provides that capability.

### Architecture, Security, And Release

- Split several gate, recovery, materialization, lifecycle, CLI, and report coordinators behind stable facades, added dependency-boundary enforcement, and tightened realpath containment and reviewer diagnostic redaction.
- Reduced the npm tarball to the compiled runtime and required assets, with clean install/invoke smoke coverage that does not require TypeScript, devDependencies, or a consumer build.
- Added deterministic offline package-surface scoring for file count, unpacked size, lifecycle scripts, and executable risk signals, including explicit rationale-bound baseline updates.
- Release readiness now rejects every pre-existing target tag, while the tag-triggered workflow rejects reruns and prior workflow runs for the same tag, verifies tag/version parity, and removes only its ephemeral local tag ref before running the same uniqueness proof; readiness also requires the changelog head and package-surface baseline to match the target version, preserves the released changelog tail against the prior version tag, and validates repository-relative links across all tracked Markdown documents.
- Preserved post-DONE audited content fingerprints after an exact task diff is committed, aligned every human-commit command surface with fresh timestamp confirmation, and synchronized release-preflight contract coverage with package-surface validation.
- Fixed POSIX absolute-path containment on Linux, hardened profile-lock release against replacement cleanup guards, preserved guarded file identity checks on Node 22 for Windows, and refreshed the vulnerable `brace-expansion` override.
- Removed the unreferenced legacy stack walkthrough set; current setup, run-method, workflow, CLI, and configuration guidance remains in the canonical documentation.

## 1.2.0

- Added the new optional quality checklist gate: before review, the agent can run a separate checklist-based quality pass and receive concrete follow-up items.
- Added configurable quality rules: they can be enabled, disabled, and edited through the UI (`garda ui --actions`).
- Improved `next-step` navigation: reduced the number of cases where the navigator could send the agent through an unnecessary extra review cycle.
- Improved review reuse: previous reviews are reused more carefully, with domain, lane, timing trust, full-suite binding, and telemetry checks, so reviews are not rerun unnecessarily while stale evidence is not accepted.
- Added normalized specialist-skill modes: `off`, `optional`, and `mandatory`. Legacy `advisory`/`required`/`strict` values remain readable for compatibility. Custom specialist skills, pack recommendations, and UI settings were improved.
- Refined the local UI: workflow settings, quality gate, profiles, review limits, task reset actions, and system state are clearer.

## 1.1.1

### Local UI
- Restored the guarded Compile-gate command editor in `garda ui --actions`, placed next to Full-suite command and routed through the audited `garda workflow set --compile-gate-command` confirmation path.
- Setup handoff, successful `agent-init`, and `garda status` now surface `garda ui --actions` as a separate UI recommendation for inspecting workspace state and guarded allow-listed settings without replacing the lifecycle next command.

### Install, Update, And Package Safety
- Preserved existing `TASK.md` task rows and user-owned notes when install/update refreshes the managed template, including overwrite-style setup paths.
- Removed public custom deployed-bundle selection through `--bundle-name` and `GARDA_BUNDLE_NAME`; install/update now use the fixed `garda-agent-orchestrator` bundle directory.
- Centralized behavior-bearing deployed-bundle path construction through shared bundle helpers for gates, reports, preprompt context, and guarded local UI actions.

### Task Workflow And Quality Gates
- Reduced the shipped optional quality-check baseline to broadly applicable rules and moved Garda implementation-specific checks out of the universal default rule set.
- Preserved Garda-specific quality checks as source-checkout custom rules during both stale-config migration and fresh workflow-config materialization.
- Localization file changes no longer trigger unnecessary review types.
- Kept mutable closeout evidence such as `TASK.md` out of review-reuse fingerprints so post-review task-status sync does not force redundant reviewer cycles, while preserving provider instruction surfaces in review scope.

## 1.1.0

### Operator Highlights
- Added and expanded `garda ui` as a local dashboard for task inspection, workflow/settings visibility, instructions, lazy task details, and guarded safe actions.
- `next-step` is the main task-loop navigator and now prints the next mandatory command, review policy, full-suite state, missing artifacts, review trust, compact invalidation diagnostics, and clearer recovery guidance.
- Setup output now avoids internal agent-only blocks and ends with a clearer agent-init handoff, plus a recommendation to use `garda ui` for command discovery.
- Project-memory readiness and impact evidence are now visible in setup/update, status, doctor, preprompt, task audit, and final closeout.
- Agent-init now explains ordinary document path exceptions and optional skill handling more clearly, including when extra project-specific skills should be suggested or installed.
- Human output for setup, update, doctor, task events, stats, audit summary, and closeout is more readable, with colorized human surfaces where useful and clean JSON output preserved for automation.

### Install, Update, And Package Safety
- Garda now targets Node.js 24 LTS as the primary runtime and supports Node.js 22.13+ as a compatibility runtime line.
- Setup, bootstrap, install, init, and reinit can recover from stale local bundle parity when they are run from the trusted source checkout, while remote-source setup and mutating lifecycle commands still fail closed.
- Update flows now record clearer trust and provenance evidence for npm, git, local path, and trust-override sources, and successful update output focuses on the applied version and operator-facing notes.
- `garda update`, `check-update --apply`, and `update git` now print compact user-facing result/source/safety/recovery sections instead of raw diagnostic key-value dumps, while keeping detailed provenance in reports and JSON output.
- `garda update`, `check-update --apply`, and `update git` stop before mutation when Garda is switched off, directing operators to run `garda on` first.
- `garda uninstall` now removes Garda-managed `.agentignore` active/off blocks without restoring stale install-time backups over later user edits.
- The package avoids consumer install lifecycle scripts; source checkout users run `npm run build` explicitly before using the generated launcher and compiled runtime.

### Task Workflow And Closeout
- Stale preflight, compile, rule-pack, review-context, review-gate, and full-suite evidence now routes through narrower recovery chains instead of retrying stale gates.
- `TASK.md` Active Queue preservation and gate-owned status sync now reflow the canonical 9-column table into a deterministic IDEA-compatible Markdown shape while preserving row values and lower local planning blocks.
- Successful `completion-gate` output now explicitly routes agents back to `next-step` and the `task-audit-summary` closeout before final report or commit-permission flow.
- After a successful `completion-gate`, `next-step` now reports missing final closeout artifacts instead of listing the already satisfied `completion-gate` as missing while routing to `task-audit-summary`.
- Zero-diff/no-op closeout diagnostics now omit full-suite artifacts that are disabled or intentionally not required, and omit absent completion-gate evidence once the current timeline has already passed completion.
- Final closeout and commit guidance now suppress commit commands when no tracked committable changes remain.
- Task reset, split-required, decomposed parent routing, and one-shot review-cycle continuation are now gate-owned runtime evidence instead of ad hoc `TASK.md` or workflow-config edits.

### Reviews And Validation
- Mandatory reviews require delegated fresh-context reviewer evidence with explicit routing, launch, invocation, receipt, and cleanup telemetry.
- `garda doctor` now includes a report-only large-module decomposition section that highlights the largest source/test files, large declarations, and matching open follow-up tasks.
- Ready-state task recommendations in `garda status`, `garda doctor`, and `agent-init` now resolve the first executable task from the canonical `TASK.md` Active Queue instead of falling back to `T-001`; terminal-only queues now print a clear no-executable-task message.
- Antigravity generated instructions now explicitly stop instead of fabricating independent review artifacts when no real provider sub-agent launch tool is available.
- Reviewer handoffs now include prompt/template/evidence/output paths plus exact verdict-token guidance, reducing malformed review outputs.
- Reviewer launch handoffs now use an immutable `ReviewerLaunchInputArtifactPath` for artifact-path mode, keeping the prepared input hash separate from the later completed launch artifact hash.
- Fresh reviewer launch attempts now receive hash-suffixed `ReviewOutputPath` files, so retry reviewers cannot accidentally append a new report into a stale prior attempt output.
- Reviewer launch help, next-step guidance, and completion-field hints now consistently name `ReviewerLaunchInputArtifactSha256` as the value for `--launch-input-sha256`, while keeping `launch_input_sha256` and `launch_input_artifact_sha256` clearly scoped as artifact JSON fields.
- `complete-reviewer-launch --record-invocation` now prints a complete `record-review-result` handoff command with current preflight, context, output source, execution mode, reviewer identity, and repo-root flags.
- `next-step` review-reuse hints now stay conservative until `build-review-context` validates current context/reuse hash eligibility, while still showing concrete candidates when current-context evidence can be safely rebound.
- Review reuse is stricter and more useful: PASS reviews can be reused only when receipt, provenance, tree state, scope fingerprints, and current-cycle bindings prove they are still valid.
- Strict-profile reviews are more evidence-aware, so DB/API/performance/infra/dependency lanes are not forced without matching domain surface evidence.
- Reviewer contexts now show current full-suite artifact freshness and duration, and tell reviewers when a current PASS suite already covers their lane without rerunning full tests.
- `record-review-result` now preserves existing canonical raw reviewer output on failed validation and replaces raw output, materialized artifacts, receipts, and review-recorded telemetry only after the accepted review result commits successfully.
- Compile-gate now rejects full-suite/test commands in its command block, while init and project discovery suggest stack-specific compile/build/type-check commands separately from full-suite validation commands.
- Compile-gate command selection can now be configured through `workflow-config.json`, `garda workflow set --compile-gate-command`, and the local UI settings editor, while unconfigured workspaces keep the legacy `40-commands.md` fallback.
- Full-suite validation, docs-only scopes, ordinary docs, and test-only deltas now have clearer routing so unnecessary expensive review/test cycles are avoided without weakening freshness checks.
- Full-suite timeout guidance now accounts for recent high-watermark runtime instead of relying only on averages, and external timeout cleanup now terminates child process trees more reliably.
- Task timeline diagnostics in `garda status`, `garda doctor`, and `repair rebuild-indexes` now distinguish invalid filenames, legacy incomplete histories, active incomplete blockers, and integrity failures with more specific repair guidance.

### Cleanup And Runtime Retention
- `garda html` now handles large runtime histories more quickly by rendering lazy or bounded task details by default.
- Backup inventory now has a backend model over existing rollback snapshots with date, reason, size, restore target, health, and latest-10 retention defaults.
- Scheduled auto-backups can now be configured through workflow config and run through the existing daily maintenance path, disabled by default with latest-10 retention.
- Confirmed manual backups now apply the configured `auto_backup.keep_latest` retention policy and report retention/prune results in CLI output and the local UI manual-backup status.
- Runtime cleanup now covers more generated zones, including temp, cache, report, update-temp, reviewer scratch, test scratch, metrics, and runtime tmp directories.
- Clean successful compile and full-suite runs omit heavy raw logs while retaining compact hash/count evidence; warnings, failures, and non-clean runs still keep detailed output.
- Retention and GC flows preserve active tasks and problem-task forensic evidence while allowing healthy DONE task artifacts to be compacted after ledger evidence exists.

### Release, Docs, And Package Contract
- Release validation now checks the sourceful distribution contract: published packages include the compiled runtime, canonical TypeScript source, templates, package metadata, and the public documentation surface needed by README/HOW_TO links.
- `release:preflight` now runs a short `test:release-smoke` runtime-contract suite after static readiness and before the expensive full release proof.
- Coverage scripts now use an explicit `c8` source-boundary config with `all=true`, reporting unexecuted maintained source while excluding generated build, coverage, runtime, dependency, and test trees.
- Release handoff archives now have separate `archive:source` and `archive:evidence` commands so clean source snapshots stay separate from generated proof artifacts and runtime reports.
- Package and bundle parity checks were tightened so releases can detect stale source, dist, template, package, and runtime-referenced documentation content before handoff.
- Embedded bundle parity validation now reports skipped status instead of an OK status when no parity items are checked.
- Documentation was aligned with the current Node runtime support, provider wording, lock-cleanup behavior, package files surface, and source-checkout build contract.

### Internal Hardening
- Protected control-plane checks, launcher delegation trust, offline-mode ordering, task-event integrity, update cache invalidation, and runtime lock recovery were hardened.
- Protected recovery handoff commands now include required operator-confirmation flags, so `next-step` and protected gate failures print copy-paste executable `enter-task-mode --orchestrator-work` restarts.
- Workflow-config preflight recovery now refreshes underscoped scopes when protected dirty-baseline files are still present outside the planned workflow-config change.
- Protected task-mode recovery now rebuilds planned changed-file scope from the current workspace snapshot instead of carrying stale planned files into the `enter-task-mode --orchestrator-work` restart command.
- Command dispatch, help discovery, workflow settings, profile selection, and optional-skill activation now fail closed in more ambiguous states.
- CI, release readiness, pack smoke, embedded bundle parity, and clean-worktree validation were expanded to better match the release path.

## 1.0.0
- first public Garda release
- renamed the public project line to Garda and reset the visible release history
- aligned the package version and workspace version files to `1.0.0`
- ships the current local agent orchestration runtime, gates, provider bridges, profiles, cleanup flows, and audit trail as the new baseline
