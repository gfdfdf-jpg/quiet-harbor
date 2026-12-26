import { isPlainRecord } from './records';

export interface ReviewDependencyTimelineEventLike {
    event_type: string;
    sequence: number;
    task_id?: string;
    actor?: string;
    outcome?: string;
    integrity?: { task_sequence: number; event_sha256?: string } | null;
    details?: Record<string, unknown> | null;
}

export function normalizeTimelineReviewId(event: ReviewDependencyTimelineEventLike): string {
    return String(event.details?.review_type ?? event.details?.reviewType ?? '').trim().toLowerCase();
}

export function findLatestTimelineEventLike(
    events: readonly ReviewDependencyTimelineEventLike[],
    predicate: (event: ReviewDependencyTimelineEventLike) => boolean
): ReviewDependencyTimelineEventLike | null {
    let latest: ReviewDependencyTimelineEventLike | null = null;
    for (const event of events) {
        if (predicate(event) && (latest == null || event.sequence > latest.sequence)) {
            latest = event;
        }
    }
    return latest;
}

export function findLatestReviewRecord(
    events: readonly ReviewDependencyTimelineEventLike[],
    reviewId: string
): ReviewDependencyTimelineEventLike | null {
    return findLatestTimelineEventLike(events, event => event.event_type === 'REVIEW_RECORDED'
        && normalizeTimelineReviewId(event) === reviewId);
}

export function startsNewTaskCycle(event: ReviewDependencyTimelineEventLike): boolean {
    return event.event_type === 'COMPILE_GATE_PASSED' || event.event_type === 'TASK_MODE_ENTERED'
        || event.event_type === 'TASK_RESET' || event.event_type === 'COHERENT_CYCLE_RESTARTED';
}

export function isAcceptedReviewTimelineRecord(event: ReviewDependencyTimelineEventLike): boolean {
    const details = event.details;
    const validation = isPlainRecord(details?.review_findings_validation)
        ? details.review_findings_validation
        : null;
    if (validation?.accepted === false) {
        return false;
    }
    const coverage = isPlainRecord(details?.review_coverage)
        ? details.review_coverage
        : null;
    const coverageStatus = String(coverage?.status ?? '').trim().toUpperCase();
    if (coverageStatus !== '' && coverageStatus !== 'PASS') {
        return false;
    }

    const disposition = isPlainRecord(details?.review_findings_disposition)
        ? details.review_findings_disposition
        : null;
    if (disposition) {
        const blockingCount = Number(disposition.blocking_count);
        if (Number.isInteger(blockingCount) && blockingCount >= 0) {
            return blockingCount === 0;
        }
        const verdict = String(disposition.verdict ?? '').trim().toLowerCase();
        if (verdict !== '') {
            return !verdict.includes('fail');
        }
        return false;
    }

    // Older task timelines and compact fixtures predate findings disposition.
    // Preserve compatibility unless they carry explicit negative evidence.
    const explicitVerdict = String(
        details?.review_verdict ?? details?.verdict_token ?? details?.verdict ?? ''
    ).trim().toLowerCase();
    return explicitVerdict === '' || !explicitVerdict.includes('fail');
}
