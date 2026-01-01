import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import { sha256RedactedJsonPayload } from '../../../../src/core/redaction';
import type { ReviewRemediationDeltaClassification } from '../../../../src/gates/review-remediation/review-remediation-delta';
import { getReviewRemediationDeltaClassificationViolations } from '../../../../src/gates/review-remediation/review-remediation-delta-classification-validation';
import { buildReviewRemediationReadableDiffEvidence } from '../../../../src/gates/review-remediation/review-remediation-readable-diff';
import type { ReviewRemediationDeltaCategory } from '../../../../src/policy/review-remediation-rerun-policy';

const hash = (value: string): string => sha256RedactedJsonPayload(value);
const rawHash = (value: string): string => createHash('sha256').update(value).digest('hex');

function makeDelta(category: ReviewRemediationDeltaCategory): ReviewRemediationDeltaClassification {
    const changedFile = 'tests/node/example.test.ts';
    const changedLine = 'assert.equal(actual, expected);\n';
    const core: Omit<ReviewRemediationDeltaClassification, 'classification_sha256'> = {
        schema_version: 1,
        task_id: 'T-979-39-fixture',
        review_type: 'test',
        status: 'CLASSIFIED',
        category,
        reason: `fixture category ${category}`,
        baseline: {
            artifact_path: 'garda-agent-orchestrator/runtime/reviews/T-979-39-fixture-test-remediation-baseline.json',
            artifact_sha256: hash('baseline'),
            review_tree_state_sha256: hash('tree'),
            delta_base_snapshot_sha256: hash('delta-base')
        },
        current_snapshot_sha256: hash('current'),
        full_review_required: false,
        full_review_reasons: [],
        scope: {
            full_review_scope: [changedFile],
            full_review_scope_sha256: rawHash(changedFile),
            required_delta_targets: [changedFile],
            required_delta_targets_sha256: rawHash(changedFile),
            optional_context_files: [],
            optional_context_files_sha256: rawHash(''),
            membership_unchanged: true
        },
        changed_files: [changedFile],
        unchanged_files: [],
        file_deltas: [{
            path: changedFile,
            operation: 'modified',
            category,
            reason: `fixture category ${category}`,
            baseline_status: 'text',
            current_status: 'text',
            baseline_mode: 0o100644,
            current_mode: 0o100644,
            baseline_content_sha256: hash('baseline-content'),
            current_content_sha256: hash('current-content'),
            baseline_line_count: 0,
            current_line_count: 1,
            additions: 1,
            deletions: 0,
            changed_lines: 1
        }],
        additions_total: 1,
        deletions_total: 0,
        changed_lines_total: 1,
        readable_diff: buildReviewRemediationReadableDiffEvidence([{
            path: changedFile,
            lines: [{
                operation: 'addition',
                baseline_line: null,
                current_line: 1,
                segment_index: 1,
                segment_count: 1,
                text: changedLine,
                source_line_sha256: rawHash(changedLine)
            }]
        }])
    };
    return {
        ...core,
        classification_sha256: sha256RedactedJsonPayload(core)
    };
}

/** Violations of a changed delta whose own hash was computed again. */
function rehashedViolations(change: (delta: ReviewRemediationDeltaClassification) => void): string {
    const delta = makeDelta('leaf_test');
    change(delta);
    const { classification_sha256: _classificationSha256, ...core } = delta;
    delta.classification_sha256 = sha256RedactedJsonPayload(core);
    return getReviewRemediationDeltaClassificationViolations(delta).join(' ');
}

describe('review remediation delta classification validation', () => {
    it('accepts an intact delta', () => {
        assert.deepEqual(getReviewRemediationDeltaClassificationViolations(makeDelta('leaf_test')), []);
    });

    it('rejects rehashed DELTA metadata when scope membership drift does not require FULL review', () => {
        assert.match(
            rehashedViolations((delta) => { delta.scope.membership_unchanged = false; }),
            /membership_unchanged=false requires delta\.full_review_required=true/u
        );
    });

    it('rejects readable diff evidence that omits changed line operations', () => {
        assert.match(
            rehashedViolations((delta) => { delta.readable_diff = buildReviewRemediationReadableDiffEvidence([]); }),
            /readable_diff operations.*must match.*line totals/u
        );
    });

    it('rejects a baseline path with parent segments and a malformed baseline hash', () => {
        assert.match(
            rehashedViolations((delta) => { delta.baseline.artifact_path = '../outside-baseline.json'; }),
            /delta\.baseline\.artifact_path must not contain '\.' or '\.\.' path segments/u
        );
        assert.match(
            rehashedViolations((delta) => { delta.baseline.artifact_sha256 = 'changed'; }),
            /delta\.baseline\.artifact_sha256 must be a lowercase SHA-256 hex value/u
        );
    });

    it('detects a baseline or snapshot changed after classification', () => {
        const delta = makeDelta('leaf_test');
        for (const tampered of [
            { ...delta, current_snapshot_sha256: hash('tampered') },
            { ...delta, baseline: { ...delta.baseline, artifact_sha256: hash('tampered') } }
        ]) {
            assert.deepEqual(getReviewRemediationDeltaClassificationViolations(tampered), [
                'delta.classification_sha256 does not match the delta payload.'
            ]);
        }
    });
});
