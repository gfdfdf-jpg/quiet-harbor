import * as path from 'node:path';

import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readTaskTimelineRouteQuery } from '../../gate-runtime/timeline/task-events-integrity';
import { routeLatestLane, routeLatestReuse, type TaskRouteQuery } from '../../gate-runtime/timeline/task-route-query';
import type { ReviewReuseTelemetryEventLike } from '../review-reuse/review-reuse-telemetry';
import { normalizePath } from '../shared/helpers';
import type { ReviewArtifactState } from './next-step-review-artifact-types';
import {
    getLatestReviewEventSequence,
    getTimelineEventTaskSequence,
    readImmutableTaskTimelineEventLikes
} from './next-step-review-timeline-evidence';

/** Task history for sequence lookups: the verified route index, or the recent events when no index is available. */
export type ReviewTimelineEvents = readonly ReviewReuseTelemetryEventLike[] | TaskRouteQuery;

export function readReviewTimelineEvents(eventsRoot: string, taskId: string): ReviewTimelineEvents {
    return readTaskTimelineRouteQuery(path.join(eventsRoot, `${taskId}.jsonl`), taskId)
        ?? readImmutableTaskTimelineEventLikes(eventsRoot, taskId);
}

export function getIndexedLatestReviewEventSequence(events: ReviewTimelineEvents,
    eventType: string, lane: string): number | null {
    return Array.isArray(events) ? getLatestReviewEventSequence(events, eventType, lane)
        : routeLatestLane(events as TaskRouteQuery, eventType, lane);
}

export function getLatestReviewContextReuseAcceptedSequence(
    timelineEvents: ReviewTimelineEvents,
    state: ReviewArtifactState
): number | null {
    if (!Array.isArray(timelineEvents)) return routeLatestReuse(timelineEvents as TaskRouteQuery, state.reviewType, state.contextPath);
    const expectedContextPath = normalizePath(state.contextPath).toLowerCase();
    let latestSequence: number | null = null;
    for (const event of timelineEvents) {
        countNextStepWork('visit:next-step-review-evidence:632');
        if (event.event_type !== 'REVIEW_CONTEXT_REUSE_ACCEPTED') {
            continue;
        }
        const details = isPlainRecord(event.details) ? event.details : {};
        const eventReviewType = String(details.review_type || details.reviewType || '').trim();
        if (eventReviewType !== state.reviewType || details.current_pass_review_evidence !== true) {
            continue;
        }
        const outputPath = normalizePath(
            details.output_path || details.outputPath || details.review_context_path || details.reviewContextPath || ''
        ).toLowerCase();
        if (!outputPath || outputPath !== expectedContextPath) {
            continue;
        }
        const sequence = getTimelineEventTaskSequence(event);
        if (sequence == null) {
            continue;
        }
        latestSequence = latestSequence == null
            ? sequence
            : Math.max(latestSequence, sequence);
    }
    return latestSequence;
}
