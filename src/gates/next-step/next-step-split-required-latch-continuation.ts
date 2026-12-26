import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readTaskQueueStatusToken } from '../../core/task-queue/task-queue-status';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import type { ReviewCycleContinuationArtifact, ReviewCycleContinuationAssessment } from '../review-cycle/review-cycle-continuation';
import { normalizePath } from '../shared/helpers';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import {
    findLatestSplitEvent,
    matchLatchArtifact,
    readSplitTimeline,
    type SplitRequiredLatchEvidence
} from './next-step-split-required-latch-evidence';
import { SPLIT_REQUIRED_STATUS } from './next-step-task-queue';

export interface ReviewCycleContinuationSplitLatchClearance {
    valid: boolean;
    reason: string;
    resume_status: 'IN_PROGRESS' | 'IN_REVIEW' | null;
}

function normalizeReviewTypeList(value: unknown): string[] {
    return Array.isArray(value)
        ? value
            .map((entry) => typeof entry === 'string' ? entry.trim().toLowerCase() : '')
            .filter(Boolean)
            .sort()
        : [];
}

/** The first reason why the approved baseline is not the one this latch stopped at. */
function findContinuationBaselineMismatch(
    guardDetails: Record<string, unknown>,
    baseline: ReviewCycleContinuationArtifact['baseline']
): string | null {
    if (
        guardDetails.total_non_test_review_count !== baseline.total_non_test_review_count
        || guardDetails.failed_non_test_review_count !== baseline.failed_non_test_review_count
    ) {
        return 'review-cycle continuation baseline does not match the latched review counts';
    }
    const latchedExcludedReviewTypes = normalizeReviewTypeList(guardDetails.excluded_review_types);
    const continuationExcludedReviewTypes = normalizeReviewTypeList(baseline.excluded_review_types);
    if (latchedExcludedReviewTypes.join('\n') !== continuationExcludedReviewTypes.join('\n')) {
        return 'review-cycle continuation excluded review types do not match the latch';
    }

    const violations = Array.isArray(guardDetails.violations)
        ? guardDetails.violations.filter(isPlainRecord)
        : [];
    if (violations.length === 0) {
        return 'review-cycle latch has no authenticated guard violations';
    }
    for (const violation of violations) {
        const metric = String(violation.metric || '').trim();
        const expectedLimit = metric === 'total_non_test_review_count'
            ? baseline.max_total_non_test_reviews
            : metric === 'failed_non_test_review_count'
                ? baseline.max_failed_non_test_reviews
                : null;
        if (expectedLimit == null || violation.limit !== expectedLimit) {
            return `review-cycle continuation limit does not match latched violation ${metric || 'unknown'}`;
        }
    }
    return null;
}

function findReviewCycleLatchEvent(
    timeline: TimelineEventEntry[], site: number, latchEvidence: SplitRequiredLatchEvidence
): TimelineEventEntry | undefined {
    const namesLatch = matchLatchArtifact(latchEvidence);
    return findLatestSplitEvent(timeline, site, (event) => (
        event.event_type === 'SPLIT_REQUIRED_LATCHED' && namesLatch(event.details || {})
    ));
}

/** The first reason why the approval does not follow this latch as its one unused continuation. */
function findContinuationEventDefect(
    timeline: TimelineEventEntry[],
    latchEvidence: SplitRequiredLatchEvidence,
    continuation: Pick<ReviewCycleContinuationAssessment, 'artifact_path' | 'artifact_sha256'>
): string | null {
    const latchEvent = findReviewCycleLatchEvent(timeline, 682, latchEvidence);
    if (!latchEvent) {
        return 'review-cycle latch event is missing';
    }
    const normalizedLatchPath = normalizePath(latchEvidence.artifact_path);
    const normalizedContinuationPath = normalizePath(continuation.artifact_path);
    const approvalEvent = timeline.find((event) => {
        countNextStepWork('visit:next-step-split-required-latch:event:693');
        const details = event.details || {};
        return event.sequence > latchEvent.sequence
            && event.event_type === 'REVIEW_CYCLE_CONTINUATION_APPROVED'
            && String(details.artifact_sha256 || '').toLowerCase() === continuation.artifact_sha256
            && normalizePath(String(details.artifact_path || '')) === normalizedContinuationPath;
    });
    if (!approvalEvent) {
        return 'review-cycle continuation approval does not follow the bound split-required latch';
    }
    const continuationAlreadyConsumed = timeline.some((event) => {
        countNextStepWork('visit:next-step-split-required-latch:event:703');
        const details = event.details || {};
        const nextStatus = String(details.new_status || '').trim();
        return event.sequence > approvalEvent.sequence
            && event.event_type === 'SPLIT_REQUIRED_CLEARED'
            && String(details.previous_status || '') === SPLIT_REQUIRED_STATUS
            && (nextStatus === 'IN_PROGRESS' || nextStatus === 'IN_REVIEW')
            && String(details.reason || '') === 'review_cycle_continuation_approved'
            && String(details.guard_kind || '') === 'review_cycle'
            && String(details.latch_artifact_sha256 || '').toLowerCase() === latchEvidence.artifact_sha256
            && normalizePath(String(details.latch_artifact_path || '')) === normalizedLatchPath
            && String(details.continuation_artifact_sha256 || '').toLowerCase() === continuation.artifact_sha256
            && normalizePath(String(details.continuation_artifact_path || '')) === normalizedContinuationPath;
    });
    return continuationAlreadyConsumed
        ? 'review-cycle continuation was already consumed for the current split-required latch'
        : null;
}

export function assessReviewCycleContinuationSplitLatchClearance(params: {
    eventsRoot: string;
    taskId: string;
    latchEvidence: SplitRequiredLatchEvidence;
    continuationAssessment: ReviewCycleContinuationAssessment | null;
}): ReviewCycleContinuationSplitLatchClearance {
    const invalid = (reason: string): ReviewCycleContinuationSplitLatchClearance => ({
        valid: false,
        reason,
        resume_status: null
    });
    const continuation = params.continuationAssessment;
    if (
        !params.latchEvidence.valid
        || params.latchEvidence.guard_kind !== 'review_cycle'
        || !params.latchEvidence.artifact_sha256
    ) {
        return invalid('split-required latch is not a valid review-cycle latch');
    }
    if (
        continuation?.status !== 'ACTIVE'
        || !continuation.artifact
        || !continuation.artifact_sha256
    ) {
        return invalid('review-cycle continuation evidence is not active');
    }

    const latchArtifact = safeReadJson(params.latchEvidence.artifact_path);
    const statusSync = isPlainRecord(latchArtifact?.status_sync) ? latchArtifact.status_sync : null;
    const guardDetails = isPlainRecord(latchArtifact?.guard_details) ? latchArtifact.guard_details : null;
    if (!statusSync || !guardDetails) {
        return invalid('review-cycle latch status or guard details are missing');
    }
    const previousStatus = String(statusSync.previous_status || '').trim().toUpperCase();
    if (previousStatus !== 'IN_PROGRESS' && previousStatus !== 'IN_REVIEW') {
        return invalid(`review-cycle latch previous active status is invalid (${previousStatus || 'missing'})`);
    }
    const baselineMismatch = findContinuationBaselineMismatch(guardDetails, continuation.artifact.baseline);
    if (baselineMismatch) {
        return invalid(baselineMismatch);
    }

    const timelineErrors: string[] = [];
    const timeline = readSplitTimeline(params.eventsRoot, params.taskId, timelineErrors);
    if (timelineErrors.length > 0) {
        return invalid(`review-cycle latch timeline is unreadable (${timelineErrors.join('; ')})`);
    }
    const eventDefect = findContinuationEventDefect(timeline, params.latchEvidence, continuation);
    if (eventDefect) {
        return invalid(eventDefect);
    }

    return {
        valid: true,
        reason: 'active one-shot continuation is bound to the current review-cycle latch',
        resume_status: previousStatus
    };
}

export function isReviewCycleContinuationClearance(
    details: Record<string, unknown>, currentStatus: string, latchSha: string | null, latchPath: string
): boolean {
    return !!latchSha && (currentStatus === 'IN_PROGRESS' || currentStatus === 'IN_REVIEW')
        && details.previous_status === SPLIT_REQUIRED_STATUS && String(details.new_status || '').trim() === currentStatus
        && details.reason === 'review_cycle_continuation_approved' && details.guard_kind === 'review_cycle'
        && String(details.latch_artifact_sha256 || '').toLowerCase() === latchSha
        && normalizePath(details.latch_artifact_path) === latchPath
        && typeof details.continuation_artifact_sha256 === 'string' && details.continuation_artifact_sha256.length > 0
        && typeof details.continuation_artifact_path === 'string' && details.continuation_artifact_path.length > 0;
}

export function hasReviewCycleContinuationClearedEvidence(params: {
    eventsRoot: string;
    taskId: string;
    currentStatus: string;
    latchEvidence: SplitRequiredLatchEvidence;
}): boolean {
    if (
        !params.latchEvidence.valid
        || params.latchEvidence.guard_kind !== 'review_cycle'
        || !params.latchEvidence.artifact_sha256
    ) {
        return false;
    }
    const currentStatus = readTaskQueueStatusToken(params.currentStatus);
    if (currentStatus !== 'IN_PROGRESS' && currentStatus !== 'IN_REVIEW') {
        return false;
    }
    const timelineErrors: string[] = [];
    const timeline = readSplitTimeline(params.eventsRoot, params.taskId, timelineErrors);
    if (timelineErrors.length > 0) {
        return false;
    }
    const latchEvent = findReviewCycleLatchEvent(timeline, 754, params.latchEvidence);
    if (!latchEvent) {
        return false;
    }
    const normalizedLatchPath = normalizePath(params.latchEvidence.artifact_path);
    return timeline.some((event) => {
        countNextStepWork('visit:next-step-split-required-latch:event:764');
        return event.sequence > latchEvent.sequence
            && event.event_type === 'SPLIT_REQUIRED_CLEARED'
            && isReviewCycleContinuationClearance(event.details || {}, currentStatus, params.latchEvidence.artifact_sha256, normalizedLatchPath);
    });
}
