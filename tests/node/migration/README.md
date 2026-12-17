# P4: migration acceptance for universal 1.4.4

Phase 2 acceptance on universal base `49924597`, including lifecycle compatibility fixes and Ref-159 task test validation naming. Historical baselines stay pinned.
Requirements come from Ref-114 (bounded scope), Ref-161, Ref-159 and concept §8.

This is a standalone, explicitly selected acceptance suite. The existing `npm test` directory list does not discover
`tests/node/migration`; running the ordinary groups alone does not qualify P4. The coordinator must run the filtered
commands below on the merged base and include this selection in the later manual release qualification.

`p4-fixtures.ts` exports each pinned older source with `git archive`, builds its real publication runtime using the
existing dependency junction, and runs that version's actual CLI in disposable Git projects. It does not create a
worktree of the source checkout, install dependencies, contact a registry, start CI or run Garda against the source
checkout. The task-compatibility refs are `9cc56c65` and `pre-universal-2026-11-06` (peeled commit `aafb5119`). The
update, refusal and idle-state cases start from the 1.4.4 release candidate `dbba199bb` (`RELEASE_BASELINE`). Each
runtime is built on first use, so a filtered run builds only the versions its cases need. The candidate is HEAD with
current product files overlaid, so phase 2 can test the merged implementation without changing these fixtures.
Direct update from 1.0.0 is not supported and is not covered; rollback is not part of this matrix.

Every task entry, preflight, selection, checklist, execution, review launch, receipt, update sentinel and rollback
snapshot is produced by Garda. Ordinary inputs (project code, queue, init answers, self-check answers and reviewer
output) are seeded. Negative controls damage bytes without re-signing them. Authenticated records are never patched,
backdated or reconstructed. Evidence stays at its original absolute project root; copying authenticated projects would
invalidate their workspace bindings.
The idle pack fixture seeds a terminal event for an existing DONE row through the historical runtime's signed writer.

The 9cc baseline stores selected-command authority in its real workflow-config audit and also permits native execution
without a selection. Both cases are exercised. Child processes lose inherited `NODE_TEST_*` so the outer test runner
cannot skip their task tests; a file counter independently proves actual Node test execution and fresh-run recovery.

Compatibility readers invoke the candidate's `dist/src/cli/main.js` with an explicit repository root. Update tests
start with the candidate launcher and an older installed workspace. The packed cases check tarball refusal and apply
an extracted local pack to an idle 1.4.4 workspace, then read finished history through its updated launcher.
`npm pack --ignore-scripts` is local, and the active-task refusal occurs before npm acquisition.

The Ref-114 idle states are produced by the real 1.4.4 CLI and combined into two fixtures. The linked-worktree fixture is a
`git worktree` of a separate disposable primary repository; it finishes a task to DONE through the 1.4.4 lifecycle, then
adds user text after the managed blocks of AGENTS.md and CLAUDE.md, user project memory, a custom profile copied from
`strict` and made active, the `docs-process` skill pack, and an Octopus commit-guard block beside user lines in the
shared pre-commit hook. The archived fixture finishes a task and lets 1.4.4 `cleanup` compact it to its verified ledger.
Both update from the extracted pack, check that user-owned bytes are preserved, that the released retired skills are
removed, that the finished task opens no lifecycle gate again, and that a new queue row routes to `enter-task-mode` and
enters through the updated launcher. Active-task refusals on 1.4.4 cover a task in progress (several update paths), a
failed review, saved split-required WIP and a review-cycle hold; each leaves every project byte unchanged and names the
blocking task with the finish and reset commands.

The review fixture uses a separately spawned controlled process which consumes the exact pinned reviewer input and
checks all six input hashes. Real elapsed time and the older CLI's prepare/start/complete/result commands produce its
receipts. This verifies migration mechanics; it is **not real-model reviewer or native client acceptance**.
The Node and Python shapes execute real local test frameworks. The opaque fixture executes its own small interpreter
and assertions with unknown source/test extensions and no recognized project manifest. These are representative
smokes, not a claim of the full R6 matrix or Maven/.NET/Linux/macOS toolchain acceptance.

Run with `C:\Windows\System32` first on PATH and inherited `GIT_CONFIG_*` removed. Test homes/caches are isolated.
To retain the live, workspace-bound fixtures and their complete CLI transcripts, set `GARDA_P4_KEEP_FIXTURES=1`.
Each runtime records its source ref/commit; the packed candidate additionally records its tarball digest/integrity.
Without that variable the test-owned temp root is removed at suite completion.

Keep runs filtered and below about 15 minutes. For example, substitute each pattern below in this command:

```powershell
node scripts/node-foundation/build-scripts.cjs test.js --garda-shard-timeout-ms 840000 --test-name-pattern '<pattern>' tests/node/migration/p4-migration-acceptance.test.ts
```

| Pattern | Contract |
| --- | --- |
| `real old PASS\|broad FAILED\|failed own target` | Old selection/checklist/execution, retained unattributed failure and raw output after narrow PASS, predecessor identity, grouped follow-up, protected targets |
| `reset and real\|without execution identity\|old project command\|damaged old` | Re-entry refusal, own-test recovery, project-command reselection, integrity control |
| `interruption\|interrupted update exception\|actual killed update` | Active-task refusal before mutation, real materialization rollback and hard-exit recovery with no active task |
| `packed upgrade\|packed tarball\|native legacy entry\|alternate bundle\|unknown active task discovery` | Active or unknown refusal, idle 1.4.4 sync with its current config kept, finished history |
| `idle 1.4.4: linked worktree` | Linked worktree, edited AGENTS.md/CLAUDE.md and project memory, custom profile, skill pack, Octopus hook, finished task, new task start |
| `idle 1.4.4: an archived` | Archived DONE task ledger preserved through the packed update, new task start |
| `saved split-required WIP\|held by the review-cycle guard` | 1.4.4 refusal with saved WIP and with a review-cycle hold. The guard sets the row to SPLIT_REQUIRED; update refuses it as a held task that may keep saved work and names next-step, list-split-required-wip and task-reset |
| `project shape\|old failed test review` | Python/opaque task compatibility and update refusal after a failed review |

The pipe characters above are regular-expression alternatives; use them without the Markdown escaping backslashes.
Run `p4-legacy-queue-alignment.test.ts` separately for fast content-builder regressions. Its canonical/closed-task control
must stay green; its headerless-owner case reproduces Ref-161 on `aafb5119` and must pass on the candidate. Run `p4-task-validation-names.test.ts` for aliases, configuration normalization and missing-identity negative controls.

Also run the required focused `synthetic-policy-reuse.test.ts` and `synthetic-walk-economy.test.ts` guards, both strict
unused-symbol typechecks, ESLint on changed TS files and `git diff --check`. Do not run complete groups or full/sweep
stands. A red acceptance remains a real assertion failure with its requirement in the title; it is never skipped or
converted to an expected-success test.

Select each of the eight policy-reuse cases separately by its exact test name: the whole file exceeds the shared
machine's per-run budget. `--garda-shard-timeout-ms` limits idle time, not total wall time; monitor the 15-minute wall
budget separately. Completed cases need not be repeated when continuing the remaining selections.

Display names use task test validation, with the existing internal IDs. The idle packed update checks the installed runtime bytes, materialized rules, the unchanged 1.4.4 config, and readability of retained authenticated history.

The phase-2 candidate overlay includes working publication docs as well as runtime sources. The final packed check verifies the configuration migration note in the tarball. The failed-review case additionally performs actual installed update and then follows the new installed launcher, preserving both old receipts and the passed code lane.
