import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    applyTaskRequiredReviewDeclaration,
    assertTaskRequiredReviewSelection,
    mergeTaskRequiredReviewDeclarations,
    resolveTaskPlanRequiredReviewDeclaration,
    resolveTaskRequiredReviewDeclaration,
    isAutomaticFollowUpLane,
    restrictAutomaticFollowUpReviews,
    TaskRequiredReviewUnavailableError,
    TaskRequiredReviewSelectionError
} from '../../../../src/gates/preflight/classify-change-task-required-reviews';
import {
    isConfirmedReviewFollowUpTask,
    isConfirmedReviewFollowUpTaskSnapshot,
    resolveReviewFollowUpTaskClosurePolicy
} from '../../../../src/core/review-follow-up-task-closure-policy';
import { getDefaultReviewCapabilities } from '../../../../src/core/review-capabilities';
import { failClosedReviewFollowUpTaskClosurePolicy } from '../../../../src/core/review-follow-up-task-closure-policy';
import { isReviewFollowUpTaskMaterializationConfirmed } from '../../../../src/gates/review/review-findings-disposition-evidence';
import { getReviewFindingsDispositionArtifactSnapshotPath } from '../../../../src/gates/review/review-findings-disposition-artifact';
import { REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE } from '../../../../src/gates/review/review-findings-follow-up-tasks';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeReviewFollowUpMaterializationArtifact } from '../../cli/commands/gate-test-helpers';

describe('task required-review declaration', () => {
    it('unions legacy semicolon-delimited Reviews with Required reviews instead of overriding either', () => {
        const declaration = resolveTaskRequiredReviewDeclaration({
            taskId: 'T-006-3',
            notes: 'Depends on: T-006-2; Reviews: security, api; Lane: B:application. Required reviews: code, security, test.',
            reviewCapabilities: getDefaultReviewCapabilities()
        });
        assert.deepEqual(declaration?.applied_reviews, ['security', 'api', 'code', 'test']);
        const reversed = resolveTaskRequiredReviewDeclaration({
            taskId: 'T-006-3', notes: 'Required reviews: code, test.\nReviews: security, api.',
            reviewCapabilities: getDefaultReviewCapabilities()
        });
        assert.deepEqual(reversed?.applied_reviews, ['code', 'test', 'security', 'api']);
        assert.deepEqual(resolveTaskRequiredReviewDeclaration({
            taskId: 'T-compact', notes: 'Depends:T-1;Reviews:api;Lane:B',
            reviewCapabilities: getDefaultReviewCapabilities()
        })?.applied_reviews, ['api']);
    });

    it('reads the singular form and a plain sentence that names the lanes', () => {
        const declared = (notes: string) => resolveTaskRequiredReviewDeclaration({
            taskId: 'T-1', notes, reviewCapabilities: getDefaultReviewCapabilities()
        })?.applied_reviews ?? null;
        assert.deepEqual(declared('Required review: api.'), ['api']);
        assert.deepEqual(declared('Scope: import. API review required.'), ['api']);
        assert.deepEqual(declared('Depends on: T-2; Security review is required; Lane: app.'), ['security']);
        assert.deepEqual(declared('API, db and performance reviews are required'), ['api', 'db', 'performance']);
        assert.deepEqual(declared('API review required. Security review required. Reviews: test.'), ['api', 'security', 'test']);
        for (const notes of [
            'Do not set Required reviews: api.', 'No required reviews: field is expected.',
            'No API review required.', 'API review required by T-2 is complete.', 'API review not required.', 'Is an API review required?',
            'Manual API review required.', 'Refactor the API contract and check performance.', 'Legal review required.'
        ]) {
            assert.equal(declared(notes), null, notes);
        }
        assert.deepEqual(declared('Required review: api. Required reviews: code.'), ['api', 'code']);
        assert.throws(() => declared('Required review: ux.'), /invalid TASK.md required-review declaration/u);
        assert.throws(() => resolveTaskRequiredReviewDeclaration({
            taskId: 'T-1', notes: 'API review required.', reviewCapabilities: { ...getDefaultReviewCapabilities(), api: false }
        }), /Do not remove or narrow task review requirements/u);
    });

    it('combines repeated declarations and skips a reason in brackets', () => {
        const declared = (notes: string) => resolveTaskRequiredReviewDeclaration({
            taskId: 'T-1', notes, reviewCapabilities: getDefaultReviewCapabilities()
        })?.applied_reviews ?? null;
        assert.deepEqual(declared('Reviews: api. Reviews: code.'), ['api', 'code']);
        assert.deepEqual(declared('Required reviews: code. Required reviews: api.'), ['code', 'api']);
        assert.deepEqual(declared('Required reviews: api, db. Required reviews: api.'), ['api', 'db']);
        assert.deepEqual(declared('Required reviews: api (the report reads this export; see v1.2, part 3). Lane: app.'), ['api']);
        assert.deepEqual(declared('Required reviews: api (public export), db (new index), test.'), ['api', 'db', 'test']);
        assert.deepEqual(declared('Test-first: expected-red. Required reviews: api (response schema), security (session expiry).'),
            ['api', 'security']);
        assert.deepEqual(declared('Required reviews: api (example; Security review required. Only for v2).'), ['api']);
        for (const notes of ['Required reviews: a(example)pi.', 'Required reviews: api because of the export.', 'Required reviews: api (open reason.',
            'Required reviews: (api).', 'Required reviews: code. Required reviews: ux (reason).']) {
            assert.throws(() => declared(notes), /invalid TASK.md required-review declaration/u, notes);
        }
    });

    it('cannot bypass disabled API review by narrowing or omitting the canonical marker', () => {
        for (const suffix of ['', ' Required reviews: code, security, test.']) {
            assert.throws(() => resolveTaskRequiredReviewDeclaration({
                taskId: 'T-006-3',
                notes: 'Depends on: T-006-2; Reviews: security, api; Lane: B:application.' + suffix,
                reviewCapabilities: { ...getDefaultReviewCapabilities(), api: false }
            }), /Do not remove or narrow task review requirements/u);
        }
    });

    it('fails closed for malformed or unknown legacy declarations', () => {
        for (const notes of ['Reviews: ; Lane: app.', 'Reviews: code, code.', 'Reviews: ux.']) {
            assert.throws(() => resolveTaskRequiredReviewDeclaration({
                taskId: 'T-bad', notes, reviewCapabilities: getDefaultReviewCapabilities()
            }), /invalid TASK.md required-review declaration/u);
        }
        assert.equal(resolveTaskRequiredReviewDeclaration({
            taskId: 'T-prose', notes: 'The prior reviews were accepted. See reviews: in the documentation.',
            reviewCapabilities: getDefaultReviewCapabilities()
        }), null);
    });

    it('applies an exact task-owned review declaration', () => {
        const declaration = resolveTaskRequiredReviewDeclaration({
            taskId: 'T-979-33-3',
            notes: 'Scope: guarded UI flow. Required reviews: code, api, test. Parent guard preserved.',
            reviewCapabilities: getDefaultReviewCapabilities()
        });
        const requiredReviews = { code: false, api: false, test: false };

        assert.ok(declaration);
        applyTaskRequiredReviewDeclaration(requiredReviews, declaration, () => true);

        assert.deepEqual(declaration, {
            source: 'task_queue_notes',
            declared_reviews: ['code', 'api', 'test'],
            applied_reviews: ['code', 'api', 'test']
        });
        assert.deepEqual(requiredReviews, { code: true, api: true, test: true });
    });

    it('accepts recorded empty scope and still detects missing or newly declared lanes', () => {
        const notes = 'Required reviews: code, test.';
        const declaration = resolveTaskRequiredReviewDeclaration({
            taskId: 'T-1', notes, reviewCapabilities: getDefaultReviewCapabilities()
        });
        assert.ok(declaration);
        const requiredReviews = { code: false, test: false };
        applyTaskRequiredReviewDeclaration(requiredReviews, declaration, lane => lane === 'code');
        const preflight = { task_required_review_declaration: declaration };

        assert.deepEqual(requiredReviews, { code: true, test: false });
        assert.doesNotThrow(() => assertTaskRequiredReviewSelection('T-1', notes, requiredReviews, preflight));
        assert.throws(() => assertTaskRequiredReviewSelection('T-1', notes, { test: false }, preflight),
            (error: unknown) => error instanceof TaskRequiredReviewSelectionError && /reviews: code\./u.test(error.message));
        assert.throws(() => assertTaskRequiredReviewSelection('T-1', notes, { code: true }, preflight),
            (error: unknown) => error instanceof TaskRequiredReviewSelectionError && /reviews: test\./u.test(error.message));
        assert.throws(() => assertTaskRequiredReviewSelection('T-1', 'Required reviews: code, test, api.', requiredReviews, preflight),
            (error: unknown) => error instanceof TaskRequiredReviewSelectionError && /reviews: api\./u.test(error.message));
    });

    it('never lowers a lane already required by the classifier, profile or safety floor', () => {
        const declaration = resolveTaskRequiredReviewDeclaration({
            taskId: 'T-1', notes: 'Required reviews: code, test.', reviewCapabilities: getDefaultReviewCapabilities()
        });
        assert.ok(declaration);
        const requiredReviews = { code: true, test: true };
        applyTaskRequiredReviewDeclaration(requiredReviews, declaration, () => false);

        assert.deepEqual(requiredReviews, { code: true, test: true });
        assert.deepEqual(declaration.applied_reviews, ['code', 'test']);
        assert.equal(declaration.skipped_empty_scope_reviews, undefined);
    });

    it('ignores incidental prose that is not an explicit declaration sentence', () => {
        assert.equal(resolveTaskRequiredReviewDeclaration({
            taskId: 'T-1',
            notes: 'No required reviews are declared for this documentation note.',
            reviewCapabilities: getDefaultReviewCapabilities()
        }), null);
    });

    it('fails closed with an exact reason for unknown, duplicate, and malformed lanes', () => {
        const capabilities = getDefaultReviewCapabilities();
        assert.throws(
            () => resolveTaskRequiredReviewDeclaration({
                taskId: 'T-unknown',
                notes: 'Required reviews: code, ux.',
                reviewCapabilities: capabilities
            }),
            /Task 'T-unknown' has invalid TASK\.md required-review declaration: unknown lane 'ux'\. Allowed lanes:/
        );
        assert.throws(
            () => resolveTaskRequiredReviewDeclaration({
                taskId: 'T-duplicate',
                notes: 'Required reviews: code, code.',
                reviewCapabilities: capabilities
            }),
            /lane 'code' is declared more than once/
        );
        assert.throws(
            () => resolveTaskRequiredReviewDeclaration({
                taskId: 'T-malformed',
                notes: 'Required reviews code, api.',
                reviewCapabilities: capabilities
            }),
            /expected the exact form "Required reviews: lane, lane\."/
        );
    });

    it('fails closed when a declared lane is unavailable', () => {
        assert.throws(
            () => resolveTaskRequiredReviewDeclaration({
                taskId: 'T-unavailable',
                notes: 'Required reviews: code, api.',
                reviewCapabilities: { ...getDefaultReviewCapabilities(), api: false }
            }),
            /review lane 'api' is unavailable because review-capabilities\.api is not enabled/
        );
    });
    it('exempts only an empty no-reviewable preflight from declared review lanes', () => {
        const notes = 'Reviews: api, db.';
        const empty = {
            changed_files: [],
            profile_guardrails: { zero_diff_no_reviewable_scope: true },
            zero_diff_guard: { zero_diff_detected: true, status: 'BASELINE_ONLY', completion_requires_audited_no_op: true }
        };
        assert.doesNotThrow(() => assertTaskRequiredReviewSelection('T-1', notes, {}, empty));
        // A real diff, or a zero diff that still counts as reviewable, keeps every declared lane.
        for (const preflight of [undefined, { ...empty, changed_files: ['src/app.ts'] },
            { ...empty, profile_guardrails: { zero_diff_no_reviewable_scope: false } },
            { ...empty, zero_diff_guard: { ...empty.zero_diff_guard, status: 'CHANGED' } }]) {
            assert.throws(() => assertTaskRequiredReviewSelection('T-1', notes, { api: true }, preflight),
                (error: unknown) => error instanceof TaskRequiredReviewSelectionError && /db/u.test(error.message));
        }
    });

    const parentNotes = 'Review follow-up tasks materialized: `T-014-2-F1`; artifact `garda-agent-orchestrator/runtime/reviews/T-014-2-code-findings-follow-ups.json`.';
    const groupedNotes = 'Child of `T-014-2`. review_follow_up_group_fingerprint=' + 'a'.repeat(64) + '. Required reviews: security, test.';
    const closurePolicyOf = (taskId: string, notes: string) => resolveReviewFollowUpTaskClosurePolicy(notes, {
        taskId, taskRows: [{ taskId: 'T-014-2', notes: parentNotes }, { taskId, notes }]
    });

    it('confirms only a review follow-up task with bound provenance', () => {
        assert.equal(isConfirmedReviewFollowUpTask(closurePolicyOf('T-014-2-F1', groupedNotes)), true);
        // A full-suite repair child and a parent-audit correction share the -F<n> suffix but have no provenance.
        assert.equal(isConfirmedReviewFollowUpTask(closurePolicyOf('T-014-2-F1',
            'Child of `T-014-2`. Repair the failing full-suite tests. Required reviews: security.')), false);
        assert.equal(isConfirmedReviewFollowUpTask(closurePolicyOf('T-014-2-F2',
            'Parent aggregate audit: T-014-2; immutable findings: ' + 'b'.repeat(64) + '. Ordinary tests and independent reviews are required.')), false);
        // The marker without the parent materialization record is not enough.
        assert.equal(isConfirmedReviewFollowUpTask(resolveReviewFollowUpTaskClosurePolicy(groupedNotes, {
            taskId: 'T-014-2-F1', taskRows: [{ taskId: 'T-014-2', notes: 'Parent task.' }, { taskId: 'T-014-2-F1', notes: groupedNotes }]
        })), false);
        assert.equal(isConfirmedReviewFollowUpTaskSnapshot({ review_follow_up_task_closure_policy: closurePolicyOf('T-014-2-F1', groupedNotes) }), true);
        assert.equal(isConfirmedReviewFollowUpTaskSnapshot(null), false);
    });

    it('does not turn a quoted parent remedy into a per-finding task declaration', () => {
        const notes = 'Child of `T-014-2`. Follow-up from accepted `code` finding `F-001` severity `low`. '
            + 'Evidence: app.ts. Remediation: Check the result. Security review required. '
            + 'validation_sha256=' + 'a'.repeat(64) + '; review_follow_up_fingerprint=' + 'b'.repeat(64) + '.';
        const input = { taskId: 'T-014-2-F1', notes, reviewCapabilities: getDefaultReviewCapabilities() };
        assert.equal(resolveTaskRequiredReviewDeclaration(input), null);
        assert.deepEqual(resolveTaskRequiredReviewDeclaration({ ...input, notes: notes + ' Required reviews: api.' })
            ?.applied_reviews, ['api']);
    });

    it('honors the confirmed follow-up Notes and plan after restricting automatic reviews', () => {
        const reviewCapabilities = getDefaultReviewCapabilities();
        const declaration = resolveTaskRequiredReviewDeclaration({
            taskId: 'T-014-2-F1', notes: groupedNotes, reviewCapabilities
        });
        assert.deepEqual(declaration?.declared_reviews, ['security', 'test']);
        assert.deepEqual(declaration?.applied_reviews, ['security', 'test']);
        const plan = resolveTaskPlanRequiredReviewDeclaration({
            taskId: 'T-014-2-F1', requiredReviews: ['api', 'dependency', 'code'], reviewCapabilities
        });
        const merged = mergeTaskRequiredReviewDeclarations(declaration, plan)!;
        const selected = { code: true, test: true, db: true, api: false, dependency: false, security: false };
        restrictAutomaticFollowUpReviews(selected);
        applyTaskRequiredReviewDeclaration(selected, merged, () => true);
        assert.deepEqual(merged.applied_reviews, ['security', 'test', 'api', 'dependency', 'code']);
        assert.deepEqual(selected, { code: true, test: true, db: false, api: true, dependency: true, security: true });
        const confirmedPreflight = { profile_policy_snapshot: { review_follow_up_task_closure_policy: closurePolicyOf('T-014-2-F1', groupedNotes) } };
        assert.doesNotThrow(() => assertTaskRequiredReviewSelection('T-014-2-F1',
            groupedNotes, selected, confirmedPreflight));
        assert.throws(() => assertTaskRequiredReviewSelection('T-014-2-F1',
            groupedNotes, { code: true, test: true }, confirmedPreflight), TaskRequiredReviewSelectionError);
        assert.throws(() => resolveTaskRequiredReviewDeclaration({
            taskId: 'T-014-2-F1', notes: groupedNotes, reviewCapabilities: { ...reviewCapabilities, security: false }
        }), TaskRequiredReviewUnavailableError);
    });

    it('keeps every declared lane, including security, of a repair child or parent-audit correction', () => {
        for (const notes of ['Child of `T-014-2`. Repair the failing full-suite tests. Required reviews: security, test.',
            'Parent aggregate audit: T-014-2. Required reviews: security, test.']) {
            const declaration = resolveTaskRequiredReviewDeclaration({
                taskId: 'T-014-2-F1', notes, reviewCapabilities: getDefaultReviewCapabilities()
            });
            assert.deepEqual(declaration?.applied_reviews, ['security', 'test']);
            const unconfirmedPreflight = { profile_policy_snapshot: { review_follow_up_task_closure_policy: closurePolicyOf('T-014-2-F1', notes) } };
            assert.throws(() => assertTaskRequiredReviewSelection('T-014-2-F1', notes, { code: true, test: true }, unconfirmedPreflight),
                (error: unknown) => error instanceof TaskRequiredReviewSelectionError && /security/u.test(error.message));
        }
    });

    it('limits only automatic follow-up reviews to code and test', () => {
        const followUp = { code: true, test: true, security: true, api: true, db: false };
        restrictAutomaticFollowUpReviews(followUp);
        assert.deepEqual(followUp, { code: true, test: true, security: false, api: false, db: false });
        assert.equal(isAutomaticFollowUpLane('security'), false);
        assert.equal(isAutomaticFollowUpLane('code'), true);
        assert.equal(isAutomaticFollowUpLane('test'), true);
    });

    it('confirms a follow-up task only through the parent artifact that materialized it, never through TASK.md text alone', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-f-task-artifact-'));
        try {
            const orchestratorRoot = path.join(repoRoot, 'garda-agent-orchestrator');
            const reviews = path.join(orchestratorRoot, 'runtime', 'reviews');
            fs.mkdirSync(reviews, { recursive: true });
            const groupFingerprint = 'c'.repeat(64);
            const itemFingerprint = 'd'.repeat(64);
            const laneBinding = 'review_follow_up_lane_binding=code:1:'
                + createHash('sha256').update(JSON.stringify([itemFingerprint], null, 2) + '\n').digest('hex') + ':';
            const taskNotes = `Child of \`T-014-2\`. review_follow_up_group_fingerprint=${groupFingerprint}. ${laneBinding}x. Required reviews: security.`;
            const artifactRelative = 'garda-agent-orchestrator/runtime/reviews/T-014-2-code-findings-follow-ups.json';
            const parentNotes = `Review follow-up tasks materialized: \`T-014-2-F1\`; artifact \`${artifactRelative}\`.`;
            const confirm = () => isReviewFollowUpTaskMaterializationConfirmed({
                repoRoot, orchestratorRoot, parentTaskId: 'T-014-2', parentNotes, taskId: 'T-014-2-F1', taskNotes
            });
            const writeArtifact = (taskId: string, fingerprint: string) => fs.writeFileSync(path.join(repoRoot, artifactRelative), JSON.stringify({
                artifact_type: REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE, task_id: 'T-014-2', review_type: 'code', status: 'MATERIALIZED',
                materialization_policy: { mode: 'grouped_by_parent', group_fingerprint: fingerprint },
                items: [{ action: 'create_follow_up', materialization_status: 'created', task_id: taskId, fingerprint: itemFingerprint }]
            }));
            // Hand-written row: the three text pieces are present, the parent artifact is not.
            assert.equal(confirm(), false);
            // A foreign artifact (another task, another group) does not confirm it either.
            writeArtifact('T-014-2-F2', groupFingerprint);
            assert.equal(confirm(), false);
            writeArtifact('T-014-2-F1', 'e'.repeat(64));
            assert.equal(confirm(), false);
            // A well-shaped artifact that binds the row but has no authenticated grouped publication does not either.
            writeArtifact('T-014-2-F1', groupFingerprint);
            assert.equal(confirm(), false);
            // The parent's grouped publication, bound to these exact artifact bytes and child row, confirms it.
            const publishedNotes = writeReviewFollowUpMaterializationArtifact(repoRoot, {
                parentTaskId: 'T-014-2', taskId: 'T-014-2-F1', artifactRelativePath: artifactRelative,
                itemFingerprint, groupFingerprint
            });
            const publishedTaskNotes = `Child of \`T-014-2\`. review_follow_up_group_fingerprint=${groupFingerprint}. ${publishedNotes} Required reviews: security.`;
            fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
                '| ID | Status | Priority | Area | Title | Assignee | Updated | Profile | Notes |',
                '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
                `| T-014-2 | IN_REVIEW | P1 | test | Parent | unassigned | 2026-03-28 | default | ${parentNotes} |`,
                `| T-014-2-F1 | TODO | P1 | test | Follow-up | unassigned | 2026-03-28 | default | ${publishedTaskNotes} |`
            ].join('\n'), 'utf8');
            const confirmPublished = () => isReviewFollowUpTaskMaterializationConfirmed({
                repoRoot, orchestratorRoot, parentTaskId: 'T-014-2', parentNotes, taskId: 'T-014-2-F1', taskNotes: publishedTaskNotes
            });
            assert.equal(confirmPublished(), true);
            // Rewritten artifact bytes no longer match the published lane.
            const published = fs.readFileSync(path.join(repoRoot, artifactRelative), 'utf8');
            fs.writeFileSync(path.join(repoRoot, artifactRelative), published.replace('"MATERIALIZED"', '"ALREADY_MATERIALIZED"'));
            assert.equal(confirmPublished(), false);

            // A per-finding artifact is confirmed only while it names the disposition file it was materialized from.
            const perFindingRelative = 'garda-agent-orchestrator/runtime/reviews/T-014-3-code-findings-follow-ups.json';
            const perFindingParentNotes = `Review follow-up tasks materialized: \`T-014-3-F1\`; artifact \`${perFindingRelative}\`.`;
            const perFindingTaskNotes = `Child of \`T-014-3\`. review_follow_up_fingerprint=${itemFingerprint}.`;
            writeReviewFollowUpMaterializationArtifact(repoRoot, {
                parentTaskId: 'T-014-3', taskId: 'T-014-3-F1', artifactRelativePath: perFindingRelative, itemFingerprint
            });
            const confirmPerFinding = () => isReviewFollowUpTaskMaterializationConfirmed({
                repoRoot, orchestratorRoot, parentTaskId: 'T-014-3', parentNotes: perFindingParentNotes,
                taskId: 'T-014-3-F1', taskNotes: perFindingTaskNotes
            });
            assert.equal(confirmPerFinding(), true);
            const perFindingDisposition = path.join(repoRoot, perFindingRelative.replace(/\.json$/u, '-disposition.json'));
            const boundDisposition = fs.readFileSync(perFindingDisposition);
            fs.appendFileSync(perFindingDisposition, '\n');
            assert.equal(confirmPerFinding(), false);
            // A later review of the same type rewrites the live file; the immutable snapshot keeps the bound bytes.
            const boundSha256 = createHash('sha256').update(boundDisposition).digest('hex');
            fs.writeFileSync(getReviewFindingsDispositionArtifactSnapshotPath(perFindingDisposition, boundSha256), boundDisposition);
            assert.equal(confirmPerFinding(), true);
            // A snapshot whose bytes do not hash to the bound sha (live file also changed) does not confirm it.
            fs.writeFileSync(getReviewFindingsDispositionArtifactSnapshotPath(perFindingDisposition, boundSha256),
                Buffer.concat([boundDisposition, Buffer.from(' ')]));
            assert.equal(confirmPerFinding(), false);

            // The fail-closed snapshot of an unconfirmed row keeps every declared lane, security included.
            const textOnly = failClosedReviewFollowUpTaskClosurePolicy(
                closurePolicyOf('T-014-2-F1', groupedNotes), 'not materialized');
            assert.equal(isConfirmedReviewFollowUpTask(textOnly), false);
            const preflight = { profile_policy_snapshot: { review_follow_up_task_closure_policy: textOnly } };
            assert.throws(() => assertTaskRequiredReviewSelection('T-014-2-F1', groupedNotes, { code: true, test: true }, preflight),
                (error: unknown) => error instanceof TaskRequiredReviewSelectionError && /security/u.test(error.message));
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });
});
