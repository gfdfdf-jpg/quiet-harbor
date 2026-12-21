# Architecture check and refactoring plan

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

## Refactoring order

Use the [source layout safety map](source-layout-refactor-safety-map.md) for
compatibility boundaries. Take one behavior-preserving step at a time.

1. **Scope expansion.** Break the back-reference from scope admission to the
   navigator. Keep recovery responsible for requesting a route and validate the
   admitted evidence at publication. Verify missing and occupied destinations,
   stale review evidence, staged changes and recovery after interruption.
2. **Navigator.** Extract one decision at a time, starting with the ordering
   between failed review remediation and validation. Keep evaluation order,
   lazy reads, returned commands and effects observable in route tests.
3. **Review and follow-up tasks.** Separate pure row planning from queue writes.
   Keep atomic publication, rollback and recovery together. Test retries and
   duplicate prevention before moving another responsibility.
4. **Smaller dependency cycles.** Start with the update client and service.
   Trace the cached read that makes the client depend on the service. Check
   offline, cache hit, timeout and worker behavior before and after the change.

For each step, compare the affected measurements, rerun the existing behavior
tests and document the module's responsibility where it is used. Retain public
entry points. A split that only moves complexity into a second coordinator
does not meet the goal.
