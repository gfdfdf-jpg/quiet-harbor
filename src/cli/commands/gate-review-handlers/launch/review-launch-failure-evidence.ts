import { sha256RedactedJsonPayload } from '../../../../core/redaction';
import { inspectTaskEventFile } from '../../../../gate-runtime/task-events-integrity';
import {
    findMatchingReviewerDelegationStartedEvent,
    getStringField
} from './review-launch-artifact-fields';
import { fileSha256, type ReviewDependencyTimelineEvent } from './review-launch-entrypoints';
import type { ReviewerLaunchIdentity } from './reviewer-launch-attempt';
import type { ReviewerLaunchInvocation } from './reviewer-launch-transition';

/** The terminal failure of one started attempt, bound to the launch artifact that attempt recorded. */
export interface ReviewerLaunchFailure extends ReviewerLaunchInvocation {
    readonly identity: ReviewerLaunchIdentity;
    readonly reviewerLaunchAttemptId: string;
    readonly delegationStartedAtUtc: string;
    readonly launchFailedAtUtc: string;
    readonly failureReason: string;
    /** The failed artifact is already on disk; only its telemetry may be missing. */
    readonly isPersisted: boolean;
}

function getEventStringField(
    record: Record<string, unknown> | null,
    snakeCaseKey: string,
    camelCaseKey: string
): string {
    return String(record?.[snakeCaseKey] ?? record?.[camelCaseKey] ?? '').trim();
}

export function countMatchingReviewerLaunchFailedEvents(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    failure: ReviewerLaunchFailure,
    reviewerLaunchArtifactSha256: string
): number {
    const { identity } = failure;
    return timelineEvents.filter((event) => {
        const details = event.details;
        const eventIdentity = getEventStringField(details, 'reviewer_identity', 'reviewerIdentity')
            || getEventStringField(details, 'reviewer_session_id', 'reviewerSessionId');
        const eventInvocationId = getEventStringField(details, 'provider_invocation_id', 'providerInvocationId')
            || getEventStringField(details, 'controller_invocation_id', 'controllerInvocationId');
        return /^[0-9a-f]{64}$/.test(event.integrity?.event_sha256 || '')
            && event.event_type === 'REVIEWER_LAUNCH_FAILED'
            && getEventStringField(details, 'task_id', 'taskId') === identity.taskId
            && getEventStringField(details, 'review_type', 'reviewType').toLowerCase() === identity.reviewType
            && getEventStringField(
                details,
                'reviewer_execution_mode',
                'reviewerExecutionMode'
            ) === identity.reviewerExecutionMode
            && eventIdentity === identity.reviewerIdentity
            && getEventStringField(
                details,
                'review_context_sha256',
                'reviewContextSha256'
            ).toLowerCase() === identity.reviewContextSha256
            && getEventStringField(
                details,
                'routing_event_sha256',
                'routingEventSha256'
            ).toLowerCase() === identity.routingEventSha256
            && getEventStringField(
                details,
                'reviewer_launch_attempt_id',
                'reviewerLaunchAttemptId'
            ).toLowerCase() === failure.reviewerLaunchAttemptId.toLowerCase()
            && getEventStringField(
                details,
                'reviewer_launch_artifact_sha256',
                'reviewerLaunchArtifactSha256'
            ).toLowerCase() === reviewerLaunchArtifactSha256.toLowerCase()
            && eventInvocationId === (failure.providerInvocationId || failure.controllerInvocationId)
            && getEventStringField(
                details,
                'delegation_started_at_utc',
                'delegationStartedAtUtc'
            ) === failure.delegationStartedAtUtc
            && getEventStringField(
                details,
                'launch_failed_at_utc',
                'launchFailedAtUtc'
            ) === failure.launchFailedAtUtc
            && getEventStringField(
                details,
                'launch_failure_reason',
                'launchFailureReason'
            ) === failure.failureReason;
    }).length;
}

export function assertTaskTimelineIntegrity(timelinePath: string, taskId: string, reviewType: string): void {
    const timelineIntegrity = inspectTaskEventFile(timelinePath, taskId);
    if (!timelineIntegrity.status.startsWith('PASS')) {
        throw new Error(
            `Reviewer launch failure cannot authenticate task timeline integrity for '${reviewType}': ` +
            `${timelineIntegrity.status}.`
        );
    }
}

/** Undo exactly what record-reviewer-launch-failed adds: the result must hash to the authenticated started artifact. */
function assertFailedArtifactReconstructsStart(
    failedArtifact: Record<string, unknown>,
    startedEvent: ReviewDependencyTimelineEvent | null,
    reviewType: string
): void {
    const reconstructedStartedArtifactBase: Record<string, unknown> = { ...failedArtifact };
    delete reconstructedStartedArtifactBase.launch_failure_reason;
    delete reconstructedStartedArtifactBase.launchFailureReason;
    delete reconstructedStartedArtifactBase.launch_failed_at_utc;
    delete reconstructedStartedArtifactBase.launchFailedAtUtc;
    delete reconstructedStartedArtifactBase.launch_failure_recorded_by;
    delete reconstructedStartedArtifactBase.launchFailureRecordedBy;
    const reconstructedStartedArtifacts: Record<string, unknown>[] = [{
        ...reconstructedStartedArtifactBase,
        attestation_state: 'delegation_started'
    }];
    if (Object.hasOwn(reconstructedStartedArtifactBase, 'attestationState')) {
        const camelCaseStartedArtifact: Record<string, unknown> = {
            ...reconstructedStartedArtifactBase,
            attestationState: 'delegation_started'
        };
        delete camelCaseStartedArtifact.attestation_state;
        reconstructedStartedArtifacts.push(camelCaseStartedArtifact);
    }
    const authenticatedStartedArtifactSha256 = getEventStringField(
        startedEvent?.details ?? null,
        'reviewer_launch_artifact_sha256',
        'reviewerLaunchArtifactSha256'
    ).toLowerCase();
    if (
        !/^[0-9a-f]{64}$/.test(authenticatedStartedArtifactSha256)
        || !reconstructedStartedArtifacts.some((candidate) => (
            sha256RedactedJsonPayload(candidate) === authenticatedStartedArtifactSha256
        ))
    ) {
        throw new Error(
            `Recoverable failed launch artifact does not reconstruct the authenticated ` +
            `delegation-started artifact for '${reviewType}'.`
        );
    }
}

/** Only an attempt with integrity-bearing start telemetry for this launch artifact can be marked failed. */
export function assertAuthenticatedDelegationStart(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    launchArtifactPath: string,
    artifact: Record<string, unknown>,
    failure: ReviewerLaunchFailure
): void {
    const { identity } = failure;
    const currentArtifactSha256 = fileSha256(launchArtifactPath) || '';
    const startedEvent = findMatchingReviewerDelegationStartedEvent(
        timelineEvents,
        {
            ...identity,
            reviewerLaunchAttemptId: failure.reviewerLaunchAttemptId,
            launchBindingSha256: getStringField(
                artifact,
                'launch_binding_sha256',
                'launchBindingSha256'
            ),
            preparedLaunchEventSha256: getStringField(
                artifact,
                'prepared_launch_event_sha256',
                'preparedLaunchEventSha256'
            ),
            reviewerLaunchArtifactSha256: failure.isPersisted
                ? null
                : currentArtifactSha256,
            providerInvocationId: failure.providerInvocationId || failure.controllerInvocationId,
            delegationStartedAtUtc: failure.delegationStartedAtUtc,
            minSequenceExclusive: 0
        }
    );
    if (!/^[0-9a-f]{64}$/.test(startedEvent?.integrity?.event_sha256 || '')) {
        throw new Error(
            `Reviewer launch failure cannot authenticate integrity-bearing start telemetry for '${identity.reviewType}'.`
        );
    }
    if (failure.isPersisted) {
        assertFailedArtifactReconstructsStart(artifact, startedEvent, identity.reviewType);
    }
}

export function assertNoConflictingLaunchFailure(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    launchArtifactPath: string,
    failure: ReviewerLaunchFailure
): void {
    const existingFailedEventsForAttempt = timelineEvents.filter((event) => (
        event.event_type === 'REVIEWER_LAUNCH_FAILED'
        && getEventStringField(
            event.details,
            'reviewer_launch_attempt_id',
            'reviewerLaunchAttemptId'
        ).toLowerCase() === failure.reviewerLaunchAttemptId.toLowerCase()
    ));
    if (existingFailedEventsForAttempt.length > 1) {
        throw new Error(
            'Failed-launch recovery found duplicate REVIEWER_LAUNCH_FAILED telemetry for the same immutable launch attempt.'
        );
    }
    if (existingFailedEventsForAttempt.length === 1) {
        const existingArtifactSha256 = fileSha256(launchArtifactPath) || '';
        if (
            !failure.isPersisted
            || countMatchingReviewerLaunchFailedEvents(timelineEvents, failure, existingArtifactSha256) !== 1
        ) {
            throw new Error(
                'Failed-launch recovery found conflicting REVIEWER_LAUNCH_FAILED telemetry for the same immutable launch attempt.'
            );
        }
    }
}
