import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { stringSha256 } from '../../../../../../src/gate-runtime/hash';
import {
    hasFreshCurrentCycleReviewEvidence,
    isRecordedReviewEvidenceLost
} from '../../../../../../src/cli/commands/gate-flows/review-context/review-context-historical-candidates';
import {
    getOriginalReviewInputsRejection
} from '../../../../../../src/cli/commands/gate-flows/review-context/review-context-historical-reviewed-inputs';

const LOST_PROMPT = 'required-reviews-check requires a readable reviewer prompt artifact for code review.';

function timeline(...entries: Array<[string, Record<string, unknown>]>) {
    return entries.map(([event_type, details], index) => ({ event_type, details, sequence: index + 1 }));
}

test('lost review evidence blocks historical reuse until a fresh review of the same type is recorded', () => {
    const gateFailure: [string, Record<string, unknown>] = ['REVIEW_GATE_FAILED', { violations: [7, LOST_PROMPT] }];
    const restart: [string, Record<string, unknown>] = ['COHERENT_CYCLE_RESTARTED', { lost_review_evidence_types: [' Code '] }];
    const reused: [string, Record<string, unknown>] = ['REVIEW_RECORDED', { review_type: 'code', reused_existing_review: true }];
    const fresh: [string, Record<string, unknown>] = ['REVIEW_RECORDED', { reviewType: 'code' }];

    assert.equal(isRecordedReviewEvidenceLost(timeline(fresh), 'code'), false);
    assert.equal(isRecordedReviewEvidenceLost(timeline(['REVIEW_GATE_FAILED', { violations: ['other'] }]), 'code'), false);
    for (const loss of [gateFailure, restart]) {
        assert.equal(isRecordedReviewEvidenceLost(timeline(fresh, loss), 'code'), true);
        assert.equal(isRecordedReviewEvidenceLost(timeline(loss, reused), 'code'), true);
        assert.equal(isRecordedReviewEvidenceLost(timeline(loss, fresh), 'code'), false);
    }
    assert.equal(isRecordedReviewEvidenceLost(timeline(restart), 'test'), false);
});

test('only fresh routing or recording after the compile pass counts as current-cycle evidence', () => {
    const events = timeline(
        ['REVIEW_RECORDED', { review_type: 'code' }],
        ['COMPILE_GATE_PASSED', {}],
        ['REVIEW_RECORDED', { review_type: 'code', reused_existing_review: true }],
        ['REVIEWER_DELEGATION_ROUTED', { review_type: 'test' }]
    );
    assert.equal(hasFreshCurrentCycleReviewEvidence(events, 'code', 2), false);
    assert.equal(hasFreshCurrentCycleReviewEvidence(events, 'code', 0), true);
    assert.equal(hasFreshCurrentCycleReviewEvidence(events, 'test', 2), true);
});

test('delegated performance files need an original review that already required the performance review', (t) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-original-review-inputs-'));
    t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    const decide = (text: string, delegatesToPerformanceReview: boolean, currentReviewContext: Record<string, unknown> = {}) =>
        getOriginalReviewInputsRejection({
            repoRoot,
            taskId: 'T-1',
            reviewType: 'code',
            reviewContextPath: path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews', 'T-1-code-review-context.json'),
            previousReviewContextText: text,
            currentReviewContext,
            evidence: { expectedContextSha256: stringSha256(text), historicalReviewerProvenance: { task_sequence: 1 } as never },
            delegatesToPerformanceReview
        });
    const refusal = {
        reason: 'historical code review does not prove an existing performance review obligation; FULL code review is required',
        suiteBindingRejected: false
    };
    assert.equal(decide('{"task_scope":{"required_reviews":["code","performance"]}}', true), null);
    assert.deepEqual(decide('{"task_scope":{"required_reviews":["code"]}}', true), refusal);
    assert.deepEqual(decide('not json', true), refusal);
    assert.equal(decide('{"task_scope":{}}', false), null);
    assert.deepEqual(decide('not json', false, { full_suite_validation: { required_for_review: true } }), {
        reason: 'original full-suite snapshot does not prove a valid PASS for this review',
        suiteBindingRejected: true
    });
});
