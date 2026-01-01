# Garda 2.0 Acceptance Contract

Contract revision: 5.

This document defines the finite 2.0 scope and the evidence needed to release it.
It does not declare a release candidate accepted. The source version is an
unreleased 2.0 release candidate, named by `VERSION` and `package.json`. No accepted
candidate, package digest, GA date or completed RC period is recorded here. A
completed task or a green selected test cannot substitute for the release criteria
below. Work that is split or handed over keeps the obligations it started with.

## Support and Verification

Garda remains provider- and stack-neutral. The generic path uses `AGENTS.md`,
`next-step`, configurable validation commands and stack-neutral discovery. It
supports any provider and stack that can follow that contract. An absent native
adapter, framework pack or separately verified combination does not remove that
generic support. Prefer the generic path over additional provider special cases.

"Verified" applies only to the concrete client/version/surface, stack, OS,
runtime, artifact and scenario actually exercised end to end. Registry presence,
generated instructions, fixture reviews and a passing helper test do not prove
actual client loading. CLI, IDE and desktop surfaces require separate records.
Other combinations remain **supported through the generic path; not separately
verified**. A capability that a particular client cannot expose must be reported
as unavailable in that scenario, with the generic workflow requirement retained.

The 2.0 runtime policy is Node 24 or newer. Qualification must cover Node 24 and
Node 26 and the release platforms Windows, Linux and macOS. Select and record
actual client/stack combinations within that matrix; do not imply an exhaustive
Cartesian product of all providers and languages. Changes to runtime support
need an explicit contract revision, migration guidance and matching evidence.

### Recorded Supporting Observations

| Client / stack | OS / runtime | Actual evidence | Limit |
|---|---|---|---|
| Codex, desktop delegation surface; Garda TypeScript source checkout and Markdown task | Windows, Node 24.22.1 | A real documentation task completed the lifecycle, five independent reviews, scoped checks and native source acceptance at `33db8b0f2aab2eae5f43314cb19444229b987df1` | Verified source-task scenario; client version was not captured. This is not packaged 2.0 or another client's acceptance. |
| Fixture-driven friction baseline | Windows and WSL2, original baseline runtime context | Baseline source `43de14dd11e4f820ce2b7b1a929ab5fff20addd6`; accepted driver source `bd4d751cee4d020889ae69e0450d6903dc736bae` | Fixture reviewer responses and partial stack coverage are measurement inputs, not native client or final Linux/macOS qualification. |
| Runtime-policy checks | Windows, Node 24; additional targeted Node 26.12.1 execution | Accepted source `b4260a9957ebbafd7dfb535738ed0f472bb1f5fa` | The initial Node 26 run had one failure; its corrected exact case passed. No fresh aggregate Node 26 or provider E2E PASS is asserted. |

The **2.0 exact-candidate verified matrix is currently empty**. Append only real
observations with their original commit and scope. Release qualification must
record exact client versions, surfaces, stack/toolchain versions, OS versions,
Node versions, package digest, scenarios, results and retained evidence locations.
Windows, WSL2 or a simulated fixture cannot silently satisfy an unavailable
native platform obligation. Failed, skipped and unavailable rows remain visible.

## Release Areas and Obligations

An area is complete when its obligation is met and the criteria that apply to it
have current evidence. The presence of an implementation is not that evidence.

| Area | Obligation |
|---|---|
| Release contract | A reproducible baseline, the Node policy, manual-workflow documentation, a complete test assignment and this scope and support contract. |
| Secure execution and complete observation | Explicit execution trust, visible declared scope, trigger coverage, complete or unknown state and local HTTP boundaries. Negative paths cannot execute untrusted candidates, hide planned source or authorize mutation from unknown state. |
| Dependable lifecycle recovery | State, transition and execution identity contracts, crash-tail recovery, review and WIP preservation and mandatory invariant sequences. Interruptions have a safe resumable outcome; stale owners and evidence gain no authority. |
| Simpler normal work | Mechanical commands, actionable navigation, conservative advice, report-format guidance, audited deferral and CLI/UI setting parity. Reach the friction-fixture target without hiding review or recovery cost or weakening authority. |
| Bounded runtime cost and storage | Complete snapshot and cache inputs, cleanup integrated with the commands that produce the artifacts, measured budgets and bounded ownership simplification. Preserve evidence and user data and invalidate changed trust inputs. |
| Installation and migration | One provider registry and channel contract, preserved user content and a versioned exact-package 1.4.4-to-2.0 transition matrix. Verify actual instruction, skill and profile loading for selected client surfaces and label other generic combinations honestly. |
| Product surfaces and guidance | Stable help, JSON, error and exit contracts, a guarded update UI, local value reporting, a usable, accessible and localized UI and request ownership. Shipped guidance must support install, inspect, recovery, update and closeout. |
| Qualification and freeze | An exact-candidate evidence bundle, real toolchain, client and platform acceptance, RC operation and the maintenance handoff. No missing external obligation becomes PASS. |
| Operator-only acceptance | Actual CodeQL and security coverage, native client skill loading and secret-scanner canaries. Prepare the exact repository, client, check and evidence requests early. Unmet obligations stay blocking. |

The optional doctor selftest is a design only. The [design](doctor-selftest-design.md)
records command-specific probes and real safety prerequisites; it supplies no
implemented command or passing selftest evidence.

Launcher trust qualification retains two separate proofs. Commit
`e3d24aec8f998cbe87519bce8fdb4847cd6f4965` establishes the policy and its Windows
assertion-based RED/GREEN evidence. The offline pack/install and compiled
published-runtime cases exercise real help/version, hostile
cwd/ancestor/bundle and target-root selection, explicit known source and
materialized bundle CLI paths, and no-delegate continuation. Their retained
execution output must bind the actual package digest, working-tree or supplied
candidate origin, checkout reference and local OS/Node version. Windows skips are
not cross-platform results. These proofs do not qualify the final 2.0 candidate.

### Explicit Optional and Parked Dispositions

| Work | 2.0 decision | Evidence / re-entry condition |
|---|---|---|
| Telemetry form | Include local gate-catch/value reporting from existing task evidence. Exclude a hosted collection service and external telemetry backend from the frozen 2.0 promise. | Keep local reporting useful offline; no automatic upload. A later external service needs its own privacy, operational and operator decision. |
| UI redesign | Include the bounded visual/usability work, including language-switch stability. No new frontend framework, runtime dependency or behavior/API rewrite. | Operator approval of the concrete design note/mockups precedes full rollout. Preserve keyboard/focus/contrast, RTL, reduced motion and offline assets; finish before RC freeze. |
| Full task and backup erasure, bulk deletion | Parked outside the 2.0 feature promise. | They require their own accepted ownership and recovery contracts. Existing retention/archive behavior must be documented without claiming complete erasure. This does not defer the required safe cleanup of artifacts that Garda itself produces. |
| Manifest and consumer migration | Parked outside the 2.0 rewrite scope. | Do not revive it while the operator holds it. Required effective-setting and CLI/UI parity remain part of release acceptance. |
| Windows ACL cache and report refresh rework | Conditional, currently parked. | Re-enter only for a measured remaining defect. Record fixture sizes, cold/warm/invalidated/concurrent latency and trust invalidation; no blanket async/SQLite rewrite. |
| All-framework skill packs and automatic provider expansion | Excluded as an exhaustive feature campaign. | The 2.0 scope covers the built-in packs and packs for actually E2E-verified stacks; generic support remains available to other stacks/providers. Registry entries alone do not create verified integration claims. |

These are scope dispositions, not completed work. A confirmed release-critical defect found in parked work
still blocks release at its authoritative consumer; it cannot be hidden by the
exclusion, a follow-up task or an operator-deferral mechanism.

## Checkable Release Criteria

All criteria are **OPEN for the 2.0 candidate** until their own exact evidence is
recorded. This contract establishes the checks; it does not mark them passed.

| ID | Required result and evidence | Blocking condition |
|---|---|---|
| RC-01 Correctness and authority | Resolve at the authoritative consumers: launcher trust, declared source visibility and complete/unknown lifecycle/discovery. Retain negative execution/scope/destructive-authority tests and triage every confirmed critical finding. | Any confirmed untrusted execution, lost required scope, data loss or authority from unknown state; a deferral cannot hide it. |
| RC-02 Lifecycle | Repeat normal completion, failed review/remediation, genuine restart, split/WIP preservation, cancellation, hold, reopen, interrupted mutation, owner replacement and post-cleanup recovery. Include concurrent invocations, timeouts and termination through public boundaries. | Missing sequence proof, lost WIP/valid RED, stale-owner authority or a nonterminal state without a safe next action. |
| RC-03 Test completeness | Inventory every discovered test and assign it to an executed check or explicit justified exclusion. The final candidate's required aggregate suite, lint/typecheck, packaging and security checks must pass with real case/job counts and retained output. | Unassigned tests, skipped mandatory items, incomplete platform results, timeout or failure. Routine development tasks continue to use justified task-scoped tests; this document authorizes no whole-suite or cloud run. |
| RC-04 Platforms and clients | Native qualification on Windows, Linux and macOS with Node 24/26, and real instruction/skill/profile loading on every specifically verified/advertised client surface. Record actual versions and the chosen stack combinations. | Unfulfilled selected native/client obligations, substituted host/fixture results or claims exceeding their evidence. Keep generic support distinct from individually verified surfaces. |
| RC-05 Migration | The exact packaged 1.4.4-to-2.0 matrix passes: fresh install, initialized/active/failed-review/split/reopened/completed states, custom profiles/skills/catalog, user instructions, linked worktrees, legacy hooks and modified managed files. Preserve user bytes and evidence identity; inject interruption at durable boundaries and prove safe retry. Installed/source behavior agrees where promised. | Data loss, nonconvergent recovery, forged migrated evidence or a downgrade lacking either a tested reverse transition or safe refusal before partial replacement. |
| RC-06 Distribution | Verify release/version parity, package allowlist/checksums, clean install, offline/proxy/timeout failures, trusted update provenance and consistent channel identity. Preserve the releasable tarball, SBOM and provenance beyond temporary CI retention. | Wrong/missing bytes, unsupported channel/downgrade behavior, missing integrity or expired sole copies. No production tag is moved for a test. |
| RC-07 Usability | Repeat the friction fixtures: at most 15 commands before first review for the intended small task, and separately report total completion, review handoffs/recovery, wall time, resets and dead ends. Help/parser options agree; JSON/error/exit contracts are stable; UI settings survive reload and stale requests cannot act on another task. | Hidden costs, unexplained reset/dead end, misleading help or stale cross-task actions. Suggestions cannot silently lower authority. |
| RC-08 Resilience | The local server survives corrupt or temporarily unavailable runtime data. Bound corrupt JSON, permission failures, full disk and process interruption. Cleanup preserves foreign artifacts and required recovery evidence. Retain failed-cleanup and crash-tail scenarios. | Process-wide failure from a bounded request, destructive action from incomplete observation, foreign deletion or lost recovery proof. |
| RC-09 Performance and storage | Record fixture sizes, workload duration, hardware/OS/runtime context, cold/warm/invalidated budgets, complete cache invalidation and bounded diagnostic growth during real producer use. Compare them with the friction and cost baselines. | Missing contextual budgets, unbounded growth or stale trust reused after inputs change. No invented universal millisecond target or arbitrary zero-cycle/file-size rewrite. |
| RC-10 Release-candidate operation | Run a **2–4 week RC period**, with at least **14 elapsed days and 30 representative real tasks** across the chosen stacks; target 28 days for broader observation. Tasks in real projects count when version, scope and results are recorded. Include deliberate failure, remediation, restart, interruption, WIP and recovery scenarios. Retain dates, scenario counts, defects and resolutions. | Fewer than 14 days or 30 real tasks, missing recovery scenarios or untriaged release-critical defects. Time alone is not proof of correctness; disclose any observation beyond the four-week target. |
| RC-11 Documentation and support | Install/recovery/update/rollback guidance matches the shipped behavior. Manual CI responsibilities, exact compatibility evidence, feasible security-reporting promises, the fixed 1.x horizon and maintenance handoff are agreed and current. | Contradictory guidance, an unagreed support end date or an infeasible security commitment. No inherited receipt proves a later candidate. |
| RC-12 Feature freeze | Freeze after the product surfaces are complete; admit only defect/acceptance fixes and documentation corrections, with affected evidence invalidated and rerun on the changed candidate. | New provider/framework campaigns, redesign ideas or unexplained scope growth entering the RC. |

### Manual Execution and Evidence Freshness

Repository CI, security and SBOM workflows use explicitly authorized
`workflow_dispatch`. This contract starts no run. Follow [manual CI
selection](manual-ci.md): exact project/repository, commit, checks, platform and
runtime; check shared allowance and expected consumption before any separately
authorized hosted run. After failure, inspect its logs and select only the failed
job/platform/runtime. A fixed commit needs its own selected run; retrying the old
run never validates the fix. No push, PR, tag or schedule is permission to run CI.

A changed candidate invalidates the evidence affected by that change. Retain the
prior result under its original identity; record a dependency-based explanation
for any evidence retained as unaffected. Never relabel source-checkout, fixture,
skipped, historical, foreign-platform or old-package results as current success.

## Finite 1.x Maintenance Policy

The support draft is **six calendar months after the first stable 2.0 GA** for
security and critical correctness/data-loss fixes on `release/1.x`; no new
features or indefinite parallel maintenance. The exact UTC GA date and resulting
end date must be agreed and recorded before release. For an invalid
month-end day, use the last day of the target month. Missing agreement blocks
RC-11; it does not create an open-ended support promise.

Maintenance releases use one validated non-range dist-tag, `v1-latest`,
separate from stable `latest` and prerelease `next`. Do not use semver-range
`1.x` as an npm tag. Before release, reconcile SECURITY.md and release guidance with
the final dates and feasible acknowledgement/mitigation promises. Until 2.0 GA,
the current published security policy remains in force. This draft creates no
branch, moves no tag and authorizes no publication. After the fixed horizon,
1.x users receive migration guidance to the maintained 2.x line.

## Evidence Bundle and Handoff

The final release-owned index must record at least:

- Contract revision; candidate source commit, package version, tarball name and
  digest; contents-manifest digest; effective configuration/schema versions.
- Client/version/surface, stack/toolchain, native OS and Node matrix, with scenario
  IDs and explicit passed/failed/skipped/unavailable results and exclusions.
- Discovered test inventory and complete assignment; exact commands, job/run
  identities where relevant, counts, timestamps, outputs/digests and source/package
  bindings. A zero-item or skipped mandatory check is not PASS.
- Criterion RC-01 through RC-12 dispositions, evidence locations/digests,
  unresolved findings, explicit exceptions and the responsible follow-up owner.
- Migration starting/target states, preserved bytes and recovery points;
  fault/sequence, rollback and safe-refusal results; performance/storage fixtures
  and contextual budgets; RC dates, at least 30 real-task records and defect triage.
- Support GA/end dates and agreement; security-reporting owner and escalation;
  install/update/recovery/rollback runbooks; durable tarball/SBOM/provenance archive
  locations; exact manual maintenance/check responsibilities and remaining risks.

The release owner keeps the detached final index, intended at
`docs/releases/2.0.0/acceptance.json`, and its durable referenced artifacts. Produce
the index after packing; do not insert a tarball's own digest into that tarball.
A tracked bookkeeping copy must identify the actual candidate commit, separately
from its own commit. Validate and release the frozen candidate from its matching
clean checkout; a later bookkeeping HEAD inherits no candidate PASS.

While the release is open, keep the observed matrix rows, exact source references
and unresolved requirements in this document current, and mark an area open or
blocked until its real acceptance exists. Prepare operator-only and unavailable
native, browser or account evidence requests early, specifying the exact client,
repository, version, check and the result needed, without spending cloud minutes.

Release requires the complete bundle, rehearsal and maintenance handoff, not merely
the presence of this index. A local commit authorizes neither publishing nor
release approval.
