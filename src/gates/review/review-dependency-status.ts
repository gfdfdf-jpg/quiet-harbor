export const REVIEW_DEPENDENCY_BLOCKER_CODES = Object.freeze([
    'no_dependency_edge',
    'missing_upstream_pass',
    'missing_receipt',
    'missing_context',
    'stale_freshness'
] as const);

export type ReviewDependencyBlockerCode = typeof REVIEW_DEPENDENCY_BLOCKER_CODES[number];

export interface ReviewDependencyStatus {
    reviewType: string;
    ready: boolean;
    reason: string;
    blockerCode: ReviewDependencyBlockerCode | null;
    dependencyEdge: boolean;
}

function readyDependencyStatus(reviewType: string, reason = 'pass'): ReviewDependencyStatus {
    return {
        reviewType,
        ready: true,
        reason,
        blockerCode: null,
        dependencyEdge: true
    };
}

export function noDependencyEdgeStatus(reviewType: string): ReviewDependencyStatus {
    return {
        reviewType,
        ready: true,
        reason: 'no dependency edge for this review type under the current review execution policy',
        blockerCode: 'no_dependency_edge',
        dependencyEdge: false
    };
}

export function blockedDependencyStatus(
    reviewType: string,
    blockerCode: Exclude<ReviewDependencyBlockerCode, 'no_dependency_edge'>,
    reason: string
): ReviewDependencyStatus {
    return {
        reviewType,
        ready: false,
        reason,
        blockerCode,
        dependencyEdge: true
    };
}

export function resolveValidatedUpstreamReviewDependencyStatus(
    reviewType: string,
    validation: {
        violations: readonly string[];
        findingsEvidence: { violations: readonly string[] } | null;
    }
): ReviewDependencyStatus {
    const validationViolations = [
        ...validation.violations,
        ...(validation.findingsEvidence?.violations ?? [])
    ];
    return validationViolations.length > 0
        ? blockedDependencyStatus(reviewType, 'stale_freshness', validationViolations.join('; '))
        : readyDependencyStatus(reviewType);
}
