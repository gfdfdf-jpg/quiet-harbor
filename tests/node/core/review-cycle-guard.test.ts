import test from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_REVIEW_CYCLE_GUARD_CONFIG,
    evaluateReviewCycleGuard,
    normalizeReviewCycleGuardConfig
} from '../../../src/core/review-cycle-guard';

test('review cycle guard defaults to splitting after ten failed non-test reviews', () => {
    assert.equal(DEFAULT_REVIEW_CYCLE_GUARD_CONFIG.max_failed_non_test_reviews, 10);
    assert.equal(normalizeReviewCycleGuardConfig({}).max_failed_non_test_reviews, 10);
});

test('review cycle guard blocks when failed reviews reach the configured maximum', () => {
    const config = normalizeReviewCycleGuardConfig({
        enabled: true,
        action: 'BLOCK_FOR_OPERATOR_DECISION',
        max_failed_non_test_reviews: 10,
        max_total_non_test_reviews: 30,
        excluded_review_types: ['test'],
        auto_split_enabled: true
    });
    const attempts = Array.from({ length: 10 }, () => ({
        reviewType: 'code',
        failed: true,
        latestEventFailed: true
    }));

    const evaluation = evaluateReviewCycleGuard(config, {
        attempts,
        timelineValid: true
    });

    assert.equal(evaluation.failed_non_test_review_count, 10);
    assert.equal(evaluation.should_block, true);
    assert.deepEqual(evaluation.violations, [{
        metric: 'failed_non_test_review_count',
        actual: 10,
        limit: 10
    }]);
    assert.match(evaluation.summary_line, /failed_non_test_review_count=10>=10/u);
});

test('review cycle guard does not count excluded test review failures', () => {
    const config = normalizeReviewCycleGuardConfig({
        enabled: true,
        action: 'BLOCK_FOR_OPERATOR_DECISION',
        max_failed_non_test_reviews: 1,
        max_total_non_test_reviews: 30,
        excluded_review_types: ['test'],
        auto_split_enabled: true
    });

    const evaluation = evaluateReviewCycleGuard(config, {
        attempts: [{
            reviewType: 'test',
            failed: true,
            latestEventFailed: true
        }],
        timelineValid: true
    });

    assert.equal(evaluation.failed_non_test_review_count, 0);
    assert.equal(evaluation.should_block, false);
});

function failedCodeAttempts(count: number) {
    return Array.from({ length: count }, () => ({ reviewType: 'code', failed: true, latestEventFailed: true }));
}

test('review cycle guard raises the failed limit by half under parallel reviews', () => {
    for (const mode of ['parallel_all', 'test_after_code', 'code_first_optional', 'legacy_test_downstream']) {
        const config = { ...normalizeReviewCycleGuardConfig({}), review_execution_mode: mode };
        const belowLimit = evaluateReviewCycleGuard(config, { attempts: failedCodeAttempts(14), timelineValid: true });
        assert.equal(belowLimit.max_failed_non_test_reviews, 15, mode);
        assert.equal(belowLimit.should_block, false, mode);

        const atLimit = evaluateReviewCycleGuard(config, { attempts: failedCodeAttempts(15), timelineValid: true });
        assert.equal(atLimit.should_block, true, mode);
        assert.deepEqual(atLimit.violations, [{ metric: 'failed_non_test_review_count', actual: 15, limit: 15 }], mode);
        assert.match(atLimit.summary_line, /failed_non_test_review_count=15>=15 \(10 × 1\.5 for parallel reviews\)/u, mode);
        assert.equal(atLimit.max_total_non_test_reviews, 30, mode);
    }
});

test('review cycle guard rounds the parallel failed limit up for odd configured values', () => {
    const config = { ...normalizeReviewCycleGuardConfig({ max_failed_non_test_reviews: 7 }), review_execution_mode: 'parallel_all' };
    assert.equal(evaluateReviewCycleGuard(config, { attempts: failedCodeAttempts(10), timelineValid: true }).should_block, false);
    const atLimit = evaluateReviewCycleGuard(config, { attempts: failedCodeAttempts(11), timelineValid: true });
    assert.equal(atLimit.max_failed_non_test_reviews, 11);
    assert.equal(atLimit.should_block, true);
    assert.match(atLimit.summary_line, /failed_non_test_review_count=11>=11 \(7 × 1\.5 for parallel reviews\)/u);
});

test('review cycle guard keeps the configured failed limit for sequential reviews', () => {
    for (const mode of ['strict_sequential', null]) {
        const config = { ...normalizeReviewCycleGuardConfig({}), review_execution_mode: mode };
        const evaluation = evaluateReviewCycleGuard(config, { attempts: failedCodeAttempts(10), timelineValid: true });
        assert.equal(evaluation.max_failed_non_test_reviews, 10, String(mode));
        assert.equal(evaluation.should_block, true, String(mode));
        assert.match(evaluation.summary_line, /failed_non_test_review_count=10>=10(?! \()/u, String(mode));
    }
});
