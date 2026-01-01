import * as path from 'node:path';
import { countNextStepWork } from '../../core/next-step-measurement';
import {
    buildPlannedReviewerIdentity,
    reviewerIdentityMatchesDelegatedLaunchCycle
} from '../../gate-runtime/review/reviewer-identity-contract';
import { readTaskTimelineJsonlEntries } from '../../gate-runtime/timeline/task-events-helpers';
import { readTaskTimelineRouteQuery } from '../../gate-runtime/timeline/task-events-integrity';
import { routeInvocationCandidates } from '../../gate-runtime/timeline/task-route-query';
import { readAuthenticatedCompileReplay } from '../review/review-artifact-recovery';
import {
    fileExists,
    getEventTaskSequence,
    getLatestTaskSequenceForEventTypes,
    isPlainRecord
} from './next-step-reviewer-launch-evidence-shared';
import { getDelegatedReviewRoutingShaAfterCompile } from './next-step-reviewer-launch-evidence-telemetry';

/** A completed launch and what the attestation of its invocation must repeat. */
export interface AttestableReviewerLaunch {
    taskId: string;
    reviewType: string;
    /** The reviewer the review context names; the launch may have resolved it to another identity. */
    reviewerIdentity: string;
    launchedReviewerIdentity: string | null;
    launchArtifactSha256: string;
    reviewContextSha256s: readonly (string | null)[];
    reviewTreeStateSha256: string;
}

/** The sequence of the routing event when it follows the latest compile, or the compile that one authentically replays. */
function findRoutingSequenceAfterCompile(
    events: readonly Readonly<Record<string, unknown>>[],
    routingEventSha256: string,
    latestCompileSequence: number,
    timelinePath: string,
    taskId: string,
    reviewType: string
): number | null {
    for (let index = events.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:next-step-reviewer-launch-evidence:event:1184');
        const event = events[index];
        if (String(event.event_type || '').trim() !== 'REVIEWER_DELEGATION_ROUTED') {
            continue;
        }
        const integrity = isPlainRecord(event.integrity) ? event.integrity : null;
        const eventSha256 = String(integrity?.event_sha256 || '').trim().toLowerCase();
        if (eventSha256 !== routingEventSha256) {
            continue;
        }
        const taskSequence = typeof integrity?.task_sequence === 'number'
            ? integrity.task_sequence
            : Number(integrity?.task_sequence);
        if (!Number.isInteger(taskSequence)) {
            continue;
        }
        if (taskSequence <= latestCompileSequence) {
            const replay = readAuthenticatedCompileReplay(timelinePath, taskId, reviewType);
            if (!replay || replay.latestSequence !== latestCompileSequence || taskSequence <= replay.firstSequence) continue;
        }
        return taskSequence;
    }
    return null;
}

function isInvocationOfLaunch(
    details: Record<string, unknown>, launch: AttestableReviewerLaunch, routingEventSha256: string
): boolean {
    const readSha256 = (fieldName: string): string => String(details[fieldName] || '').trim().toLowerCase();
    return String(details.task_id || '').trim() === launch.taskId
        && String(details.review_type || '').trim() === launch.reviewType
        && String(details.reviewer_execution_mode || '').trim() === 'delegated_subagent'
        && reviewerIdentityMatchesDelegatedLaunchCycle({
            observedIdentity: String(details.reviewer_identity || details.reviewer_session_id || '').trim(),
            expectedIdentity: launch.reviewerIdentity,
            taskId: launch.taskId,
            reviewType: launch.reviewType,
            plannedReviewerIdentity: buildPlannedReviewerIdentity(launch.taskId, launch.reviewType),
            artifactResolvedReviewerIdentity: launch.launchedReviewerIdentity
        })
        && launch.reviewContextSha256s.includes(readSha256('review_context_sha256'))
        && readSha256('review_tree_state_sha256') === launch.reviewTreeStateSha256
        && readSha256('routing_event_sha256') === routingEventSha256
        && readSha256('reviewer_launch_artifact_sha256') === launch.launchArtifactSha256;
}

/** Whether the invocation of this launch is attested after both the latest compile and the current routing. */
export function isLaunchInvocationAttested(eventsRoot: string, launch: AttestableReviewerLaunch): boolean {
    const { taskId, reviewType } = launch;
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    if (!fileExists(timelinePath)) {
        return false;
    }
    const latestCompileSequence = getLatestTaskSequenceForEventTypes(eventsRoot, taskId, ['COMPILE_GATE_PASSED']);
    if (latestCompileSequence == null) {
        return false;
    }
    const routingEventSha256 = getDelegatedReviewRoutingShaAfterCompile(
        eventsRoot,
        taskId,
        reviewType,
        launch.reviewerIdentity
    );
    if (!routingEventSha256) {
        return false;
    }
    const route = readTaskTimelineRouteQuery(timelinePath, taskId);
    const events = route ? routeInvocationCandidates(route, reviewType, routingEventSha256)
        : readTaskTimelineJsonlEntries(timelinePath)
            .flatMap((entry) => (countNextStepWork('visit:next-step-reviewer-launch-evidence:event:1181'), entry.record ? [entry.record] : []));
    const routingSequence = findRoutingSequenceAfterCompile(events, routingEventSha256, latestCompileSequence, timelinePath, taskId, reviewType);
    if (!routingSequence) {
        return false;
    }
    for (let index = events.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:next-step-reviewer-launch-evidence:event:1206');
        const event = events[index];
        if (String(event.event_type || '').trim() !== 'REVIEWER_INVOCATION_ATTESTED') {
            continue;
        }
        const taskSequence = getEventTaskSequence(event);
        if (taskSequence === null || taskSequence <= routingSequence || taskSequence <= latestCompileSequence) {
            continue;
        }
        if (isInvocationOfLaunch(isPlainRecord(event.details) ? event.details : {}, launch, routingEventSha256)) {
            return true;
        }
    }
    return false;
}
