import * as path from 'node:path';
import { countNextStepWork } from '../../core/next-step-measurement';
import { reviewerIdentityMatchesDelegatedLaunchCycle } from '../../gate-runtime/review/reviewer-identity-contract';
import {
    readTaskTimelineJsonlEntries,
    type TaskTimelineJsonlEntry
} from '../../gate-runtime/timeline/task-events-helpers';
import { inspectTaskEventFile, readTaskTimelineRouteQuery } from '../../gate-runtime/timeline/task-events-integrity';
import {
    bindRouteEntryView,
    routeEventIndexBySha,
    routeLaunchDiscoveryIndices,
    routePreparedLaunchIndices,
    routeQueryForEntries,
    type TaskRouteQuery
} from '../../gate-runtime/timeline/task-route-query';
import { isAuthenticatedReviewRestartBoundary } from '../review/review-restart-boundary';
import {
    fileExists,
    getArtifactStringField,
    getLatestReviewerRestartBoundaryIndex,
    isPlainRecord
} from './next-step-reviewer-launch-evidence-shared';
import { getDelegatedReviewRoutingShaAfterCompile } from './next-step-reviewer-launch-evidence-telemetry';
import { withNextStepReviewEvidenceSnapshot } from './next-step-review-timeline-evidence';

interface VerifiedLaunchTimeline {
    timelinePath: string;
    lines: readonly TaskTimelineJsonlEntry[];
    route: TaskRouteQuery | null;
}

/** The review lane whose launch is looked for, with its reviewer identities and its verified task history. */
export interface LaunchedReviewLane extends VerifiedLaunchTimeline {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    plannedReviewerIdentity: string;
    restartBoundaryIndex: number;
}

/** A review context and routing that launches are bound to; a stale pair is not the one the lane would launch now. */
export interface LaunchInvocationCandidate {
    reviewContextSha256: string;
    routingEventSha256: string;
    stale: boolean;
}

export function readVerifiedLaunchTimeline(eventsRoot: string, taskId: string): VerifiedLaunchTimeline | null {
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    if (!fileExists(timelinePath)) {
        return null;
    }
    const timelineIntegrityStatus = inspectTaskEventFile(timelinePath, taskId).status;
    if (timelineIntegrityStatus !== 'PASS' && timelineIntegrityStatus !== 'PASS_WITH_LEGACY_PREFIX') {
        return null;
    }
    const lines = readTaskTimelineJsonlEntries(timelinePath);
    const route = readTaskTimelineRouteQuery(timelinePath, taskId);
    if (route) bindRouteEntryView(route, lines);
    return { timelinePath, lines, route };
}

export function* nativeReverseEntryIndices(lines: readonly TaskTimelineJsonlEntry[]): Iterable<number> {
    for (let index = lines.length - 1; index >= 0; index--) {
        countNextStepWork('visit:route_query_native_prepared_fallback'); yield index;
    }
}

export function timelineHasMatchingReviewerRoutingEventSha(options: {
    lines: readonly TaskTimelineJsonlEntry[];
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    plannedReviewerIdentity: string;
    routingEventSha256: string;
}): boolean {
    const route = routeQueryForEntries(options.lines);
    const matchingIndex = route ? routeEventIndexBySha(route, options.routingEventSha256) : -1;
    const candidates = route ? (matchingIndex < 0 ? [] : [options.lines[matchingIndex]]) : options.lines;
    return candidates.some((line) => {
        try {
            const event = line.record;
            if (!event) {
                return false;
            }
            if (String(event.event_type || '').trim() !== 'REVIEWER_DELEGATION_ROUTED') {
                return false;
            }
            const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
            const details = isPlainRecord(event.details) ? event.details : {};
            return String(integrity.event_sha256 || '').trim().toLowerCase() === options.routingEventSha256
                && String(details.review_type || '').trim() === options.reviewType
                && String(details.reviewer_execution_mode || '').trim() === 'delegated_subagent'
                && reviewerIdentityMatchesDelegatedLaunchCycle({
                    observedIdentity: String(details.reviewer_session_id || details.reviewer_identity || '').trim(),
                    expectedIdentity: options.reviewerIdentity,
                    taskId: options.taskId,
                    reviewType: options.reviewType,
                    plannedReviewerIdentity: options.plannedReviewerIdentity
                });
        } catch {
            return false;
        }
    });
}

export function findReviewerRoutingEventIndexBySha(
    lines: readonly TaskTimelineJsonlEntry[],
    reviewType: string,
    routingEventSha256: string
): number {
    const route = routeQueryForEntries(lines);
    const matchedIndex = route ? routeEventIndexBySha(route, routingEventSha256) : -1;
    for (let index = route ? matchedIndex : lines.length - 1; index >= 0; index = route ? -1 : index - 1) {
        countNextStepWork('visit:route_query_routing_sha_candidate');
        try {
            const event = lines[index].record;
            if (!event) {
                continue;
            }
            const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
            const details = isPlainRecord(event.details) ? event.details : {};
            if (
                String(event.event_type || '').trim() === 'REVIEWER_DELEGATION_ROUTED'
                && String(integrity.event_sha256 || '').trim().toLowerCase() === routingEventSha256
                && String(details.review_type || '').trim() === reviewType
            ) {
                return index;
            }
        } catch {
            // Timeline integrity is verified by the caller.
        }
    }
    return -1;
}

export function timelineHasDelegatedReviewRoutingAfterCompile(
    eventsRoot: string,
    taskId: string,
    reviewType: string,
    reviewerIdentity: string
): boolean {
    return withNextStepReviewEvidenceSnapshot(eventsRoot, taskId, () => {
        const routingEventSha256 = getDelegatedReviewRoutingShaAfterCompile(
            eventsRoot,
            taskId,
            reviewType,
            reviewerIdentity
        );
        const timeline = routingEventSha256 ? readVerifiedLaunchTimeline(eventsRoot, taskId) : null;
        if (!routingEventSha256 || !timeline) {
            return false;
        }
        const routingEventIndex = findReviewerRoutingEventIndexBySha(timeline.lines, reviewType, routingEventSha256);
        return routingEventIndex >= 0
            && getLatestReviewerRestartBoundaryIndex(timeline.lines, taskId, reviewType) <= routingEventIndex;
    });
}

/**
 * Current evidence is tried before discovering stale attempts. The old eager walk
 * computed all stale tuples even when the first current tuple returned successfully.
 */
export function* discoverLaunchInvocationCandidates(
    lane: LaunchedReviewLane,
    currentContextSha256s: readonly string[],
    currentRoutingEventSha256: string | null
): Iterable<LaunchInvocationCandidate> {
    const { lines, route, taskId, reviewType, restartBoundaryIndex } = lane;
    const seen = new Set<string>();
    const candidateKey = (context: string, routing: string) => JSON.stringify([context, routing]);
    if (currentRoutingEventSha256
        && findReviewerRoutingEventIndexBySha(lines, reviewType, currentRoutingEventSha256) > restartBoundaryIndex) {
        for (const reviewContextSha256 of currentContextSha256s) {
            seen.add(candidateKey(reviewContextSha256, currentRoutingEventSha256));
            yield { reviewContextSha256, routingEventSha256: currentRoutingEventSha256, stale: false };
        }
    }
    const discoveryIndices = route ? routeLaunchDiscoveryIndices(route, restartBoundaryIndex)
        : nativeReverseEntryIndices(lines);
    for (const index of discoveryIndices) {
        try {
            const event = lines[index].record;
            if (!event) {
                continue;
            }
            if (isAuthenticatedReviewRestartBoundary(event, taskId, reviewType)) {
                break;
            }
            if (String(event.event_type || '').trim() !== 'REVIEWER_LAUNCH_PREPARED') {
                continue;
            }
            const details = isPlainRecord(event.details) ? event.details : {};
            const reviewContextSha256 = getArtifactStringField(
                details,
                'review_context_sha256',
                'reviewContextSha256'
            ).toLowerCase();
            const routingEventSha256 = getArtifactStringField(
                details,
                'routing_event_sha256',
                'routingEventSha256'
            ).toLowerCase();
            const routingEventIndex = findReviewerRoutingEventIndexBySha(lines, reviewType, routingEventSha256);
            if (
                !/^[0-9a-f]{64}$/.test(reviewContextSha256)
                || !/^[0-9a-f]{64}$/.test(routingEventSha256)
                || routingEventIndex <= restartBoundaryIndex
                || (
                    currentContextSha256s.includes(reviewContextSha256)
                    && routingEventSha256 === currentRoutingEventSha256
                )
                || seen.has(candidateKey(reviewContextSha256, routingEventSha256))
            ) {
                continue;
            }
            seen.add(candidateKey(reviewContextSha256, routingEventSha256));
            yield { reviewContextSha256, routingEventSha256, stale: true };
        } catch {
            // Timeline integrity is verified with the lane's history.
        }
    }
}

/** Where the launches of one candidate were prepared, the newest first. */
export function preparedLaunchIndices(
    lane: LaunchedReviewLane, candidate: LaunchInvocationCandidate
): Iterable<number> {
    return lane.route
        ? routePreparedLaunchIndices(lane.route, lane.reviewType, candidate.reviewContextSha256, candidate.routingEventSha256)
        : nativeReverseEntryIndices(lane.lines);
}
