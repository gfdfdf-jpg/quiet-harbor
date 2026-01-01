import {
    normalizeCompatibilityReviewerExecutionMode,
    type ReviewDependencyTimelineEvent
} from './review-launch-entrypoints';
import {
    reviewerIdentityMatchesDelegatedLaunchCycle
} from '../../../../gate-runtime/review/reviewer-identity-contract';
import type { ReviewerLaunchIdentity } from './reviewer-launch-attempt';

interface ReviewerLaunchEventCycle extends ReviewerLaunchIdentity {
    reviewerLaunchAttemptId?: string | null;
    minSequenceExclusive: number;
}

type LaunchEventDetails = ReviewDependencyTimelineEvent['details'];

function normalizeText(value: unknown): string {
    return String(value || '').trim();
}

function normalizeToken(value: unknown): string {
    return normalizeText(value).toLowerCase();
}

function isEventOfLaunchCycle(details: LaunchEventDetails, cycle: ReviewerLaunchEventCycle): boolean {
    const taskId = normalizeText(cycle.taskId);
    const reviewType = normalizeToken(cycle.reviewType);
    const reviewerLaunchAttemptId = normalizeToken(cycle.reviewerLaunchAttemptId);
    const detailsTaskId = normalizeText(details?.task_id || details?.taskId);
    return (!detailsTaskId || detailsTaskId === taskId)
        && normalizeToken(details?.review_type || details?.reviewType) === reviewType
        && normalizeCompatibilityReviewerExecutionMode(details?.reviewer_execution_mode ?? details?.reviewerExecutionMode) === cycle.reviewerExecutionMode
        && reviewerIdentityMatchesDelegatedLaunchCycle({
            observedIdentity: normalizeText(
                details?.reviewer_session_id ?? details?.reviewerSessionId ?? details?.reviewer_identity ?? details?.reviewerIdentity
            ),
            expectedIdentity: cycle.reviewerIdentity,
            taskId,
            reviewType
        })
        && normalizeToken(details?.review_context_sha256 || details?.reviewContextSha256) === normalizeToken(cycle.reviewContextSha256)
        && normalizeToken(details?.routing_event_sha256 || details?.routingEventSha256) === normalizeToken(cycle.routingEventSha256)
        && (
            !reviewerLaunchAttemptId
            || normalizeToken(details?.reviewer_launch_attempt_id || details?.reviewerLaunchAttemptId) === reviewerLaunchAttemptId
        );
}

/** The latest event of one type that belongs to this launch cycle and also names the expected launch. */
function findLatestLaunchCycleEvent(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    eventType: string,
    cycle: ReviewerLaunchEventCycle,
    namesExpectedLaunch: (event: ReviewDependencyTimelineEvent) => boolean
): ReviewDependencyTimelineEvent | null {
    for (let index = timelineEvents.length - 1; index >= 0; index -= 1) {
        const event = timelineEvents[index];
        if (
            event.event_type === eventType
            && event.sequence > cycle.minSequenceExclusive
            && isEventOfLaunchCycle(event.details, cycle)
            && namesExpectedLaunch(event)
        ) {
            return event;
        }
    }
    return null;
}

function hasDelegationStart(
    details: LaunchEventDetails,
    expected: { providerInvocationId: string; delegationStartedAtUtc: string }
): boolean {
    return normalizeText(
        details?.provider_invocation_id
            || details?.providerInvocationId
            || details?.controller_invocation_id
            || details?.controllerInvocationId
    ) === normalizeText(expected.providerInvocationId)
        && normalizeText(details?.delegation_started_at_utc || details?.delegationStartedAtUtc)
            === normalizeText(expected.delegationStartedAtUtc);
}

function getLaunchArtifactSha256(details: LaunchEventDetails): string {
    return normalizeToken(details?.reviewer_launch_artifact_sha256 || details?.reviewerLaunchArtifactSha256);
}

export function findMatchingReviewerLaunchPreparedEvent(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    options: ReviewerLaunchEventCycle & {
        launchBindingSha256: string;
        preparedLaunchEventSha256: string;
    }
): ReviewDependencyTimelineEvent | null {
    return findLatestLaunchCycleEvent(timelineEvents, 'REVIEWER_LAUNCH_PREPARED', options, ({ details, integrity }) =>
        normalizeToken(details?.launch_binding_sha256 || details?.launchBindingSha256) === normalizeToken(options.launchBindingSha256)
        && integrity?.event_sha256 === normalizeToken(options.preparedLaunchEventSha256)
    );
}

export function findMatchingReviewerDelegationStartedEvent(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    options: ReviewerLaunchEventCycle & {
        launchBindingSha256: string;
        preparedLaunchEventSha256: string;
        reviewerLaunchArtifactSha256?: string | null;
        providerInvocationId: string;
        delegationStartedAtUtc: string;
    }
): ReviewDependencyTimelineEvent | null {
    const reviewerLaunchArtifactSha256 = normalizeToken(options.reviewerLaunchArtifactSha256);
    return findLatestLaunchCycleEvent(timelineEvents, 'REVIEWER_DELEGATION_STARTED', options, ({ details }) =>
        (!reviewerLaunchArtifactSha256 || getLaunchArtifactSha256(details) === reviewerLaunchArtifactSha256)
        && hasDelegationStart(details, options)
    );
}

export function findMatchingReviewerLaunchCompletedEvent(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    options: ReviewerLaunchEventCycle & {
        reviewerLaunchArtifactSha256: string;
        providerInvocationId: string;
        delegationStartedAtUtc: string;
        launchCompletedAtUtc: string;
    }
): ReviewDependencyTimelineEvent | null {
    return findLatestLaunchCycleEvent(timelineEvents, 'REVIEWER_LAUNCH_COMPLETED', options, ({ details }) =>
        getLaunchArtifactSha256(details) === normalizeToken(options.reviewerLaunchArtifactSha256)
        && hasDelegationStart(details, options)
        && normalizeText(details?.launch_completed_at_utc || details?.launchCompletedAtUtc)
            === normalizeText(options.launchCompletedAtUtc)
    );
}
