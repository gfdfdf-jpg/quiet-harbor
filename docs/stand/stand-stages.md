# Running the full stand in stages

The complete full stand (every scenario and every common review matrix cell on every stack) is too long for one
workflow run: Linux needs about 44 shards, and Windows, about four times slower, does not fit the 330-minute job limit
even at the shard maximum. A release may instead run the full stand as **four stages by stack group**. Each stage is a
separate `reference-stand.yml` run with its own verdict.

## Stages

| Stage | Stacks | Also runs |
| --- | --- | --- |
| `jvm` | spring-maven, java-gradle, kotlin-gradle, scala, polyglot-maven-ts, unknown-quartz | |
| `js-ts` | node, vite-playwright, pnpm-nx | every stack-neutral scenario |
| `python-go-rust` | python, go, rust, polyglot-python-go, cmake, swift | |
| `dotnet-php-ruby` | dotnet, php-phpunit, php-laravel, ruby, elixir, dart | |

Every stack in `tests/fixtures/stacks/catalog.json` is in exactly one stage (`STAND_STAGES` in
`tests/node/synthetic/engine/walk-plan.ts`; a unit test refuses a missing or repeated stack). Stacks outside the four
named families join the nearest one: C/C++ and Swift run with the native Go/Rust toolchains, Elixir and Dart with the dynamic
languages, and the unknown stack with JVM. A scenario belongs to a stack when its fixture is that
stack's catalogued fixture (generic or adapter mode), so an adapter case and its generic peer always share a stage.

Stack-neutral scenarios (the default TypeScript fixture, the legacy Node fixture and field cases built on them, about
a fifth of the full navigator steps) are not cheap, so they run once, in `js-ts`, not in every stage.

The `stage` input defaults to `all`, the unstaged complete stand, which keeps today's behaviour. A stage only splits
the **full** level; `sweep`, `--only` and disturbance selections refuse a stage.

## What a stage runs

- The navigator walk with only the stage's scenarios, packed into the stage's shards by the same planner.
- The common review matrix with only the stage's stacks' cells (`review-matrix.cjs --stage`). A stage's matrix catalog
  hash differs from every other stage and from `all`, so partial evidence from different stages never merges.
- Shard 1 still runs the shared contract, unit and policy-reuse checks, so every stage's verdict stands on its own.
- The merge judges the stage like a selection of scenarios: navigator correctness, adapter parity, review contracts,
  review economy, work budgets and the property trace for the stage's scenarios. The run identity records the stage.

Route coverage ("every source route reached or explained") is a property of the union of all scenarios. A stage cannot
judge it, so it records the coverage but does not fail on routes that other stages reach. Only an `all` run judges
the coverage union. A release that certifies route coverage keeps one `all` run on Linux (about 44 shards), or reads the
four stages' `walk/navigator-walk.json` coverage reports together. The stages alone do not certify it.

## How a release runs the stages

1. Pick one commit (the prepared ref) and one seed. Use the same provider and review selection for every stage.
2. Dispatch each stage with the same `seed`, `provider` and `level=full`. Use one OS per dispatch, so each run's
   verdict names one OS and one stage. Windows stages run one at a time.
3. Runs on one ref share the workflow's concurrency group: a run waits for the previous one, and GitHub keeps only one
   waiting run, so a third dispatch cancels the run that is still waiting. Dispatch the next stage only after the
   previous run has started.
4. The full stand is **green when every stage is green** on the same commit and seed, for each OS. A red stage is
   fixed and rerun as a whole stage on the fixed commit. Because the commit then changes, every other stage is rerun on
   it as well. `only_shard` stays a diagnostic and never certifies a stage.

```bash
for stage in jvm js-ts python-go-rust dotnet-php-ruby; do
  gh workflow run reference-stand.yml --repo OWNER/TEST_REPO --ref PREPARED_REF \
    -f level=full -f os=linux -f stage="$stage" -f linux_shards=SHARDS -f windows_shards=16 -f seed=1785881697 \
    -f linux_review_stacks=all -f windows_review_stacks=all -f provider=Codex -f suite=all
  # wait until this run has started before dispatching the next stage
done
```

For Windows, use `-f os=windows -f windows_shards=SHARDS` and dispatch the next stage after the previous run finishes.

## Shard counts

The planner estimates navigator steps per scenario. The common review matrix has 188 cells per stack (191 for
spring-maven and polyglot-maven-ts). Estimated work per stage with `review_stacks=all`:

| Stage | Scenarios | Estimated steps | Matrix cells |
| --- | --- | --- | --- |
| `jvm` | 455 | 40,646 | 1,134 |
| `js-ts` | 542 | 45,380 | 564 |
| `python-go-rust` | 414 | 36,852 | 1,128 |
| `dotnet-php-ruby` | 414 | 36,852 | 1,128 |
| `all` | 1,825 | 159,730 | 3,954 |

Starting points, scaled from the 40-shard Linux run with about 20% margin. They assume a matrix cell costs about as
much as an ordinary 60-step walk: Linux 14 / 11 / 14 / 14 shards and Windows 56 / 44 / 56 / 56 shards (`jvm`,
`js-ts`, `python-go-rust`, `dotnet-php-ruby`). Adjust from each stage's measured shard durations.
