import * as fs from 'node:fs';
import { type ParsedOptionsRecord } from '../../shared-command-utils';
import { getStringField } from './review-launch-artifact-fields';
import {
    buildReviewReceiptReviewerProvenance,
    normalizePath,
    resolveCanonicalReviewContextPath,
    type ReviewDependencyTimelineEvent
} from './review-launch-entrypoints';

/** What a reviewer launch gate command names: its options, the task, the review lane and the repository. */
export interface ReviewerLaunchGateRequest {
    readonly options: ParsedOptionsRecord;
    readonly taskId: string;
    readonly reviewType: string;
    readonly repoRoot: string;
}

export function resolveExistingReviewContextPath(
    { options, taskId, reviewType, repoRoot }: ReviewerLaunchGateRequest,
    reviewsRoot: string
): string {
    const contextPath = resolveCanonicalReviewContextPath({
        reviewsRoot,
        taskId,
        reviewType,
        explicitPath: options.reviewContextPath ? String(options.reviewContextPath) : '',
        repoRoot
    });
    if (!fs.existsSync(contextPath) || !fs.statSync(contextPath).isFile()) {
        throw new Error(`Review context artifact not found: ${normalizePath(contextPath)}. Run next-step to recover through fresh ordered reviews; do not reconstruct authenticated context by hand.`);
    }
    return contextPath;
}

/** The identity the attempt was prepared for; an artifact without a recorded plan falls back to its reviewer. */
export function getPlannedReviewerIdentity(launchArtifact: Record<string, unknown>): string {
    return getStringField(
        launchArtifact,
        'planned_reviewer_identity',
        'plannedReviewerIdentity'
    ) || getStringField(
        launchArtifact,
        'reviewer_identity',
        'reviewerIdentity',
        'reviewer_session_id',
        'reviewerSessionId'
    );
}

export interface RecordedReviewerRouting {
    readonly sequence: number;
    readonly eventSha256: string;
}

/** Refuse a reviewer without integrity-backed routing in the current cycle; `gateSubject` names the refusing gate. */
export function requireReviewerRoutingEvent(
    gateSubject: string,
    routingEvent: ReviewDependencyTimelineEvent | null,
    reviewType: string,
    routingReviewerIdentity: string
): RecordedReviewerRouting {
    if (!routingEvent) {
        throw new Error(
            `${gateSubject} requires current-cycle REVIEWER_DELEGATION_ROUTED telemetry for '${reviewType}' ` +
            `and reviewer '${routingReviewerIdentity}'.`
        );
    }
    const routingEventProvenance = buildReviewReceiptReviewerProvenance(routingEvent.event_type, routingEvent.integrity);
    if (!routingEventProvenance) {
        throw new Error(
            `${gateSubject} requires integrity-backed REVIEWER_DELEGATION_ROUTED telemetry for '${reviewType}'.`
        );
    }
    return { sequence: routingEvent.sequence, eventSha256: routingEventProvenance.event_sha256 };
}
