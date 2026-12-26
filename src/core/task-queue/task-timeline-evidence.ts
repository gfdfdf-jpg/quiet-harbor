import { assertValidTaskId } from '../../gate-runtime/task-events-helpers';
import { isPlainRecord } from '../records';
import { taskIdsEqualCaseInsensitive } from '../task-ids';
import { isTaskQueueTerminalStatus, readTaskQueueStatusToken } from './task-queue-status';

const RUNTIME_RECOVERY_EVENTS = new Set([
    'TASK_MODE_ENTERED',
    'PREFLIGHT_CLASSIFIED',
    'COMPILE_GATE_PASSED',
    'REVIEW_PHASE_STARTED'
]);

/** Record ownership folds case, so a restoration naming the task in another case still restarts it. */
function isSameTaskIdValue(value: unknown, taskId: string): boolean {
    return typeof value === 'string' && taskIdsEqualCaseInsensitive(value, taskId);
}

function isRestoredRepairParent(event: Record<string, unknown>, taskId: string): boolean {
    if (event.event_type !== 'FULL_SUITE_REPAIR_WIP_RESTORED' || event.outcome !== 'PASS' || !isSameTaskIdValue(event.task_id, taskId)
        || !isPlainRecord(event.details) || !isPlainRecord(event.details.parent_status_sync)) return false;
    const resume = event.details.parent_status_sync;
    return isSameTaskIdValue(resume.task_id, taskId) && resume.next_status === 'IN_PROGRESS'
        && ['updated', 'already_synced'].includes(String(resume.outcome));
}

type TimelineRecordClassification = 'own' | 'foreign' | 'malformed';

function isValidTaskIdValue(value: string): boolean {
    try {
        assertValidTaskId(value);
        return true;
    } catch {
        return false;
    }
}

/**
 * Malformed discriminators cannot be lifecycle evidence; another task's records are ignored for this timeline.
 * An own record without a non-blank event type is incomplete, so it cannot be skipped behind earlier terminal evidence.
 */
function classifyTimelineRecord(record: unknown, taskId: string): TimelineRecordClassification {
    if (!isPlainRecord(record)) {
        return 'malformed';
    }
    const eventType = record.event_type;
    const recordTaskId = record.task_id;
    if ((eventType !== undefined && eventType !== null && typeof eventType !== 'string')
        || (recordTaskId !== undefined && typeof recordTaskId !== 'string')) {
        // Only an omitted task_id is a legacy record; an explicit null is not an identity.
        return 'malformed';
    }
    if (typeof recordTaskId === 'string' && !taskIdsEqualCaseInsensitive(recordTaskId, taskId)) {
        // Only a valid other task ID names another owner; an empty or invalid ID is corruption, not a foreign record.
        return isValidTaskIdValue(recordTaskId) ? 'foreign' : 'malformed';
    }
    return typeof eventType === 'string' && eventType.trim() ? 'own' : 'malformed';
}

/** The task that a directory entry names as its timeline, or null for any other entry. */
export function parseTimelineTaskId(entry: string): string | null {
    // Case-insensitive filesystems open T-1.JSONL through the usual T-1.jsonl path, so the extension match folds case.
    const normalizedEntry = entry.toLowerCase();
    if (!normalizedEntry.endsWith('.jsonl') || normalizedEntry === 'all-tasks.jsonl') {
        return null;
    }
    const rawTaskId = entry.slice(0, -'.jsonl'.length).trim();
    try {
        return assertValidTaskId(rawTaskId);
    } catch {
        return null;
    }
}

interface TimelineEvidence {
    latestStatus: string | null;
    hasCompletionGatePass: boolean;
    restartedAfterTerminal: boolean;
}

/**
 * Null when any record is malformed or contradicts itself, or when no record belongs to this task: an empty timeline or
 * one holding only another task's records gives no authority for this task.
 */
export function readTimelineEvidence(content: string, taskId: string): TimelineEvidence | null {
    let latestStatus: string | null = null;
    let hasCompletionGatePass = false;
    let latestEventSequence = -1;
    let latestRestartSequence = -1;
    let latestTerminalSequence = -1;
    for (const rawLine of content.split('\n')) {
        const line = rawLine.trim();
        if (!line) {
            continue;
        }
        try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            const recordClassification = classifyTimelineRecord(parsed, taskId);
            if (recordClassification === 'malformed') {
                return null;
            }
            if (recordClassification === 'foreign') {
                continue;
            }
            // An own record always names its event type.
            const eventType = String(parsed.event_type).trim().toUpperCase();
            latestEventSequence += 1;
            if (RUNTIME_RECOVERY_EVENTS.has(eventType) || isRestoredRepairParent(parsed, taskId)) {
                latestRestartSequence = latestEventSequence;
            }
            if (eventType === 'COMPLETION_GATE_PASSED') {
                if (parsed.outcome !== undefined && parsed.outcome !== 'PASS' && parsed.outcome !== 'INFO') {
                    // The completion writer records PASS (a failure is COMPLETION_GATE_FAILED) and the neutral
                    // audit append records INFO; any other outcome contradicts the record and cannot prove completion.
                    return null;
                }
                hasCompletionGatePass = true;
                latestTerminalSequence = latestEventSequence;
            }
            if (eventType !== 'STATUS_CHANGED') {
                continue;
            }
            const rawStatus = isPlainRecord(parsed.details) ? parsed.details.new_status : undefined;
            const nextStatus = typeof rawStatus === 'string' ? rawStatus.trim() : '';
            if (!nextStatus || !readTaskQueueStatusToken(nextStatus)) {
                // An incomplete, malformed or unrecognized transition cannot prove the task left an active state.
                return null;
            }
            latestStatus = nextStatus;
            if (isTaskQueueTerminalStatus(nextStatus)) {
                latestTerminalSequence = latestEventSequence;
            }
        } catch {
            return null;
        }
    }
    return latestEventSequence < 0 ? null : {
        latestStatus,
        hasCompletionGatePass,
        restartedAfterTerminal: latestRestartSequence > latestTerminalSequence
    };
}
