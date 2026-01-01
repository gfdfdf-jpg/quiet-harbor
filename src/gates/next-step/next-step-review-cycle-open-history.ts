import { isAuthenticatedReviewRestartEvent } from '../../gate-runtime/review/review-restart-boundary';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { getSignedDispositionFailure } from '../review-attempts/review-history-integrity';
import {
    getTimelineDetailText,
    getTimelineReviewFailure,
    getTimelineReviewType
} from './next-step-review-cycle-timeline-details';

/** Whether every earlier result the open review cycle still relies on has a signed verdict. */
export function openReviewHistoryIsIntact(
    timelinePath: string,
    taskId: string,
    excludedReviewTypes: ReadonlySet<string>
): boolean {
    // Authenticate the timeline before using it to separate open attempts from closed archives.
    const openRecords: Array<Readonly<Record<string, unknown>>> = [];
    const inspection = inspectTaskEventFile(timelinePath, taskId, { onIntegrityEvent: event => {
        if (isAuthenticatedReviewRestartEvent(event, taskId)) openRecords.length = 0;
        else if (event.event_type === 'REVIEW_RECORDED') openRecords.push(event);
    } });
    // onIntegrityEvent visits signed events only, so a legacy-prefixed history is a genuine PASS here.
    if (!isAuthenticatedTaskHistoryStatus(inspection.status) || inspection.violations.length) return false;
    const latestByLane = new Map<string, number>();
    const detailsOf = (event: Readonly<Record<string, unknown>>): Record<string, unknown> | null => (
        event.details && typeof event.details === 'object' && !Array.isArray(event.details)
            ? event.details as Record<string, unknown> : null
    );
    openRecords.forEach((event, index) => latestByLane.set(getTimelineReviewType(detailsOf(event)), index));
    return openRecords.every((event, index) => {
        const details = detailsOf(event), lane = getTimelineReviewType(details);
        const hasReceiptSnapshot = Boolean(getTimelineDetailText(details, ['receipt_snapshot_path', 'receiptSnapshotPath'])
            || getTimelineDetailText(details, ['receipt_snapshot_sha256', 'receiptSnapshotSha256']));
        if (excludedReviewTypes.has(lane) || latestByLane.get(lane) === index
            || !hasReceiptSnapshot
            || !getTimelineDetailText(details, ['review_artifact_snapshot_path', 'reviewArtifactSnapshotPath'])) return true;
        // An earlier result only counts attempts here, and its signed verdict is enough for that. The latest lost
        // result is routed to lane-specific recovery.
        return (getTimelineReviewFailure('REVIEW_RECORDED', details, String(event.outcome || ''))
            ?? getSignedDispositionFailure(details)) !== null;
    });
}
