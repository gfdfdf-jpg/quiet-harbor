import { readTaskQueueEntries } from '../../core/task-queue-read';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getValidationTerminalViolations } from '../review/validation-terminal';

import { isPlainRecord } from '../../core/records';
import type { ReviewReceipt } from '../../gate-runtime/review-context';
import { readReviewArtifactTextFile, withReviewArtifactReadBarrier } from '../../gate-runtime/review-artifacts';
import { normalizePath } from '../shared/helpers';
import { resolveCanonicalReviewContextPath } from '../review-context/review-context-paths';
import {
    buildUnavailableRequiredReviewTrustSummary,
    readReviewTrustSummary,
    readReviewTrustSummaryFromReviewGate
} from '../task-audit/task-audit-summary-collectors';
import {
    findLatestRecordedReviewContextPath,
    readJsonArtifact,
    ensurePassedArtifactStatus,
    type TimelineEventEntry
} from './completion-evidence';
import {
    collectFindingsOnlyReviewEvidence,
    type FindingsDispositionEvidence,
    type FindingsOnlyReviewEvidence
} from './completion-findings-only-review';
import {
    readRequiredReviewContext,
    readRequiredReviewReceipt,
    type RequiredReviewFiles,
    type ReviewedCompletionScope
} from './completion-required-review-files';
import { resolveCompletionReviewContracts } from './completion-review-skill-contracts';
import {
    getReviewArtifactFindingsEvidence,
    getReviewFindingsEvidenceFromValidationArtifact
} from './completion-verdict-findings';
import { reviewContextRequiresFindingsOnlyArtifact } from '../review/review-findings-artifact-verdict';

function toRequiredReviewBooleanRecord(value: Record<string, unknown>): Record<string, boolean> {
    const result: Record<string, boolean> = {};
    for (const [key, enabled] of Object.entries(value)) {
        result[key] = enabled === true;
    }
    return result;
}

export interface CompletionReviewArtifactEvidence {
    path: string;
    content: string;
    reviewContextPath: string;
    reviewContext: Record<string, unknown> | null;
    receipt: ReviewReceipt | null;
    findings_evidence: ReturnType<typeof getReviewArtifactFindingsEvidence>;
}

type RequiredReviewEvidence = Omit<FindingsOnlyReviewEvidence, 'findingsEvidence'> & {
    artifact: CompletionReviewArtifactEvidence;
};

function resolveRequiredReviewFiles(
    { reviewsRoot, taskId }: ReviewedCompletionScope,
    reviewKey: string,
    orderedEvents: readonly TimelineEventEntry[]
): RequiredReviewFiles {
    const artifactPath = path.join(reviewsRoot, `${taskId}-${reviewKey}.md`);
    return {
        reviewKey,
        artifactPath,
        reviewContextPath: resolveCanonicalReviewContextPath({
            reviewsRoot,
            taskId,
            reviewType: reviewKey,
            explicitPath: findLatestRecordedReviewContextPath(orderedEvents, reviewKey)
        }),
        receiptPath: artifactPath.replace(/\.md$/, '-receipt.json')
    };
}

/** Read one required review and everything its receipt binds it to; null when the review artifact is absent. */
function readRequiredReview(
    scope: ReviewedCompletionScope,
    files: RequiredReviewFiles,
    errors: string[]
): RequiredReviewEvidence | null {
    const { artifactPath, reviewContextPath } = files;
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        errors.push(`Required review artifact not found: ${normalizePath(artifactPath)}`);
        return null;
    }
    const content = readReviewArtifactTextFile(artifactPath);
    const reviewContext = readRequiredReviewContext(scope, files, errors);
    const receipt = readRequiredReviewReceipt(scope.preflight, files, reviewContext, errors);
    const { findingsEvidence, disposition, followUpsRetained }: FindingsOnlyReviewEvidence =
        receipt && reviewContextRequiresFindingsOnlyArtifact(reviewContext)
            ? collectFindingsOnlyReviewEvidence(scope, files, reviewContext, receipt, errors)
            : {
                findingsEvidence: reviewContextRequiresFindingsOnlyArtifact(reviewContext)
                    ? getReviewFindingsEvidenceFromValidationArtifact(artifactPath, null)
                    : getReviewArtifactFindingsEvidence(artifactPath, content),
                disposition: null,
                followUpsRetained: false
            };
    if (Array.isArray(findingsEvidence.violations)) {
        errors.push(...findingsEvidence.violations);
    }
    return {
        artifact: {
            path: normalizePath(artifactPath),
            content,
            reviewContextPath: normalizePath(reviewContextPath),
            reviewContext,
            receipt,
            findings_evidence: findingsEvidence
        },
        disposition,
        followUpsRetained
    };
}

function isGroupedFollowUpRequired(
    { repoRoot, taskId, preflight }: ReviewedCompletionScope,
    followUpsRetained: boolean,
    dispositionEvidence: Record<string, FindingsDispositionEvidence | null>
): boolean {
    const snapshot = isPlainRecord(preflight.profile_policy_snapshot) ? preflight.profile_policy_snapshot : {};
    const policy = isPlainRecord(snapshot.review_follow_up_policy) ? snapshot.review_follow_up_policy : {};
    return policy.schema_version === 1 && policy.materialization_mode === 'grouped_by_parent'
        && (followUpsRetained
            || Object.values(dispositionEvidence).some(lane => lane?.valid && (lane.pendingFollowUpCount ?? lane.artifact?.summary.follow_up_pending_count))
            || [...readTaskQueueEntries(repoRoot).values()].some(row => row.taskId.startsWith(taskId + '-F')
                && row.notes?.includes('review_follow_up_lane_binding=')));
}

export function collectRequiredReviewEvidence(input: {
    reviewsRoot: string;
    taskId: string;
    preflight: Record<string, unknown>;
    preflightPath: string;
    preflightSha256: string;
    reviewEvidencePath: string;
    requiredReviews: Record<string, unknown>;
    scopeCategory: string | null;
    orderedEvents: readonly TimelineEventEntry[];
    errors: string[];
}): {
    groupedFollowUpRequired: boolean;
    reviewArtifacts: Record<string, CompletionReviewArtifactEvidence>;
    receiptReviewTrustSummary: ReturnType<typeof readReviewTrustSummary>;
    reviewGateTrustSummary: ReturnType<typeof readReviewTrustSummaryFromReviewGate>;
} {
    const { reviewsRoot, taskId, preflight, preflightPath, preflightSha256, requiredReviews, scopeCategory, errors } = input;
    const repoRoot = path.resolve(reviewsRoot, '..', '..', '..');
    const scope: ReviewedCompletionScope = { repoRoot, reviewsRoot, taskId, preflight, preflightPath, preflightSha256 };
    const reviewArtifacts: Record<string, CompletionReviewArtifactEvidence> = {};
    const dispositionEvidence: Record<string, FindingsDispositionEvidence | null> = {};
    let followUpsRetained = false;
    const {
        receiptReviewTrustSummary,
        reviewGateTrustSummary
    } = withReviewArtifactReadBarrier(reviewsRoot, () => {
        const requiredReviewBooleans = toRequiredReviewBooleanRecord(requiredReviews);
        const reviewEvidence = readJsonArtifact(input.reviewEvidencePath, 'Review gate', errors);
        ensurePassedArtifactStatus(reviewEvidence, 'Review gate', errors);
        let reviewContracts: ReturnType<typeof resolveCompletionReviewContracts> = [];
        try {
            reviewContracts = resolveCompletionReviewContracts(preflight);
        } catch (error: unknown) {
            errors.push(error instanceof Error ? error.message : String(error));
        }
        for (const [reviewKey] of reviewContracts) {
            const review = requiredReviews[reviewKey]
                ? readRequiredReview(scope, resolveRequiredReviewFiles(scope, reviewKey, input.orderedEvents), errors)
                : null;
            if (!review) {
                continue;
            }
            reviewArtifacts[reviewKey] = review.artifact;
            if (review.disposition) dispositionEvidence[reviewKey] = review.disposition;
            followUpsRetained ||= review.followUpsRetained;
        }
        errors.push(...getValidationTerminalViolations({ repoRoot, taskId, preflight,
            preflightPath, requiredReviews, artifacts: reviewArtifacts, dispositionEvidence }));
        return {
            receiptReviewTrustSummary: readReviewTrustSummary(
                requiredReviewBooleans,
                reviewsRoot,
                taskId,
                scopeCategory,
                preflightSha256,
                preflight,
                repoRoot
            ),
            reviewGateTrustSummary: readReviewTrustSummaryFromReviewGate(
                reviewEvidence && typeof reviewEvidence === 'object' && !Array.isArray(reviewEvidence)
                    ? reviewEvidence as Record<string, unknown>
                    : null,
                requiredReviewBooleans,
                taskId,
                scopeCategory,
                preflightSha256,
                preflight,
                reviewsRoot
            )
        };
    });

    return {
        groupedFollowUpRequired: isGroupedFollowUpRequired(scope, followUpsRetained, dispositionEvidence),
        reviewArtifacts,
        receiptReviewTrustSummary,
        reviewGateTrustSummary
    };
}

export function resolveCompletionReviewTrustSummary(input: {
    requiredReviews: Record<string, unknown>;
    scopeCategory: string | null;
    receiptReviewTrustSummary: ReturnType<typeof readReviewTrustSummary>;
    reviewGateTrustSummary: ReturnType<typeof readReviewTrustSummaryFromReviewGate>;
}) {
    const hasRequiredReviews = Object.values(input.requiredReviews).some((value) => value === true);
    const requiredReviewBooleans = toRequiredReviewBooleanRecord(input.requiredReviews);
    return input.reviewGateTrustSummary
        ?? (hasRequiredReviews
            ? buildUnavailableRequiredReviewTrustSummary(requiredReviewBooleans, input.scopeCategory)
            : input.receiptReviewTrustSummary);
}
