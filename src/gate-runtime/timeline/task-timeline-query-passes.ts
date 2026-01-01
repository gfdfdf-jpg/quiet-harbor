import { isInvocationReadObservationActive } from '../../core/invocation-read-observation';
import type { ReviewCadenceWindow } from '../review/review-cadence-window';
import { beginCadenceVerifiedPass } from './task-cadence-reader';
import { beginClosedReviewVerifiedPass, type ClosedReviewVerifiedCapture } from './task-closed-review-query';
import { beginNavigationTimelineQueryPass, type NavigationTimelineQuery } from './task-navigation-query';
import { beginRouteVerifiedPass, type TaskRouteQuery } from './task-route-query';
import { captureTaskTimelineReadSnapshotByteLength, readTaskTimelineSnapshotByteLength } from './task-timeline-read-snapshot';
import { beginVerifiedEventIndexPass, type VerifiedTaskEventIndex } from './task-verified-event-index';
import { beginValidationTimelineQueryPass, type ValidationTimelineQuery } from './validation-timeline-query';

export interface CapturedTimelineQueries {
    closedReviews: ClosedReviewVerifiedCapture | null;
    cadence: ReviewCadenceWindow | null;
    validationQueries: ValidationTimelineQuery | null;
    navigationQueries: NavigationTimelineQuery | null;
    routeQueries: TaskRouteQuery | null;
}

type TimelineRecord = Readonly<Record<string, unknown>>;

// Optional projection coercions must not change canonical integrity acceptance.
// A failed collector is discarded; its consumers retain their native fallback.
export function beginTimelineQueryPasses(taskEventFile: string, taskId: string) {
    let closedReviews: ReturnType<typeof beginClosedReviewVerifiedPass> | null = beginClosedReviewVerifiedPass(taskId);
    let cadence = beginCadenceVerifiedPass(taskEventFile, taskId);
    let validationQueries: ReturnType<typeof beginValidationTimelineQueryPass> | null = beginValidationTimelineQueryPass();
    let navigation: ReturnType<typeof beginNavigationTimelineQueryPass> | null = beginNavigationTimelineQueryPass();
    let routePass: ReturnType<typeof beginRouteVerifiedPass> | null = beginRouteVerifiedPass();
    let indexed = isInvocationReadObservationActive() ? beginVerifiedEventIndexPass() : null;
    let cadenceOffsetsAvailable = true;

    return {
        // These field updates are fused into the one mandatory timeline_events pass.
        // All collectors receive the same native nonempty ordinal, including malformed rows.
        acceptRecord(event: TimelineRecord | null, nonemptyOrdinal: number, startByte: number | undefined): void {
            try { closedReviews?.accept(event, nonemptyOrdinal); } catch { closedReviews = null; }
            try { validationQueries?.accept(event, nonemptyOrdinal); } catch { validationQueries = null; }
            try { navigation?.accept(event); } catch { navigation = null; }
            try { routePass?.accept(event, nonemptyOrdinal, startByte); } catch { routePass = null; }
            if (cadence) {
                if (startByte === undefined) cadenceOffsetsAvailable = false;
                else { try { cadence.accept(startByte, event, !event); } catch { cadence = null; } }
            }
        },
        acceptTaskEvent(event: TimelineRecord, startByte: number | undefined): void {
            try { indexed?.accept(event, startByte ?? -1); } catch { indexed = null; }
        },
        finish(status: string): { queries: CapturedTimelineQueries; index: VerifiedTaskEventIndex | null } {
            const authenticated = ['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(status);
            const queries: CapturedTimelineQueries = {
                closedReviews: closedReviews?.finish(authenticated) ?? null,
                cadence: cadence && cadenceOffsetsAvailable
                    ? cadence.finish(captureTaskTimelineReadSnapshotByteLength(taskEventFile), status.startsWith('PASS')) : null,
                validationQueries: validationQueries?.finish(authenticated) ?? null,
                navigationQueries: navigation?.finish(status.startsWith('PASS')) ?? null,
                routeQueries: routePass?.finish(status, readTaskTimelineSnapshotByteLength(taskEventFile)) ?? null
            };
            return { queries, index: indexed?.finish(authenticated) ?? null };
        }
    };
}
