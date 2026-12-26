import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewSelfCheckAccessDiagnostic } from '../../../../src/cli/commands/gate-review-handlers/result/review-result-handlers';

test('self-check distinguishes inaccessible locks and task history from incorrect reviewer coverage', () => {
    for (const reason of ['Timed out acquiring file lock: review.lock', 'EACCES opening report.lock']) {
        assert.match(reviewSelfCheckAccessDiagnostic(new Error(reason)) ?? '', /lock is unavailable.*launcher.*unchanged/u);
    }
    assert.match(reviewSelfCheckAccessDiagnostic(new Error('Task timeline read failed')) ?? '', /workspace evidence.*launcher/u);
    for (const reason of ['DELTA lane has no authenticated prior review', 'Expected 9 obligations', 'Invalid timeline digest'])
        assert.equal(reviewSelfCheckAccessDiagnostic(new Error(reason)), null);
});
