import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainRecord } from '../../../../core/records';
import { resolveLaunchBindingReviewerIdentity } from '../../../../gate-runtime/review/reviewer-identity-contract';
import { inspectTaskEventFile } from '../../../../gate-runtime/task-events-integrity';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import { isAuthenticatedReviewRestartBoundary } from '../../../../gates/review/review-restart-boundary';
import { normalizePath } from '../../../../gates/shared/helpers';
import { getStringField } from '../support/review-handler-common';
import { buildReviewerLaunchBindingSha256 } from './review-launch-input-attestation';
import { reviewerLaunchPathsEqual } from './reviewer-launch-lane-transaction';

/** What a launch artifact states about the event that prepared its attempt. */
interface PreparedLaunchClaim {
    taskId: string;
    reviewType: string;
    launchArtifactPath: string;
    attemptId: string;
    reviewerExecutionMode: string;
    reviewerIdentity: string;
    reviewContextSha256: string;
    routingEventSha256: string;
    reviewerPromptSha256: string;
    launchBindingSha256: string;
    preparedEventSha256: string;
    preparedTaskSequence: number;
}

/** Null when the artifact belongs to another lane, lacks a binding, or its launch binding hash does not add up. */
function readPreparedLaunchClaim(
    taskId: string,
    reviewType: string,
    launchArtifactPath: string,
    launchArtifact: Record<string, unknown>
): PreparedLaunchClaim | null {
    const field = (key: string, camelKey: string): string => getStringField(launchArtifact, key, camelKey);
    const attemptId = field('reviewer_launch_attempt_id', 'reviewerLaunchAttemptId').toLowerCase();
    const preparedEventSha256 = field('prepared_launch_event_sha256', 'preparedLaunchEventSha256').toLowerCase();
    const preparedTaskSequence = Number(
        launchArtifact.prepared_launch_event_task_sequence
        ?? launchArtifact.preparedLaunchEventTaskSequence
        ?? 0
    );
    const reviewerExecutionMode = field('reviewer_execution_mode', 'reviewerExecutionMode');
    const reviewerIdentity = field('reviewer_identity', 'reviewerIdentity');
    const launchBindingReviewerIdentity = resolveLaunchBindingReviewerIdentity({
        taskId,
        reviewType,
        artifactReviewerIdentity: reviewerIdentity,
        plannedReviewerIdentity: field('planned_reviewer_identity', 'plannedReviewerIdentity')
    });
    const reviewContextSha256 = field('review_context_sha256', 'reviewContextSha256').toLowerCase();
    const routingEventSha256 = field('routing_event_sha256', 'routingEventSha256').toLowerCase();
    const reviewerPromptSha256 = field('reviewer_prompt_sha256', 'reviewerPromptSha256').toLowerCase();
    const launchBindingSha256 = field('launch_binding_sha256', 'launchBindingSha256').toLowerCase();
    if (
        !taskId
        || !reviewType
        || field('task_id', 'taskId') !== taskId
        || field('review_type', 'reviewType').toLowerCase() !== reviewType
        || !attemptId
        || reviewerExecutionMode !== 'delegated_subagent'
        || !reviewerIdentity
        || !launchBindingReviewerIdentity
        || !/^[0-9a-f]{64}$/.test(reviewContextSha256)
        || !/^[0-9a-f]{64}$/.test(routingEventSha256)
        || !/^[0-9a-f]{64}$/.test(reviewerPromptSha256)
        || !/^[0-9a-f]{64}$/.test(launchBindingSha256)
        || buildReviewerLaunchBindingSha256({
            taskId,
            reviewType,
            reviewerExecutionMode,
            reviewerIdentity: launchBindingReviewerIdentity,
            reviewContextSha256,
            routingEventSha256,
            reviewerPromptSha256
        }) !== launchBindingSha256
        || !/^[0-9a-f]{64}$/.test(preparedEventSha256)
        || !Number.isInteger(preparedTaskSequence)
        || preparedTaskSequence <= 0
    ) {
        return null;
    }
    return {
        taskId, reviewType, attemptId, reviewerExecutionMode, reviewContextSha256, routingEventSha256,
        reviewerPromptSha256, launchBindingSha256, preparedEventSha256, preparedTaskSequence,
        launchArtifactPath: normalizePath(path.resolve(launchArtifactPath)),
        reviewerIdentity: launchBindingReviewerIdentity
    };
}

function readTimelineRecords(timelinePath: string): Record<string, unknown>[] {
    return fs.readFileSync(timelinePath, 'utf8')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .flatMap((line) => {
            try {
                const event = JSON.parse(line) as Record<string, unknown>;
                return [event];
            } catch {
                return [];
            }
        });
}

function isLanePreparedEvent(event: Record<string, unknown>, taskId: string, reviewType: string): boolean {
    const details = isPlainRecord(event.details) ? event.details : {};
    return String(event.event_type || '').trim() === 'REVIEWER_LAUNCH_PREPARED'
        && String(event.task_id || '').trim() === taskId
        && String(event.outcome || '').trim() === 'INFO'
        && String(event.actor || '').trim() === 'orchestrator'
        && String(details.task_id || '').trim() === taskId
        && String(details.review_type || '').trim().toLowerCase() === reviewType;
}

function isClaimedPreparedEvent(event: Record<string, unknown>, claim: PreparedLaunchClaim): boolean {
    const details = isPlainRecord(event.details) ? event.details : {};
    const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
    return isLanePreparedEvent(event, claim.taskId, claim.reviewType)
        && String(details.reviewer_execution_mode || '').trim() === claim.reviewerExecutionMode
        && String(details.reviewer_identity || '').trim() === claim.reviewerIdentity
        && String(details.review_context_sha256 || '').trim().toLowerCase() === claim.reviewContextSha256
        && String(details.routing_event_sha256 || '').trim().toLowerCase() === claim.routingEventSha256
        && String(details.reviewer_prompt_sha256 || '').trim().toLowerCase() === claim.reviewerPromptSha256
        && String(details.launch_binding_sha256 || '').trim().toLowerCase() === claim.launchBindingSha256
        && normalizePath(String(details.reviewer_launch_artifact_path || '').trim()) === claim.launchArtifactPath
        && String(details.reviewer_launch_attempt_id || '').trim().toLowerCase() === claim.attemptId
        && Number(integrity.task_sequence) === claim.preparedTaskSequence
        && String(integrity.event_sha256 || '').trim().toLowerCase() === claim.preparedEventSha256;
}

export function isReviewerLaunchAttemptSupersededByAuthenticatedRestart(
    timelinePath: string,
    taskId: string,
    reviewType: string,
    launchArtifactPath: string,
    launchArtifact: Record<string, unknown>,
    onAuthenticatedSupersession?: (preparedEvidence: Record<string, unknown>) => void
): boolean {
    const normalizedTaskId = taskId.trim();
    const normalizedReviewType = reviewType.trim().toLowerCase();
    const claim = readPreparedLaunchClaim(normalizedTaskId, normalizedReviewType, launchArtifactPath, launchArtifact);
    if (!claim || !fs.existsSync(timelinePath)
        || !inspectTaskEventFile(timelinePath, normalizedTaskId).status.startsWith('PASS')) {
        return false;
    }

    const events = readTimelineRecords(timelinePath);
    const preparedEvent = events.find((event) => isClaimedPreparedEvent(event, claim));
    if (!preparedEvent) {
        return false;
    }
    const latestRestartSequence = events.reduce((latestSequence, event) => {
        if (!isAuthenticatedReviewRestartBoundary(
            event,
            normalizedTaskId,
            normalizedReviewType,
            claim.preparedTaskSequence
        )) {
            return latestSequence;
        }
        const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
        return Math.max(latestSequence, Number(integrity.task_sequence) || 0);
    }, 0);
    if (latestRestartSequence <= claim.preparedTaskSequence) {
        return false;
    }
    const hasCurrentPreparedAttempt = events.some((event) => {
        const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
        return isLanePreparedEvent(event, normalizedTaskId, normalizedReviewType)
            && Number(integrity.task_sequence) > latestRestartSequence;
    });
    if (hasCurrentPreparedAttempt) return false;
    onAuthenticatedSupersession?.(preparedEvent.details as Record<string, unknown>);
    return true;
}

/**
 * 'contradicted': the history names another attempt as the current one at this path, or other digests for this attempt,
 * so the file is lost control.
 * 'unrecorded': the history never saw this attempt. Its preparation was interrupted and no reviewer can have started.
 */
export type LaunchAttemptStanding = 'recorded' | 'contradicted' | 'unrecorded';

/**
 * The signed history alone decides which attempt of a lane is current: the newest one prepared since its last restart.
 * The navigator and the launch gates both ask here, so they cannot send the agent to each other.
 */
export function getLaunchAttemptStanding(
    { taskId, reviewType, timelineEvents }: {
        readonly taskId: string; readonly reviewType: string; readonly timelineEvents: ReviewDependencyTimelineEvent[];
    },
    launchArtifact: Record<string, unknown>,
    launchArtifactPath?: string
): LaunchAttemptStanding {
    const attemptIdOf = (record: Record<string, unknown> | null): string => (
        getStringField(record ?? {}, 'reviewer_launch_attempt_id', 'reviewerLaunchAttemptId').toLowerCase()
    );
    const attemptId = attemptIdOf(launchArtifact);
    const isRestart = (event: ReviewDependencyTimelineEvent): boolean => {
        try {
            return !!event.integrity
                && isAuthenticatedReviewRestartBoundary(event as unknown as Record<string, unknown>, taskId, reviewType);
        } catch {
            // A restart whose lanes cannot be read retires nothing.
            return false;
        }
    };
    const restartSequence = timelineEvents.reduce((latest, event) => isRestart(event) ? event.sequence : latest, -1);
    const prepared = timelineEvents.filter((event) => event.event_type === 'REVIEWER_LAUNCH_PREPARED'
        && getStringField(event.details ?? {}, 'review_type', 'reviewType').toLowerCase() === reviewType);
    const newest = prepared.at(-1);
    const current = newest && newest.sequence > restartSequence ? newest : null;
    const currentAttemptId = attemptIdOf(current?.details ?? null);
    if (attemptId && attemptId === currentAttemptId) {
        return Object.entries(current?.details ?? {})
            .every(([field, value]) => !field.endsWith('_sha256') || launchArtifact[field] === value) ? 'recorded' : 'contradicted';
    }
    if (!attemptId || (current && !currentAttemptId)) return 'recorded';
    const currentPath = getStringField(current?.details ?? {}, 'reviewer_launch_artifact_path', 'reviewerLaunchArtifactPath');
    const isCurrentPath = current !== null
        && (launchArtifactPath === undefined || reviewerLaunchPathsEqual(currentPath, launchArtifactPath));
    if (prepared.some((event) => attemptIdOf(event.details) === attemptId)) return isCurrentPath ? 'contradicted' : 'recorded';
    // A new preparation can be interrupted only after the current attempt has failed or its result was recorded.
    const currentIsOver = timelineEvents.some((event) => attemptIdOf(event.details) === currentAttemptId && (
        event.event_type === 'REVIEWER_LAUNCH_FAILED' || (event.event_type === 'REVIEWER_LAUNCH_COMPLETED'
            && isCompletedReviewerLaunchAttemptConsumed(timelineEvents, event.details ?? {}))
    ));
    return isCurrentPath && !currentIsOver ? 'contradicted' : 'unrecorded';
}

export function isCompletedReviewerLaunchAttemptConsumed(
    timelineEvents: ReviewDependencyTimelineEvent[],
    launchArtifact: Record<string, unknown>
): boolean {
    const attemptId = getStringField(
        launchArtifact,
        'reviewer_launch_attempt_id',
        'reviewerLaunchAttemptId'
    ).toLowerCase();
    const reviewType = getStringField(launchArtifact, 'review_type', 'reviewType').toLowerCase();
    const reviewerIdentity = getStringField(
        launchArtifact,
        'reviewer_identity',
        'reviewerIdentity'
    );
    const reviewContextSha256 = getStringField(
        launchArtifact,
        'review_context_sha256',
        'reviewContextSha256'
    ).toLowerCase();
    if (!attemptId || !reviewType || !reviewerIdentity || !reviewContextSha256) {
        return false;
    }

    const completionEvent = timelineEvents.find((event) => {
        if (event.event_type !== 'REVIEWER_LAUNCH_COMPLETED' || !event.details) {
            return false;
        }
        return getStringField(
            event.details,
            'reviewer_launch_attempt_id',
            'reviewerLaunchAttemptId'
        ).toLowerCase() === attemptId
            && getStringField(event.details, 'review_type', 'reviewType').toLowerCase() === reviewType
            && getStringField(event.details, 'reviewer_identity', 'reviewerIdentity') === reviewerIdentity
            && getStringField(
                event.details,
                'review_context_sha256',
                'reviewContextSha256'
            ).toLowerCase() === reviewContextSha256;
    });
    if (!completionEvent) {
        return false;
    }

    return timelineEvents.some((event) => {
        if (
            event.sequence <= completionEvent.sequence
            || event.event_type !== 'REVIEW_RECORDED'
            || !event.details
        ) {
            return false;
        }
        return getStringField(event.details, 'review_type', 'reviewType').toLowerCase() === reviewType
            && getStringField(event.details, 'reviewer_identity', 'reviewerIdentity') === reviewerIdentity
            && getStringField(
                event.details,
                'review_context_sha256',
                'reviewContextSha256'
            ).toLowerCase() === reviewContextSha256;
    });
}
