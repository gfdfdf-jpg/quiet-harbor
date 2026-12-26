import { writeFileAtomically } from '../../../../core/filesystem';
import type { ReviewExecutionRuntimeBindings } from '../context/review-context-runtime-validation';
import { readDependencyTimelineEvents } from '../result/review-dependency-timeline';
import type { describeUnusedReviewOutput } from '../result/review-unused-output';
import { getStringField } from './review-launch-artifact-fields';
import {
    emitReviewerLaunchFailedEventAsync,
    fileSha256,
    gateHelpers,
    normalizePath,
    writeReviewArtifactJson,
    type ReviewDependencyTimelineEvent
} from './review-launch-entrypoints';
import {
    assertTaskTimelineIntegrity,
    countMatchingReviewerLaunchFailedEvents,
    type ReviewerLaunchFailure
} from './review-launch-failure-evidence';

/** The control artifact of a started attempt; its text is what a failure without telemetry restores. */
export interface StartedLaunchArtifact {
    readonly launchArtifactPath: string;
    readonly originalArtifactText: string;
    readonly artifact: Record<string, unknown>;
}

interface ReviewerLaunchFailedTransition {
    artifactPath: string;
    originalArtifactText: string;
    failedArtifact: Record<string, unknown>;
    recoveringPersistedFailure: boolean;
    reviewType: string;
    emitFailedEvent: (failedArtifactSha256: string) => Promise<void>;
    validatePostAppendFailedEventEvidence: () => void;
    getMatchingFailedEventCount: (failedArtifactSha256: string) => number;
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function throwAfterFreshArtifactRollback(
    { artifactPath, originalArtifactText }: ReviewerLaunchFailedTransition,
    failureMessage: string,
    restoredMessage: string
): never {
    try {
        writeFileAtomically(artifactPath, originalArtifactText, { encoding: 'utf8' });
    } catch (rollbackError) {
        throw new Error(
            `${failureMessage} The delegation-started artifact rollback also failed: ` +
            `${getErrorMessage(rollbackError)}.`
        );
    }
    throw new Error(`${failureMessage} ${restoredMessage}`);
}

function isFailedEventRecorded(matchingEventCount: number, reviewType: string): boolean {
    if (matchingEventCount > 1) {
        throw new Error(
            `Reviewer launch failure requires exactly one REVIEWER_LAUNCH_FAILED event for '${reviewType}'.`
        );
    }
    return matchingEventCount === 1;
}

export async function persistReviewerLaunchFailedTransition(options: ReviewerLaunchFailedTransition): Promise<string> {
    const { reviewType, getMatchingFailedEventCount } = options;
    if (typeof getMatchingFailedEventCount !== 'function') {
        throw new Error(
            `Reviewer launch failure requires an authenticated failed-event count callback for ` +
            `'${reviewType}'.`
        );
    }
    if (typeof options.validatePostAppendFailedEventEvidence !== 'function') {
        throw new Error(
            `Reviewer launch failure requires authenticated post-append timeline integrity validation for ` +
            `'${reviewType}'.`
        );
    }
    if (!options.recoveringPersistedFailure) {
        writeReviewArtifactJson(options.artifactPath, options.failedArtifact);
    }
    const failedArtifactSha256 = fileSha256(options.artifactPath) || '';
    if (!failedArtifactSha256) {
        if (!options.recoveringPersistedFailure) {
            writeFileAtomically(options.artifactPath, options.originalArtifactText, { encoding: 'utf8' });
        }
        throw new Error(
            `Reviewer launch failure requires a hashable failed launch artifact for '${reviewType}'.`
        );
    }
    if (isFailedEventRecorded(getMatchingFailedEventCount(failedArtifactSha256), reviewType)) {
        return failedArtifactSha256;
    }

    let appendFailure: unknown = null;
    try {
        await options.emitFailedEvent(failedArtifactSha256);
    } catch (error) {
        appendFailure = error;
    }
    try {
        options.validatePostAppendFailedEventEvidence();
    } catch (error) {
        const integrityFailureMessage =
            `Reviewer launch failure cannot authenticate post-append task timeline integrity for ` +
            `'${reviewType}'. Cause: ${getErrorMessage(error)}.`;
        if (options.recoveringPersistedFailure) {
            throw new Error(
                `${integrityFailureMessage} The recoverable failed artifact was retained so the same ` +
                'terminal transition can be retried.'
            );
        }
        return throwAfterFreshArtifactRollback(
            options,
            integrityFailureMessage,
            'The original delegation-started artifact was restored.'
        );
    }
    if (isFailedEventRecorded(getMatchingFailedEventCount(failedArtifactSha256), reviewType)) {
        return failedArtifactSha256;
    }

    const appendFailureSuffix = appendFailure
        ? ` Cause: ${getErrorMessage(appendFailure)}`
        : '';
    if (options.recoveringPersistedFailure) {
        throw new Error(
            `Reviewer launch failure requires REVIEWER_LAUNCH_FAILED telemetry for '${reviewType}'. ` +
            'The recoverable failed artifact was retained so the same terminal transition can be retried.' +
            appendFailureSuffix
        );
    }
    return throwAfterFreshArtifactRollback(
        options,
        `Reviewer launch failure requires REVIEWER_LAUNCH_FAILED telemetry for '${reviewType}'. ` +
        `Telemetry persistence failed.${appendFailureSuffix}`,
        'The original delegation-started artifact was restored because telemetry could not be persisted.'
    );
}

/** Persist the failed artifact and its telemetry as one transition; returns the published artifact digest. */
export async function publishReviewerLaunchFailure(
    repoRoot: string,
    { artifact, launchArtifactPath, originalArtifactText }: StartedLaunchArtifact,
    failure: ReviewerLaunchFailure,
    unusedOutput: ReturnType<typeof describeUnusedReviewOutput>,
    reviewExecutionBindings: ReviewExecutionRuntimeBindings,
    timelinePath: string,
    initialTimelineEvents: readonly ReviewDependencyTimelineEvent[]
): Promise<string> {
    const { identity, failureReason, launchFailedAtUtc } = failure;
    let timelineEvents = initialTimelineEvents;
    return await persistReviewerLaunchFailedTransition({
        artifactPath: launchArtifactPath,
        originalArtifactText,
        failedArtifact: failure.isPersisted
            ? artifact
            : {
                ...artifact,
                attestation_state: 'launch_failed',
                launch_failure_reason: failureReason,
                launch_failed_at_utc: launchFailedAtUtc,
                launch_failure_recorded_by: 'record-reviewer-launch-failed'
            },
        recoveringPersistedFailure: failure.isPersisted,
        reviewType: identity.reviewType,
        getMatchingFailedEventCount: (artifactSha256) =>
            countMatchingReviewerLaunchFailedEvents(timelineEvents, failure, artifactSha256),
        validatePostAppendFailedEventEvidence: () => {
            assertTaskTimelineIntegrity(timelinePath, identity.taskId, identity.reviewType);
            timelineEvents = readDependencyTimelineEvents(timelinePath);
        },
        emitFailedEvent: async (artifactSha256) => {
            await emitReviewerLaunchFailedEventAsync(
                gateHelpers.joinOrchestratorPath(repoRoot, ''),
                identity.taskId,
                identity.reviewType,
                identity.reviewerExecutionMode,
                identity.reviewerIdentity,
                identity.reviewContextSha256,
                getStringField(artifact, 'routing_event_sha256', 'routingEventSha256'),
                {
                    launchDetails: {
                        reviewer_launch_attempt_id: failure.reviewerLaunchAttemptId,
                        reviewer_launch_artifact_path: normalizePath(launchArtifactPath),
                        reviewer_launch_artifact_sha256: artifactSha256,
                        provider_invocation_id: failure.providerInvocationId || null,
                        controller_invocation_id: failure.controllerInvocationId || null,
                        delegation_started_at_utc: failure.delegationStartedAtUtc,
                        launch_failed_at_utc: launchFailedAtUtc,
                        launch_failure_reason: failureReason,
                        failure_reason: failureReason,
                        ...unusedOutput,
                        ...reviewExecutionBindings
                    }
                }
            );
        }
    });
}
