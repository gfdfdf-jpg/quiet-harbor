import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import type { ReviewAttempt } from './task-audit-summary-review-attempt-evidence';
import type {
    ReviewAttemptCountSummary,
    ReviewAttemptFreshReuseSummary,
    ReviewAttemptScopeHashSummary,
    ReviewAttemptSummary
} from './task-audit-summary-review-attempts';

type ReviewAttemptDiagnosticInput = Pick<
    ReviewAttempt,
    'reviewType' | 'verdict' | 'reusedExistingReview' | 'scopeHash' | 'currentScope'
>;

function createReviewAttemptCountSummary(): ReviewAttemptCountSummary {
    return { total: 0, pass: 0, fail: 0, missing_or_invalid: 0 };
}

function recordReviewAttemptCount(
    summary: ReviewAttemptCountSummary,
    attempt: ReviewAttemptDiagnosticInput
): void {
    summary.total += 1;
    if (attempt.verdict === 'PASS') {
        summary.pass += 1;
    } else if (attempt.verdict === 'FAIL') {
        summary.fail += 1;
    } else {
        summary.missing_or_invalid += 1;
    }
}

function createReviewAttemptFreshReuseSummary(): ReviewAttemptFreshReuseSummary {
    return { fresh: 0, reused: 0 };
}

function recordReviewAttemptFreshReuse(
    summary: ReviewAttemptFreshReuseSummary,
    attempt: ReviewAttemptDiagnosticInput
): void {
    if (attempt.reusedExistingReview) {
        summary.reused += 1;
    } else {
        summary.fresh += 1;
    }
}

function recordReviewAttemptScopeHash(
    scopeHashCounts: Map<string, ReviewAttemptScopeHashSummary>,
    scopeHash: string,
    attempt: ReviewAttemptDiagnosticInput
): void {
    const scopeCounts = scopeHashCounts.get(scopeHash) || {
        scope_hash: scopeHash,
        ...createReviewAttemptCountSummary(),
        ...createReviewAttemptFreshReuseSummary(),
        current_scope: false
    };
    recordReviewAttemptCount(scopeCounts, attempt);
    recordReviewAttemptFreshReuse(scopeCounts, attempt);
    scopeCounts.current_scope = scopeCounts.current_scope || attempt.currentScope;
    scopeHashCounts.set(scopeHash, scopeCounts);
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
    return Object.fromEntries(Object.entries(record).sort(([left], [right]) => (countNextStepWork('visit:task-audit-summary-review-attempts:event:279'), left.localeCompare(right))));
}

export function buildReviewAttemptCycleSummaryLine(summary: Pick<
    ReviewAttemptSummary,
    | 'total_attempts'
    | 'total_non_test_attempts'
    | 'current_scope_non_test_attempts'
    | 'fresh_non_test_attempts'
    | 'reused_non_test_attempts'
    | 'scope_hash_count_by_review_type'
>): string | null {
    if (summary.total_attempts === 0) {
        return null;
    }
    const scopeHashText = Object.entries(summary.scope_hash_count_by_review_type || {})
        .map(([reviewType, count]) => (countNextStepWork('visit:task-audit-summary-review-attempts:event:302'), `${reviewType}=${count}`))
        .join(', ');
    return `Review cycle attempts: total=${summary.total_attempts}; non_test=${summary.total_non_test_attempts ?? 0}; ` +
        `current_scope_non_test=${summary.current_scope_non_test_attempts ?? 0}; ` +
        `fresh_non_test=${summary.fresh_non_test_attempts ?? 0}; reused_non_test=${summary.reused_non_test_attempts ?? 0}; ` +
        `scope_hashes_by_type=${scopeHashText || 'none'}`;
}

export function buildReviewAttemptDiagnostics(
    attempts: ReviewAttemptDiagnosticInput[],
    excludedReviewTypes: string[]
): Omit<ReviewAttemptSummary, 'review_types' | 'source_mode' | 'visible_summary_line' | 'review_cycle_summary_line'> {
    const excluded = new Set(excludedReviewTypes.map((entry) => entry.trim().toLowerCase()).filter(Boolean));
    const currentScopeCountsByType = new Map<string, ReviewAttemptCountSummary>();
    const freshReusedByType = new Map<string, ReviewAttemptFreshReuseSummary>();
    const scopeHashCountsByType = new Map<string, Map<string, ReviewAttemptScopeHashSummary>>();
    let totalNonTestAttempts = 0;
    let currentScopeTotalAttempts = 0;
    let currentScopeNonTestAttempts = 0;
    let freshNonTestAttempts = 0;
    let reusedNonTestAttempts = 0;

    for (const attempt of attempts) {
        countNextStepWork('visit:task-audit-summary-review-attempts:event:325');
        const reviewType = attempt.reviewType.trim().toLowerCase();
        if (!reviewType) {
            continue;
        }
        const countsTowardNonTest = !excluded.has(reviewType);
        const freshReused = freshReusedByType.get(reviewType) || createReviewAttemptFreshReuseSummary();
        recordReviewAttemptFreshReuse(freshReused, attempt);
        freshReusedByType.set(reviewType, freshReused);
        if (countsTowardNonTest) {
            if (attempt.reusedExistingReview) {
                reusedNonTestAttempts += 1;
            } else {
                totalNonTestAttempts += 1;
                freshNonTestAttempts += 1;
            }
        }
        if (attempt.currentScope && !attempt.reusedExistingReview) {
            currentScopeTotalAttempts += 1;
            if (countsTowardNonTest) {
                const currentScopeCounts = currentScopeCountsByType.get(reviewType) || createReviewAttemptCountSummary();
                recordReviewAttemptCount(currentScopeCounts, attempt);
                currentScopeCountsByType.set(reviewType, currentScopeCounts);
                currentScopeNonTestAttempts += 1;
            }
        }
        if (!attempt.scopeHash) {
            continue;
        }
        const scopeHashCounts = scopeHashCountsByType.get(reviewType) || new Map<string, ReviewAttemptScopeHashSummary>();
        recordReviewAttemptScopeHash(scopeHashCounts, attempt.scopeHash, attempt);
        scopeHashCountsByType.set(reviewType, scopeHashCounts);
    }

    const sortedScopeHashEntries = countNextStepArrayCopy('visit:task-audit-summary-review-attempts:copy:375', [...scopeHashCountsByType.entries()]).sort(([left], [right]) => (countNextStepWork('visit:task-audit-summary-review-attempts:event:375'), left.localeCompare(right)));
    return {
        total_attempts: attempts.filter((attempt) => (countNextStepWork('visit:task-audit-summary-review-attempts:event:377'), !attempt.reusedExistingReview)).length,
        total_non_test_attempts: totalNonTestAttempts,
        current_scope_total_attempts: currentScopeTotalAttempts,
        current_scope_non_test_attempts: currentScopeNonTestAttempts,
        fresh_non_test_attempts: freshNonTestAttempts,
        reused_non_test_attempts: reusedNonTestAttempts,
        current_scope_counts_by_review_type: sortRecord(Object.fromEntries(currentScopeCountsByType.entries())),
        fresh_reused_by_review_type: sortRecord(Object.fromEntries(freshReusedByType.entries())),
        scope_hash_count_by_review_type: Object.fromEntries(
            sortedScopeHashEntries.map(([reviewType, scopeHashCounts]) => (countNextStepWork('visit:task-audit-summary-review-attempts:event:386'), [reviewType, scopeHashCounts.size]))
        ),
        top_scope_hashes_by_review_type: Object.fromEntries(
            sortedScopeHashEntries.map(([reviewType, scopeHashCounts]) => (countNextStepWork('visit:task-audit-summary-review-attempts:event:389'), [
                reviewType,
                [...scopeHashCounts.values()]
                    .sort((left, right) => right.total - left.total || left.scope_hash.localeCompare(right.scope_hash))
                    .slice(0, 5)
            ]))
        )
    };
}
