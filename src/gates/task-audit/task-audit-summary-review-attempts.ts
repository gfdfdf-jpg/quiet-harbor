import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { withReviewArtifactReadBarrier } from '../../gate-runtime/review-artifacts';
import { createReviewAttemptArtifactIndex } from '../review-attempts/review-attempt-artifact-index';
import type { ReviewReuseTelemetryEventLike } from '../review-reuse/review-reuse-telemetry';
import type { ReviewFindingsSeverity } from '../review/review-findings-schema';
import { normalizeDomainScopeFingerprints, type DomainScopeFingerprints } from '../scope/domain-scope-fingerprints';
import { buildReviewAttemptCycleSummaryLine, buildReviewAttemptDiagnostics } from './task-audit-summary-review-attempt-diagnostics';
import {
    readRecordedReviewAttempts,
    readSnapshotReviewAttempts,
    type ReviewAttempt,
    type ReviewAttemptEvidenceSource,
    type ReviewAttemptVerdict
} from './task-audit-summary-review-attempt-evidence';
import { collectEffectiveReviewTypeIds } from './task-audit-summary-review-common';

export interface ReviewAttemptTypeSummary {
    review_type: string;
    total_attempts: number;
    pass_count: number;
    fail_count: number;
    reused_count: number;
    missing_or_invalid_count: number;
    /** Replaced attempts counted from their signed verdict because their files are lost; their findings are unknown. */
    evidence_lost_count?: number;
}

export interface ReviewAttemptCountSummary {
    total: number;
    pass: number;
    fail: number;
    missing_or_invalid: number;
}

export interface ReviewAttemptFreshReuseSummary {
    fresh: number;
    reused: number;
}

export interface ReviewAttemptScopeHashSummary extends ReviewAttemptCountSummary, ReviewAttemptFreshReuseSummary {
    scope_hash: string;
    current_scope: boolean;
}

export interface ReviewAttemptSummary {
    total_attempts: number;
    review_types: ReviewAttemptTypeSummary[];
    source_mode: 'task_events' | 'current_artifacts_fallback' | 'mixed' | 'none';
    visible_summary_line: string | null;
    total_non_test_attempts?: number;
    current_scope_total_attempts?: number;
    current_scope_non_test_attempts?: number;
    fresh_non_test_attempts?: number;
    reused_non_test_attempts?: number;
    current_scope_counts_by_review_type?: Record<string, ReviewAttemptCountSummary>;
    fresh_reused_by_review_type?: Record<string, ReviewAttemptFreshReuseSummary>;
    scope_hash_count_by_review_type?: Record<string, number>;
    top_scope_hashes_by_review_type?: Record<string, ReviewAttemptScopeHashSummary[]>;
    review_cycle_summary_line?: string | null;
    findings_by_severity?: Record<ReviewFindingsSeverity, number>;
}

export function readReviewVerdicts(
    requiredReviews: Record<string, boolean>,
    reviewGate: Record<string, unknown> | null
): Record<string, string> {
    const verdictsSource = reviewGate && reviewGate.verdicts && typeof reviewGate.verdicts === 'object'
        ? reviewGate.verdicts as Record<string, unknown>
        : {};
    const reviewVerdicts: Record<string, string> = {};
    for (const reviewType of Object.keys(requiredReviews).filter((key) => requiredReviews[key]).sort()) {
        const verdict = verdictsSource[reviewType];
        reviewVerdicts[reviewType] = typeof verdict === 'string' && verdict.trim()
            ? verdict.trim()
            : 'MISSING';
    }
    return reviewVerdicts;
}

function createReviewAttemptTypeSummary(reviewType: string): ReviewAttemptTypeSummary {
    return {
        review_type: reviewType,
        total_attempts: 0,
        pass_count: 0,
        fail_count: 0,
        reused_count: 0,
        missing_or_invalid_count: 0
    };
}

function recordReviewAttempt(
    summary: ReviewAttemptTypeSummary,
    verdict: ReviewAttemptVerdict
): void {
    summary.total_attempts += 1;
    if (verdict === 'PASS') {
        summary.pass_count += 1;
    } else if (verdict === 'FAIL') {
        summary.fail_count += 1;
    } else {
        summary.missing_or_invalid_count += 1;
    }
}

function buildReviewAttemptVisibleSummaryLine(reviewTypes: ReviewAttemptTypeSummary[]): string | null {
    if (reviewTypes.length === 0) {
        return null;
    }
    const totalAttempts = reviewTypes.reduce((sum, entry) => sum + entry.total_attempts, 0);
    const parts = reviewTypes.map((entry) => (
        `${entry.review_type}(pass=${entry.pass_count}, fail=${entry.fail_count}, reused=${entry.reused_count}, missing/invalid=${entry.missing_or_invalid_count})`
    ));
    return `Review attempts: total=${totalAttempts}; ${parts.join('; ')}`;
}

function readPreflightDomainScopeFingerprints(preflight: Record<string, unknown> | null | undefined): DomainScopeFingerprints | null {
    const metrics = isPlainRecord(preflight?.metrics) ? preflight.metrics : {};
    return normalizeDomainScopeFingerprints(metrics.domain_scope_fingerprints);
}

/** A fresh review is known by its reviewer invocation, a reused one by the files it takes over. */
function buildReviewAttemptEvidenceKey(attempt: ReviewAttempt): string | null {
    if (attempt.reviewerInvocationSha256 && !attempt.reusedExistingReview) {
        return `invocation:${attempt.reviewerInvocationSha256}`;
    }
    if (attempt.receiptSha256) {
        return `receipt:${attempt.receiptSha256}`;
    }
    return attempt.reviewArtifactSha256 ? `artifact:${attempt.reviewArtifactSha256}` : null;
}

/** Keeps the first attempt of each evidence key. A reused review counts only while its evidence is valid. */
function selectCountedAttempts(attempts: ReviewAttempt[], seenEvidenceKeys: Set<string>): ReviewAttempt[] {
    return attempts.filter((attempt) => {
        const evidenceKey = buildReviewAttemptEvidenceKey(attempt);
        if (evidenceKey) {
            const reviewTypeEvidenceKey = `${attempt.reviewType}|${evidenceKey}`;
            if (seenEvidenceKeys.has(reviewTypeEvidenceKey)) {
                return false;
            }
            seenEvidenceKeys.add(reviewTypeEvidenceKey);
        }
        return !attempt.reusedExistingReview || attempt.verdict !== 'MISSING_OR_INVALID';
    });
}

function summarizeFreshAttemptsByType(attempts: ReviewAttempt[]): ReviewAttemptTypeSummary[] {
    const summaries = new Map<string, ReviewAttemptTypeSummary>();
    for (const attempt of attempts) {
        if (attempt.reusedExistingReview) continue;
        const summary = summaries.get(attempt.reviewType) || createReviewAttemptTypeSummary(attempt.reviewType);
        recordReviewAttempt(summary, attempt.verdict);
        if (attempt.evidenceLost) summary.evidence_lost_count = (summary.evidence_lost_count ?? 0) + 1;
        summaries.set(attempt.reviewType, summary);
    }
    return [...summaries.values()]
        .sort((left, right) => (countNextStepWork('visit:task-audit-summary-review-attempts:event:714'), left.review_type.localeCompare(right.review_type)));
}

function countDistinctFindings(attempts: ReviewAttempt[], severity: ReviewFindingsSeverity): number {
    const distinctFindings = new Set<string>();
    for (const { reviewType, findings } of attempts) {
        const entries = findings?.[severity];
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
            if (isPlainRecord(entry) && typeof entry.title === 'string' && typeof entry.description === 'string') {
                distinctFindings.add(JSON.stringify([reviewType, entry.title, entry.description, entry.evidence]));
            }
        }
    }
    return distinctFindings.size;
}

export function buildReviewAttemptSummary(options: {
    reviewsRoot: string;
    taskId: string;
    timelineEvents?: readonly ReviewReuseTelemetryEventLike[];
    currentPreflight?: Record<string, unknown> | null;
    excludedReviewTypes?: string[];
}): ReviewAttemptSummary | null {
    return withReviewArtifactReadBarrier(options.reviewsRoot, () => {
        const source: ReviewAttemptEvidenceSource = {
            artifactIndex: createReviewAttemptArtifactIndex(options.reviewsRoot, options.taskId),
            taskId: options.taskId,
            currentPreflightFingerprints: readPreflightDomainScopeFingerprints(options.currentPreflight)
        };
        const effectiveReviewTypeIds = collectEffectiveReviewTypeIds(options.currentPreflight);
        const seenEvidenceKeys = new Set<string>();
        const eventAttempts = selectCountedAttempts(
            readRecordedReviewAttempts(options.timelineEvents || [], source, new Set(effectiveReviewTypeIds)),
            seenEvidenceKeys
        );
        const fallbackAttempts = selectCountedAttempts(
            effectiveReviewTypeIds.flatMap((reviewType) => readSnapshotReviewAttempts(source, reviewType)),
            seenEvidenceKeys
        );
        const attempts = [...eventAttempts, ...fallbackAttempts];
        if (attempts.length === 0) {
            return null;
        }

        const diagnostics = buildReviewAttemptDiagnostics(attempts, options.excludedReviewTypes ?? ['test']);
        const reviewTypes = summarizeFreshAttemptsByType(attempts).map((entry) => (
            { ...entry, reused_count: diagnostics.fresh_reused_by_review_type?.[entry.review_type]?.reused ?? 0 }));
        const findingsBySeverity: Record<ReviewFindingsSeverity, number> = {
            critical: countDistinctFindings(attempts, 'critical'),
            high: countDistinctFindings(attempts, 'high'),
            medium: countDistinctFindings(attempts, 'medium'),
            low: countDistinctFindings(attempts, 'low')
        };
        return {
            ...diagnostics,
            review_types: reviewTypes,
            source_mode: eventAttempts.length === 0
                ? 'current_artifacts_fallback'
                : fallbackAttempts.length > 0 ? 'mixed' : 'task_events',
            visible_summary_line: buildReviewAttemptVisibleSummaryLine(reviewTypes),
            review_cycle_summary_line: buildReviewAttemptCycleSummaryLine(diagnostics),
            ...(Object.values(findingsBySeverity).some((count) => count > 0)
                ? { findings_by_severity: findingsBySeverity } : {})
        };
    });
}
