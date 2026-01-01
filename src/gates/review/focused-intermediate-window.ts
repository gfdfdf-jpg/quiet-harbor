import * as fs from 'node:fs';
import * as path from 'node:path';

import { countNextStepWork } from '../../core/next-step-measurement';
import { readValidationFile } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import { inspectTaskEventFile } from '../../gate-runtime/task-events';
import { readVerifiedExecutionContextPosition, selectVerifiedEvents, verifiedIndexForEvents,
    type VerifiedTaskEventIndex } from '../../gate-runtime/timeline/task-verified-event-index';
import { readImmutableValidationEventSnapshot, type ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import { normalizePath } from '../shared/helpers';
import { readNavigationOrderedTaskEvents, type TaskAuditEvent } from '../task-audit/task-audit-summary-lifecycle';
import { parseUtcTimestamp, readTaskSequence } from './focused-intermediate-events';
import { readPolicyValidationCarry, type PolicyValidationCarry } from './policy-validation-carry';

const DEFAULT_MAX_TIMELINE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TIMELINE_EVENTS = 1024;

export type ValidationEventSnapshot = ReturnType<typeof readImmutableValidationEventSnapshot>;

export interface BoundedTaskTimeline {
    sha256: string;
    events: readonly TaskAuditEvent[];
    indexed: VerifiedTaskEventIndex | null;
}

export interface IntermediateEvidenceWindow {
    latestTaskModeSequence: number | null;
    /** Executions at or before this task-mode entry are stale; a carried adoption moves it back. */
    evidenceModeSequence: number | null;
    carried: { carry: PolicyValidationCarry; snapshot: ValidationEventSnapshot } | null;
}

export function positiveIntegerOr(value: number | undefined, fallback: number): number {
    return Number.isInteger(value) && Number(value) > 0 ? Number(value) : fallback;
}

export function readBoundedTaskTimeline(options: {
    repoRoot: string; eventsRoot: string; taskId: string; maxTimelineBytes?: number; maxTimelineEvents?: number;
}): BoundedTaskTimeline | { rejection: string; truncated: boolean } {
    const timelinePath = path.join(options.eventsRoot, `${options.taskId}.jsonl`);
    const maxTimelineBytes = positiveIntegerOr(options.maxTimelineBytes, DEFAULT_MAX_TIMELINE_BYTES);
    const maxTimelineEvents = positiveIntegerOr(options.maxTimelineEvents, DEFAULT_MAX_TIMELINE_EVENTS);
    let sha256: string;
    try {
        const timelineStat = fs.statSync(timelinePath);
        if (!timelineStat.isFile() || timelineStat.size > maxTimelineBytes) {
            return { rejection: `task timeline exceeds ${maxTimelineBytes} byte read bound`, truncated: true };
        }
        sha256 = readValidationFile(options.repoRoot, normalizePath(path.relative(options.repoRoot, timelinePath)),
            maxTimelineBytes).identity.sha256;
    } catch {
        return { rejection: 'task timeline is missing', truncated: false };
    }
    const timelineInspection = inspectTaskEventFile(timelinePath, options.taskId);
    if (timelineInspection.status !== 'PASS' && timelineInspection.status !== 'PASS_WITH_LEGACY_PREFIX') {
        return { rejection: `task timeline integrity is ${timelineInspection.status}`, truncated: false };
    }
    const events = readNavigationOrderedTaskEvents(timelinePath, options.taskId).events;
    if (events.length > maxTimelineEvents) {
        return { rejection: `task timeline exceeds ${maxTimelineEvents} event read bound`, truncated: true };
    }
    return { sha256, events, indexed: verifiedIndexForEvents(events) };
}

interface CarryRequest {
    repoRoot: string;
    taskId: string;
    expectedPreflightPath?: string | null;
    expectedPreflightSha256?: string | null;
    inspection?: ValidationEvidenceInspection;
}

function readRequestedCarry(options: CarryRequest): IntermediateEvidenceWindow['carried'] {
    try {
        const snapshot = readImmutableValidationEventSnapshot(options.repoRoot, options.taskId, options.inspection);
        if (options.expectedPreflightSha256 && options.expectedPreflightSha256 !== snapshot.preflight_sha256
            || options.expectedPreflightPath
                && path.resolve(options.repoRoot, options.expectedPreflightPath) !== path.resolve(snapshot.preflight_path)) return null;
        const carry = readPolicyValidationCarry(options.repoRoot, options.taskId, snapshot);
        return carry ? { carry, snapshot } : null;
    } catch {
        // An unauthenticated/stale adoption grants no historical evidence window.
        return null;
    }
}

export function resolveIntermediateEvidenceWindow(timeline: BoundedTaskTimeline, options: CarryRequest): IntermediateEvidenceWindow {
    const { events, indexed } = timeline;
    const taskModes = indexed ? selectVerifiedEvents(indexed, ['TASK_MODE_ENTERED'], { trimmed: true }) : events;
    const latestTaskModeSequence = indexed ? indexed.latestFocusedTaskModeSequence : taskModes.reduce<number | null>((latest, event) => {
        countNextStepWork('visit:focused_intermediate_task_mode_event');
        if (String(event.event_type || '').trim() !== 'TASK_MODE_ENTERED') {
            return latest;
        }
        const sequence = readTaskSequence(event);
        return sequence == null || (latest != null && latest >= sequence) ? latest : sequence;
    }, null);
    const carried = taskModes.some(event => isPlainRecord(event.details) && event.details.review_policy_adoption)
        ? readRequestedCarry(options) : null;
    return { latestTaskModeSequence, evidenceModeSequence: carried?.carry.source_mode_sequence ?? latestTaskModeSequence, carried };
}

export function selectIntermediateCandidates(timeline: BoundedTaskTimeline, carried: boolean,
    nativeSnapshot: ValidationEventSnapshot | undefined, selected: ReadonlySet<number> | undefined): readonly TaskAuditEvent[] {
    const { events, indexed } = timeline;
    // A carried policy adoption keeps its historical window; only ordinary native lineage uses the current epoch.
    const epochPosition = indexed && !carried && nativeSnapshot?.execution_preflight_identity
        ? readVerifiedExecutionContextPosition(indexed) : null;
    const currentCandidates = indexed ? selectVerifiedEvents(indexed, ['INTERMEDIATE_COMMAND_RUN', 'PROJECT_VALIDATION_RESULTS_EVALUATED'],
        { trimmed: true, ordered: true, fromPosition: epochPosition ?? undefined }) : events;
    // An empty current span cannot erase the native rejection of an older execution.
    // Retain the bounded legacy diagnostic scan in this unavailable-evidence case;
    // successful current evidence still reads only its authenticated current span.
    const candidateEvents = nativeSnapshot && indexed && epochPosition != null && currentCandidates.length === 0
        ? events : currentCandidates;
    return selected ? candidateEvents.filter(event => selected.has(readTaskSequence(event) ?? -1)) : candidateEvents;
}

/** Evidence belongs to this task, its current evidence epoch and the caller's lower bounds. */
export function isOutsideEvidenceWindow(event: TaskAuditEvent, sequence: number, window: IntermediateEvidenceWindow, bounds: {
    taskId: string; minimumTaskSequenceExclusive?: number | null; minimumTimestampExclusive?: number | null;
}): boolean {
    const timestamp = parseUtcTimestamp(event.timestamp_utc);
    return String(event.task_id || '').trim() !== bounds.taskId
        || window.latestTaskModeSequence == null
        || sequence <= (window.evidenceModeSequence ?? window.latestTaskModeSequence)
        || (bounds.minimumTaskSequenceExclusive != null && sequence <= bounds.minimumTaskSequenceExclusive)
        || (bounds.minimumTimestampExclusive != null && (timestamp == null || timestamp <= bounds.minimumTimestampExclusive));
}
