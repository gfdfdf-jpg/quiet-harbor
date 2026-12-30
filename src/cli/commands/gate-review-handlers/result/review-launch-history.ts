import * as path from 'node:path';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { getStringField } from '../launch/review-launch-artifact-fields';

interface ReviewerLaunchAttemptBinding {
    attemptId: string;
    reviewType: string;
    reviewerIdentity: string;
    reviewContextSha256: string;
    artifactPath: string;
    artifactSha256: string;
}

export function getReviewTaskTimelinePath(repoRoot: string, taskId: string): string {
    return gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
}

/** An event read from the timeline or just appended to it. */
export type RecordedTimelineEvent = { integrity?: { event_sha256?: unknown } | null } | null | undefined;

export function getTimelineEventSha256(event: RecordedTimelineEvent): string {
    return String(event?.integrity?.event_sha256 || '').trim().toLowerCase();
}

/** The attempt an invocation attests: its launch attempt, else its provider invocation, else the event itself. */
export function getAttestedReviewerAttemptId(invocation: ReviewDependencyTimelineEvent | null | undefined): string {
    return getStringField(
        invocation?.details || {},
        'reviewer_launch_attempt_id',
        'reviewerLaunchAttemptId',
        'provider_invocation_id',
        'providerInvocationId'
    ) || getTimelineEventSha256(invocation);
}

export function normalizeArtifactPathForComparison(value: string): string {
    if (!String(value || '').trim()) {
        return '';
    }
    const normalized = gateHelpers.normalizePath(path.resolve(value));
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function readLaunchAttemptBinding(
    launchArtifact: Record<string, unknown>,
    launchArtifactPath: string,
    launchArtifactSha256: string
): ReviewerLaunchAttemptBinding | null {
    const attemptId = getStringField(
        launchArtifact,
        'reviewer_launch_attempt_id',
        'reviewerLaunchAttemptId'
    ).toLowerCase();
    const reviewType = getStringField(launchArtifact, 'review_type', 'reviewType').toLowerCase();
    const reviewerIdentity = getStringField(launchArtifact, 'reviewer_identity', 'reviewerIdentity');
    const reviewContextSha256 = getStringField(
        launchArtifact,
        'review_context_sha256',
        'reviewContextSha256'
    ).toLowerCase();
    if (!attemptId || !reviewType || !reviewerIdentity || !reviewContextSha256) {
        return null;
    }
    return {
        attemptId,
        reviewType,
        reviewerIdentity,
        reviewContextSha256,
        artifactPath: normalizeArtifactPathForComparison(launchArtifactPath),
        artifactSha256: launchArtifactSha256.toLowerCase()
    };
}

function isSignedLaunchAttemptEvent(
    event: ReviewDependencyTimelineEvent,
    eventType: string,
    binding: ReviewerLaunchAttemptBinding
): boolean {
    const details = event.details;
    return event.event_type === eventType
        && !!details
        && !!event.integrity
        && getStringField(details, 'reviewer_launch_attempt_id', 'reviewerLaunchAttemptId').toLowerCase()
            === binding.attemptId
        && getStringField(details, 'review_type', 'reviewType').toLowerCase() === binding.reviewType
        && getStringField(details, 'reviewer_identity', 'reviewerIdentity') === binding.reviewerIdentity
        && getStringField(details, 'review_context_sha256', 'reviewContextSha256').toLowerCase()
            === binding.reviewContextSha256
        && normalizeArtifactPathForComparison(
            getStringField(details, 'reviewer_launch_artifact_path', 'reviewerLaunchArtifactPath')
        ) === binding.artifactPath
        && getStringField(details, 'reviewer_launch_artifact_sha256', 'reviewerLaunchArtifactSha256').toLowerCase()
            === binding.artifactSha256;
}

export function findCompletedReviewerLaunchAttempt(
    timelineEvents: ReviewDependencyTimelineEvent[],
    launchArtifact: Record<string, unknown>,
    launchArtifactPath: string,
    launchArtifactSha256: string
): ReviewDependencyTimelineEvent | null {
    const binding = readLaunchAttemptBinding(launchArtifact, launchArtifactPath, launchArtifactSha256);
    return binding
        ? timelineEvents.find((event) => isSignedLaunchAttemptEvent(event, 'REVIEWER_LAUNCH_COMPLETED', binding)) || null
        : null;
}

/** Whether the launch was failed only because its findings report was rejected. */
export function isLaunchFailedByFindingsValidation(launchArtifact: Record<string, unknown>): boolean {
    return getStringField(launchArtifact, 'attestation_state', 'attestationState') === 'launch_failed'
        && getStringField(launchArtifact, 'launch_failure_stage', 'launchFailureStage') === 'review_findings_validation';
}

/** The launch failure recorded for a rejected findings report, bound to the same rejected validation artifact. */
export function hasRecordedReviewerLaunchFailure(
    timelineEvents: ReviewDependencyTimelineEvent[],
    launchArtifact: Record<string, unknown>,
    launchArtifactPath: string,
    launchArtifactSha256: string
): boolean {
    const binding = readLaunchAttemptBinding(launchArtifact, launchArtifactPath, launchArtifactSha256);
    const validationArtifactPath = normalizeArtifactPathForComparison(getStringField(
        launchArtifact,
        'review_findings_validation_artifact_path',
        'reviewFindingsValidationArtifactPath'
    ));
    const validationArtifactSha256 = getStringField(
        launchArtifact,
        'review_findings_validation_artifact_sha256',
        'reviewFindingsValidationArtifactSha256'
    ).toLowerCase();
    return !!binding && !!validationArtifactPath && !!validationArtifactSha256
        && timelineEvents.some((event) => isSignedLaunchAttemptEvent(event, 'REVIEWER_LAUNCH_FAILED', binding)
            && getStringField(event.details || {}, 'launch_failure_stage', 'launchFailureStage')
                === 'review_findings_validation'
            && getStringField(
                event.details || {},
                'review_findings_validation_artifact_sha256',
                'reviewFindingsValidationArtifactSha256'
            ).toLowerCase() === validationArtifactSha256
            && normalizeArtifactPathForComparison(getStringField(
                event.details || {},
                'review_findings_validation_artifact_path',
                'reviewFindingsValidationArtifactPath'
            )) === validationArtifactPath);
}
