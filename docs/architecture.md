# Architecture

In a source checkout, use the [runtime source map](https://github.com/Garda-Studio/garda-agent-orchestrator/blob/dev/src/README.md) to trace
a command from the CLI to the decision and its recorded evidence.

## Design Philosophy

- Canonical rules live only in `garda-agent-orchestrator/live/docs/agent-rules/*`.
- The selected source-of-truth entrypoint contains the full routing index.
- Additional active agent files can be materialized as redirects or provider bridges, but unused entrypoints are not created by default.
- Provider-native agent profiles bridge back to the same `live/skills/*` contracts.
- The public runtime surface is the generated Node CLI launcher: `bin/garda.js`.
- Existing project docs and legacy agent files are read as input context only.

## Runtime Model

```text
bin/garda.js
  -> when launched from node_modules, delegates to the local workspace/source launcher when available
  -> otherwise loads the compiled runtime bundle dist/src/garda-runtime.js (or staged per-file .node-build/src/**/*.js for tests)
  -> generated from strict TypeScript source in src/bin/garda.ts
  -> loads runtime compiled from strict TypeScript source in src/**/*.ts
  -> runs lifecycle commands, validators, and gates
  -> materializes live/, runtime/, and managed root entrypoints
```

### Runtime Layers

| Layer | Location | Runtime | Role |
|---|---|---|---|
| Public CLI | `bin/garda.js` | Node.js 24+; Node 24 LTS primary, Node 26 in the test matrix | Generated launcher compiled from `src/bin/garda.ts` |
| TypeScript source of truth | `src/**/*.ts` | compile-time only | Strict compiler-enforced runtime source |
| Executed runtime | `dist/src/garda-runtime.js` (one bundle with entry stubs) and `.node-build/src/**/*.js` | Node.js 24+; Node 24 LTS primary, Node 26 in the test matrix | Compiled lifecycle, validator, and gate implementation |
| Live workspace | `live/**` | materialized content | Canonical rules, config, skills, metadata |

## What Is Deployed To Project Root

### Entrypoint Files

| File | Purpose |
|---|---|
| `CLAUDE.md` | Claude Code entrypoint |
| `AGENTS.md` | Shared Codex and Cursor entrypoint |
| `GEMINI.md` | Gemini entrypoint |
| `QWEN.md` | Qwen entrypoint |
| `.github/copilot-instructions.md` | GitHub Copilot entrypoint |
| `.windsurf/rules/rules.md` | Windsurf entrypoint |
| `.junie/guidelines.md` | Junie entrypoint |
| `.antigravity/rules.md` | Antigravity entrypoint |
| `.agents/workflows/start-task.md` | Shared start-task router opened by root entrypoints and provider bridges |
| `TASK.md` | Shared task queue |

One entrypoint is canonical. Additional entrypoints are created only when they were explicitly confirmed as active during agent initialization.

### Provider Bridge Profiles

| File | Purpose |
|---|---|
| `.github/agents/reviewer.md` | Copilot reviewer bridge |
| `.github/agents/{code,db,security,refactor,...}-review.md` | Copilot specialist review bridges |
| `.windsurf/agents/orchestrator.md` | Windsurf orchestrator bridge |
| `.antigravity/agents/orchestrator.md` | Antigravity orchestrator bridge |

### Settings Files

| File | Condition |
|---|---|
| `.claude/settings.local.json` | `ClaudeOrchestratorFullAccess=true` |
| `.qwen/settings.json` | Only when the project already contains this file; managed entries mirror `TASK.md` plus the current canonical entrypoint |
| `.vscode/settings.json` | Always materialized; adds `files.exclude`, `search.exclude`, and `files.watcherExclude` patterns for generated directories |
| Git-resolved `hooks/pre-commit` | `EnforceNoAutoCommit=true`; linked worktrees use their shared Git metadata, and workspace-local `core.hooksPath` is honored |
| `.gitignore` | Managed entries for agent artifacts |

The commit guard installer accepts an ordinary `.git` directory or Git's gitdir
pointer file. It preserves existing user hook content and backups, and makes the
managed hook executable on POSIX. A linked worktree's default hooks are shared
with its main repository; enabling or disabling the guard there affects that
shared hook. Symbolic-link, junction and hard-link hook destinations are rejected.
Custom `core.hooksPath` destinations must stay inside the current workspace or
its Git metadata directory; external destinations fail closed. Dry-run does not
create hook directories, change hook contents or change permissions.

## IDE Responsiveness Hardening

Generated trees (`garda-agent-orchestrator/`, `dist/`, `.node-build/`, `.scripts-build/`, `node_modules/`) can degrade IDE responsiveness when indexed. The installer ships product-level safeguards:

### VS Code Exclude Patterns

Install materializes `.vscode/settings.json` with exclude patterns under `files.exclude`, `search.exclude`, and `files.watcherExclude` for all heavy generated directories. If a project already has a `.vscode/settings.json`, install merges the required patterns without removing existing settings.

### Nested Bundle Duplication Detection

`doctor` detects nested deployed bundles where `garda-agent-orchestrator/garda-agent-orchestrator/` contains another launcher. This condition means one project silently produces two indexed copies of the same codebase. Doctor reports these as `DUPLICATES_FOUND` with remediation guidance.

### Self-Hosted Source Checkout Layout

In a self-hosted checkout the directory structure looks like:

```text
project-root/
├── src/                        # TypeScript source (compile-time)
├── dist/                       # Compiled JS runtime (generated, gitignored)
├── .node-build/                # Node foundation test build (generated, gitignored)
├── .scripts-build/             # Script build output (generated, gitignored)
├── bin/garda.js              # Source CLI launcher (generated, gitignored)
├── node_modules/               # Dependencies (gitignored)
├── garda-agent-orchestrator/ # Deployed bundle (gitignored, materialized by install)
│   ├── live/                   # Canonical rules, config, skills
│   ├── runtime/                # Task events, reviews, rollbacks
│   ├── dist/                   # Bundle compiled runtime
│   └── bin/garda.js          # Bundle CLI launcher
├── .vscode/settings.json       # IDE exclude patterns (tracked)
├── .gitignore                  # Managed ignores (tracked)
└── tests/                      # Test suite
```

All generated directories are both gitignored and excluded from IDE indexing by the shipped `.vscode/settings.json`.

The `wip-task-packages` collector runs only during single or batch task purge.
It includes an inactive task's unlinked `runtime/wip/<task-id>/` directory
when the Active Queue marks the task `DONE` or the exact ID is absent from
all of `TASK.md`. A missing, unreadable or malformed queue preserves WIP.
Ordinary cleanup, GC and daily retention exclude WIP from inventory and limits.

Before split-required decomposition, the authenticated latch route verifies a
retained parent capture without resuspending already restored child files.
Original manifests, patches and payloads remain immutable while unrelated work
stays in place. Retained capture reuse rejects content, index, HEAD, artifact
and timeline drift; an isolated repair commit is not automatic authority to
reuse an older HEAD binding. When no retained capture exists, the route creates
a new capture of current authorized parent WIP. Ordinary capture reuse still
requires a verified suspended or fully restored checkout; new captures retain
preflight scope, containment, source/index/HEAD revalidation and rollback checks.

Tracked WIP path discovery disables rename presentation for both index and
worktree diffs so every source and destination endpoint remains in the authorized
capture scope. Scoped binary patches retain Git's configured presentation;
suspension, rollback and restore preserve both file content and staging state.
An endpoint outside the current preflight scope blocks capture before mutation.

Source-checkout WIP restore finalization runs in the freshly built `dist`
runtime. Its host-local input fingerprint comes from
`.scripts-build/publish-runtime-build-cache.json`; the cache must bind the
SHA-256 of the exact `dist/publish-runtime-manifest.json` bytes. Its versioned
fingerprint payload must authenticate its own digest, match the current Node,
platform, architecture, engine and TypeScript metadata, and declare the complete
current build-input inventory. Every input size and SHA-256 is checked through
the authenticated repository snapshot owner; inventory is reconstructed again
after those reads. Replaying an older cache therefore fails even when published
manifest bytes remain identical. Published manifests contain the portable
runtime file inventory, without host fingerprint
metadata. Finalization also requires a current source checkout, the exact loaded
build root, manifest membership of the finalizer and task-event writer, and
authenticated module hashes. After resolving module hashes, it rechecks retained
path identities, sizes and change/modification times for the manifest, cache,
compiler metadata, build inputs, modules and traversed input directories,
including the absence of optional input roots. Detected content rewrites, file
replacement or late input additions block canonical append and preserve the pending handoff.
Generation changes before canonical event append leave restoration incomplete.

Schema 1 input discovery follows the publish producer's roots and `.cjs`, `.js`,
`.json` and `.ts` extensions, excluding nested `.git` and `node_modules` entries.
Linked or non-regular input paths cannot supply authority. Validation is bounded
to 8,192 input files, 65,536 traversal entries, 64 directory levels, 128 MiB of
input reads, 64 MiB per input and 1 MiB per metadata file. Cache and published
manifest snapshots retain their existing 16 MiB limits.

## What Is Materialized Inside Orchestrator

| Path | Purpose |
|---|---|
| `live/docs/agent-rules/00..90` | Canonical rule set |
| `live/docs/changes/CHANGELOG.md` | Project change log; created once, never overwritten |
| `live/docs/reviews/TEMPLATE.md` | Review template |
| `live/config/review-capabilities.json` | Enabled review types |
| `live/config/paths.json` | Preflight roots and trigger regexes |
| `live/config/token-economy.json` | Token economy settings |
| `live/config/output-filters.json` | Gate output compaction profiles |
| `live/config/skill-packs.json` | Installed built-in domain packs |
| `live/config/skills-index.json` | Compact optional-skill discovery index |
| `live/skills/**` | Review, builder and specialist skills |
| `live/project-discovery.md` | Project context discovered during setup |
| `live/source-inventory.md` | Source inventory |
| `live/USAGE.md` | Generated usage guide |
| `live/version.json` | Deployment metadata |
| `runtime/agent-init-state.json` | Hard onboarding state written by `garda agent-init` |
| `runtime/update-rollbacks/**` | Saved pre-update workspace snapshots for rollback |
| `runtime/bundle-backups/**` | Saved bundle copies created during applied updates |
| `runtime/update-reports/**` | Update and rollback reports |

## SQLite Persistence Boundary

Garda's staged SQLite catalog is workspace-local at
`garda-agent-orchestrator/runtime/catalog/orchestration.sqlite3`. It is a
rebuildable query projection over canonical task, event, review, ledger,
retention, metric, and approved project-memory files. It is not shared between
projects and is not an authority for lifecycle, review, security, or completion
decisions. The driver, source-of-truth matrix, migration, WAL, recovery, backup,
restore, and benchmark contracts are defined in
[`docs/database/sqlite-persistence.md`](database/sqlite-persistence.md).

## Git And EOL Change Classification

`src/core/git-change-classification.ts` is the canonical low-level primitive for
classifying the staged/unstaged bits and untracked entries from one
`git status --porcelain=v1 -z` snapshot. Its
`eol_only_is_dirty_v1` policy keeps LF/CRLF-only changes in effective dirty
scope and records an explicit reason; content, binary, path/metadata, and
unavailable comparisons remain distinct. If Git attributes or
`core.autocrlf` normalize a working-tree representation so Git reports it as
clean, the classifier also reports it as clean. Classification never rewrites
working-tree files or changes Git configuration.

## Task Lifecycle

```text
TODO -> IN_PROGRESS -> IN_REVIEW -> DONE
                     \-> BLOCKED
```

`BLOCKED` is a status of a `TASK.md` row only. The navigator answers `READY` when the
agent goes on, `WAITING_FOR_OPERATOR` when the operator decides first, and `DONE`,
`DECOMPOSED` or `SPLIT_REQUIRED` for a finished or split task. Route builders may still
return the internal status `BLOCKED`, which only means that the step is open;
`resolveNextStepAnswerStatus` turns it into the answered status in one place.

Gate pipeline:

```text
0. next-step before the first gate and after every gate
1. enter-task-mode
2. load-rule-pack (TASK_ENTRY)
3. handshake-diagnostics
4. shell-smoke-preflight
5. classify-change
6. load-rule-pack or bind-rule-pack-to-preflight (POST_PREFLIGHT)
7. implementation
8. compile-gate
9. task-test-validation when the active workflow placement requires it
10. build-review-context for each required review
11. fresh delegated reviewer launch and review-result recording
12. required-reviews-check
13. doc-impact-gate
14. project-memory-impact when enabled
15. completion-gate
16. task-audit-summary
17. DONE reported by next-step
```

Root entrypoints and provider bridges must route task execution through `.agents/workflows/start-task.md`; that file is a thin shared router, not a second workflow source.

Failed reviews re-enter this loop through `next-step`. The agent fixes the
finding, lets the navigator refresh preflight/compile/review-context evidence
as needed, launches a new clean-context delegated reviewer for any invalidated
review lane, records the new verdict, and only then retries
`required-reviews-check`.

### Authenticated remediation review modes

The remediation review boundary has one gate-owned `REUSE | DELTA | FULL`
decision. `REUSE` consumes unchanged authenticated evidence, `DELTA` verifies a
bounded repair against complete prior-scope lineage, and `FULL` re-runs the
exhaustive lane. The first lane review is always `FULL`. A profile must contain
an explicit valid `review_remediation_mode_policy` before `DELTA` is available;
missing legacy policy snapshots remain `FULL`-only. Protected, ambiguous,
oversized, stale, tampered, dependency-invalidated, or periodic-full cases fail
closed to `FULL`.

The immutable task-profile snapshot freezes this policy. Review contexts,
findings validation, receipts, recovery routing, completion, and task audit all
consume the same authenticated execution contract. CLI status/profile output,
stats, and reports expose policy readiness and observed modes, but never make an
independent routing decision.

All gate events are logged to `runtime/task-events/<task-id>.jsonl` with hash-chain integrity.

## Validation Contract

- `tsconfig.build.json` enforces `strict:true` for `src/**/*.ts`.
- `tsconfig.tests.json` enforces `strict:true` for `src/**/*.ts`, `tests/node/**/*.ts`, and `scripts/node-foundation/**/*.ts`.
- `npm run validate:release` is the explicit release proof path: `clean worktree -> build -> embedded bundle parity when present -> regular tests/coverage -> explicit package smoke -> pack/install/invoke -> clean worktree`.

## Runtime cleanup boundaries

Ordinary cleanup/GC no longer collects generic `runtime/tmp` roots or unowned
runtime-root `.tmp`/`.partial` files by age. Canonical task-owned scratch retains
its existing cleanup and task/batch-purge routes. Owner metadata, WIP, task
evidence and shared indexes are preserved.
Legacy candidate mutation requires an explicit contained canonical runtime root
under a bundle with an unshared regular `VERSION` marker. Workspace, bundle and
runtime roots with their own `VERSION` or `TASK.md` role markers are rejected.
Both lexical and real filesystem namespaces are checked independently of the category label.
Ancestral runtime scratch, writer and temporary namespaces remain protected;
nested bundle/runtime roles and aliases cannot reset these boundaries.
Generic scratch, its containing roots and external writer metadata cannot be
removed through category relabeling or internal path aliases.
Containment and retained identities detect observed pathname replacements.
This remains procedural local
coordination with descriptor/path checks, rather than atomic filesystem
publication or a trust anchor against a hostile local process.
