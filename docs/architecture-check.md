# Architecture check and refactoring guide

Run these commands from a Garda source checkout after installing development dependencies.

```sh
npm run architecture:check
npm run architecture:check -- --changed
npm run architecture:check -- --changed --all
npm run --silent architecture:check -- --json
```

All findings are advisory, including dependency cycles. A successful scan exits
with zero even when it reports warnings. A failed build, invalid option or Git
read error is a tool failure. The command does not edit sources, stage files,
create tasks, call the network or run in installed projects.

## Use during a change

1. Run `--changed` before editing. It compares the working tree with HEAD,
   including staged, unstaged and visible untracked files. Save the initial
   output if the checkout already has changes.
2. Run it again before review. Examine new and worsened findings introduced by
   this change. A small, local fix may be worthwhile. Avoid unrelated rewrites
   just to meet a threshold.
3. Mention relevant changes and remaining concerns in the review handoff.
   Use `--all` for full component membership and paths, or combine `--json`
   with `--changed` for structured output. The default shows up to five
   entries per rule.

A new finding crossed a limit. A worsened or improved measurement stayed over
the limit. Resolved measurements returned within budget. Removed means the old
identity disappeared. Files are identified by path, declarations by enclosing
names and occurrence, and cyclic groups by membership. Renaming a file,
inserting an anonymous callback or changing component membership can therefore
produce paired additions and removals. Check the diff before claiming a fix.

## Compare two finished revisions

`--changed` compares the working tree with HEAD. A clean checkout shows no
changes even after a long series of commits. Run the first two commands in
each clean checkout, giving each report a distinct filename. Run the last
command once, replacing BEFORE and AFTER with the two Git revisions.

```sh
npm run --silent architecture:check -- --json > ../REVISION.json
npm run validate:dependencies
git diff --numstat --shortstat BEFORE AFTER -- src scripts/node-foundation tests/node
```

- Compare reports only when the checker and its limits are the same in both.
- Full reports list only values above a limit. Inspect the destination of each
  move for larger functions or more dependencies. Compare net line counts
  across both the original and the extracted modules.
- Compare the members of each cyclic group as well as the number of groups.
- Run the same tests in both and match failures by name and message. An existing
  failure can prevent later assertions from running. Record which checks ran.

## What the numbers mean

| Signal | Advisory limit | Measurement |
| --- | ---: | --- |
| Source or build script | 500 | Physical lines in `src` and `scripts/node-foundation` |
| Test file | 1,000 | Physical lines in `tests/node`. Suite callbacks are excluded from function metrics. |
| Function or method | 80 | Declaration through closing token, including arrow functions and nested callbacks |
| Class | 300 | Declaration through closing token |
| Nesting | 4 | Nested conditions, loops, switches and try statements. Each function starts at zero. An else-if chain counts once. |
| Direct dependencies | 20 | Distinct local modules referenced by static imports and re-exports |
| Cyclic group | 0 | Strongly connected modules, including self-imports. A group can contain several cycles. |
| Layer violations | 0 | Static edges forbidden by the [existing layer policy](../scripts/node-foundation/dependency-boundaries.ts) |

The scan covers Git-visible TypeScript files, excluding declaration files.
It resolves relative file and directory-index imports within the scanned set.
Explicit type-only edges are subject to layer policy but excluded from the
cycle and dependency counts. Dynamic loading, aliases and compiler elision
of ordinary imports are outside this model. A cycle warrants inspection of
initialization order. It does not by itself establish a runtime failure.

Measurements overlap. For example, an outer function and its nested callback
can both grow when one block changes. Do not add these counts to estimate
defects or remediation effort.

The [checker](../scripts/node-foundation/check-architecture.ts) uses TypeScript
syntax trees. The existing `doctor` report has separate historical budgets for
the navigator. The existing `npm run validate:dependencies` check still owns
dependency enforcement, including unresolved imports. Neither policy changes.

## Boundaries to preserve

See the [runtime source map](../src/README.md) for entry points and the
[source layout safety map](source-layout-refactor-safety-map.md) for compatibility constraints.

- Scope admission and recovery share a [timeline reader](../src/cli/commands/gate-flows/task-mode/task-mode-coherent-scope-timeline.ts).
  Keep route selection out of the reader.
- The [update client](../src/lifecycle/update-availability/update-availability-client.ts)
  delegates work to a separate process. Check offline and cached reads when changing startup.
- [Optional skill reads](../src/runtime/optional-skill-selection/artifact-reader.ts)
  and [parent queue reads](../src/gates/parent-audit/parent-audit-queue.ts)
  have separate entry points. Keep them independent of writes and routing.
- [Closed review storage](../src/gates/review-attempts/review-closed-cycle-storage.ts)
  owns the history binding. The [verdict helper](../src/gates/next-step/next-step-review-verdict-authority.ts)
  maps a verified blocking count to a result without reading files.

When changing review publication or queue updates, test interrupted writes,
rollback and retries together. For changes to the navigator, compare commands,
failure reasons and the order of evidence reads. Inspect the remaining import
paths before splitting a module solely to reduce its size.
