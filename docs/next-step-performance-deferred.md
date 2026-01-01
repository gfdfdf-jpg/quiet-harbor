# Next-step read sharing and deferred optimizations

This document describes what one `next-step` invocation may share, the remaining
fallback cases and the one deferred optimization. Within an invocation, consumers
may share one checked observation, provided the final dependency check rejects
changed inputs before output and effects. Quality derivations are recomputed from
checked inputs in each invocation. Gate-owned closed-cycle outcomes have the
separate navigation boundary described below. Cross-call reuse always requires
current byte and identity validation: a pathname, file metadata or serialized
arguments alone are not proof.

## Checked invocation observations

Read-only navigation shares scope path and byte observations, equivalent Git
reads and separate ACL evidence for each inspected object. Retained timeline and
review owners participate in the final dependency check even after their nested
snapshot closes. Each invocation starts fresh; metadata is not a cross-call cache.
Standalone gates retain their existing read paths.

On Windows, an owned immediate file read can acquire its directory/file ACL pair
in one native listing of a bounded leaf directory. Public lazy snapshot callbacks
and independent object readers retain their original acquisition points. Each consumed object still
has its own path/identity observation, exact ACL record bytes, write-authority
verdict and final comparison. A batch is usable only with complete named records,
zero native failures, stable object identities and unchanged directory membership.
Large directories, links, non-ASCII paths and unsupported output use the individual
reader. Final reads remain individual at each validator's original position:
grouping them could miss a mutation by an intervening dependency callback.
Only the requested pair is retained: other listed files never become memoized ACL
authority. Existing observations cannot be replaced by a later pair acquisition.
No ACL observation survives an invocation.

Navigation can obtain small Git blob headers and contents in one bounded
`cat-file --batch` response instead of a size query followed by a content query.
Only complete, matching blob records within the 1 MiB probe limit are evidence;
accepted responses retain the native final repeat and process-input binding.
An incomplete, oversized or unavailable optional probe is discarded before the
original size-first bounded reader supplies the result. Standalone classification
retains that original reader. The optimization does not omit Git, index, content,
permission or final-currentness checks.

The observation does not span the executing resolver of `--execute-effects`.
A native work-in-progress regression has a required Git clean filter that keeps the
first line and a smudge filter that appends a random UUID. Predicting checkout
bytes with `cat-file --filters` invokes smudge once, then checkout invokes it again,
so an exact-write check would reject the valid operation and add a filter
invocation. Capturing arbitrary post-checkout bytes instead can bless a foreign
second-line write hidden by clean. Plan verification and live action checks
therefore stay in place for effects. An `executeNextStepEffects` regression proves
one smudge, successful capture of the work in progress and the subsequent
decomposition transition. Extending the observation across
those effects requires an exact producer protocol that handles this scenario.

## Invocation review derivations

Quality evidence, validation phases and obligations, task-mode evidence, dirty
baseline normalization, review scope, lane bindings and context contracts
share private immutable nodes within the checked read invocation. Full semantic
inputs select separate lane, strict/soft and active/retained-completed contracts;
mutable public copies cannot change retained evidence. Descriptor-only keys leave
opaque caller objects on their original computation path. The preflight facade
still executes its existing per-consumer registry synchronization and checks.

Skill entrypoint/reference selection and DELTA baseline reads retain their native
path, bounded-reader and authentication checks. Observation dependencies cover consumed
bytes, kinds and missing paths through the final check. Native realpath and the
raw stat fields used by workspace authentication remain distinct from completed
filesystem identities. Large native readers keep their original byte acceptance:
above the 128 MiB retained-content bound, a native read is compared with the observed
digest; this exceptional compatibility path performs two physical reads. Strict
skill readers likewise retain their original no-follow/nonblocking descriptor
capture and compare it with the shared content observation. Neither path claims
that distinct capture contracts have been replaced by a weaker common reader.

## Remediation authority on verified invocation input

The invocation retains an immutable verified view used by remediation authority without
observer replay. Complete safe options plus the current timeline digest select
an isolated authority result; authenticated appends cannot reuse the prior head.

Only an active invocation observation suppresses the duplicate snapshot freshness
checks. The retained owner performs its original live validation at invocation exit,
and the explicit append precondition remains live. Outside that observation the
existing callback checks remain. Current receipt, context, report and classification
inputs retain their native checks and final byte/path dependencies. Initial-full
contracts keep their original no-timeline path. No cross-call verification is cached.

## Gate-owned closed-cycle outcomes

Native gates authenticate review evidence before publishing a navigation summary.
Only an authenticated restart with matching task, event and status bindings can
close earlier attempts. Navigation checks the summary's current authority and
continues authenticating open-cycle evidence and every older artifact explicitly
referenced by a current rule. Missing or invalid acceleration follows the native
path; it is not evidence of success.

Completion and explicit audit still validate the full closed archive. Historical
Markdown used by the current quality-checklist cadence rule also remains a live
input when old events lack signed cadence admissions. Inferring a pass from an
unsigned event status alone would miss a FAILED verdict in its referenced report.
The existing bounded legacy cadence window is retained.

## Navigation and report projections

Navigation retains the authenticated evidence and status/blocker reducers it
consumes. Report-only formatting is lazy within the checked invocation; it cannot
escape its owner. Current terminal materializations can use an authenticated
projection bound to the closeout JSON, Markdown, final report, ledger bytes and
complete renderer code/runtime identity. Every current file is still checked.
Missing or invalid acceleration follows the native validation path.

A concrete fallback remains when an existing materialized report has neither a
usable projection nor its ledger. Adding an otherwise unused property to the
closeout JSON leaves renderer output unchanged, but the native exact-current-summary
comparison rejects the altered JSON. That exact comparison and its history work
remain on this fallback. Tasks without a materialized result retain their existing
terminal behavior.

## Verified timeline queries

Navigation builds a deeply frozen index while verifying its timeline. Consumers
share ordered records and event-type selectors within that invocation instead of
re-reading JSONL or copying every event. Full integrity verification and the final
dependency check remain mandatory. Public APIs that promise mutable records keep
that contract; consumers copy only the records they need to modify.

Quality derivations are not persisted between calls: validating a stored result
costs more than deriving it again from the checked observations.

## Deferred: cross-call incremental timeline verification

Within a call, the integrity result and validated event set share the authenticated
timeline snapshot. Freshness checks are consolidated only under the active invocation
observation; standalone observer delivery retains its callback-time checks and event ordering.

Across calls, retain full payload capture, parsing and integrity verification.
A prefix checkpoint plus file size/mtime or inode does not prove the prefix is
unchanged. Re-hashing the full prefix preserves detection but still costs O(N).
A safe future design needs a trusted append-only authority outside the mutable
workspace, bound to exact prefix bytes, task identity, schema and writer identity,
with authenticated revocation for replacement, truncation and migration. The
reader must reject or fully reverify on unavailable authority, any prefix/path
change, restored metadata, schema changes and checkpoint replay. An untrusted
sidecar or a record signed only from its own claims is insufficient. This design
is deferred; no cross-call checkpoint is used.
