function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function isAuthenticatedReviewRestartEvent(
    event: Record<string, unknown>,
    taskId: string,
    afterTaskSequence = 0
): boolean {
    const eventType = String(event.event_type || '').trim();
    if (eventType !== 'COHERENT_CYCLE_RESTARTED' && eventType !== 'REVIEW_CYCLE_RESTARTED') {
        return false;
    }
    const details = isPlainRecord(event.details) ? event.details : {};
    const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
    if (
        Number(integrity.task_sequence) <= afterTaskSequence
        || String(event.task_id || '').trim() !== taskId
        || String(event.outcome || '').trim() !== 'PASS'
        || String(event.actor || '').trim() !== 'orchestrator'
        || String(details.task_id || '').trim() !== taskId
        || String(details.event_type || '').trim() !== eventType
        || String(details.status || '').trim() !== 'PASSED'
    ) {
        return false;
    }
    return true;
}

export function isAuthenticatedReviewRestartBoundary(
    event: Record<string, unknown>,
    taskId: string,
    reviewType: string,
    afterTaskSequence = 0
): boolean {
    if (!isAuthenticatedReviewRestartEvent(event, taskId, afterTaskSequence)) return false;
    const eventType = String(event.event_type || '').trim();
    const details = isPlainRecord(event.details) ? event.details : {};
    if (eventType === 'COHERENT_CYCLE_RESTARTED') {
        return true;
    }
    return reviewRestartLanes(details).includes(reviewType);
}

// A preserved domain may still have an unfinished parallel launch. When remediation
// prepares a fresh launch, the old delegation cannot own the replacement context.
export function reviewRestartLanes(details: Record<string, unknown>): string[] {
    if (!Array.isArray(details.invalidated_review_types)) return [];
    const lanes = details.invalidated_review_types.map(entry => String(entry || '').trim());
    if (details.restart_reason === 'failed_review_remediation_cycle'
        && Array.isArray(details.launch_required_review_types) && Array.isArray(details.prepared_review_types)
        && Array.isArray(details.reused_review_types)) {
        for (const lane of details.launch_required_review_types) {
            if (typeof lane === 'string' && details.prepared_review_types.includes(lane)
                && !details.reused_review_types.includes(lane)) lanes.push(lane);
        }
    }
    return lanes;
}
