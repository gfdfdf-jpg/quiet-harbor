import { isInvocationReadObservationActive } from '../../core/invocation-read-observation';
import { measureNextStepPhase } from '../../core/next-step-measurement';
import type { ReviewCadenceWindow } from '../review/review-cadence-window';
import { isMissingPathError } from './snapshot-file-identity';
import type { ClosedReviewVerifiedCapture } from './task-closed-review-query';
import { createTaskEventIntegrityChain, type InspectTaskEventResult, verifyTaskEventIntegrity } from './task-event-integrity-chain';
import {
    forEachTaskTimelineJsonlEntry,
    readTaskTimelineEntryStartByte,
    readTaskTimelineValidationJsonLinesCompatible,
    toTrimmedString
} from './task-events-helpers';
import type { NavigationTimelineQuery } from './task-navigation-query';
import type { TaskRouteQuery } from './task-route-query';
import { beginTimelineQueryPasses, type CapturedTimelineQueries } from './task-timeline-query-passes';
import {
    assertTaskTimelineReadSnapshotCurrent,
    captureTaskTimelineReadSnapshotSha256,
    createTaskTimelineMemoizationKey,
    isTaskTimelineReadSnapshotActive,
    memoizeTaskTimelineSnapshot,
    readTaskTimelineFileMetadataSnapshot,
    taskTimelineAwareFileExists,
    type TaskTimelineDeepReadonly,
    type TaskTimelineMemoizedRead,
    withTaskTimelineFileReadSnapshot
} from './task-timeline-read-snapshot';
import type { VerifiedTaskEventIndex } from './task-verified-event-index';
import { bindValidationTimelineQuery, type ValidationTimelineQuery } from './validation-timeline-query';

export type { InspectTaskEventResult } from './task-event-integrity-chain';

export interface InspectTaskEventOptions {
    onIntegrityEvent?: (event: Readonly<Record<string, unknown>>, lineNumber: number) => void;
}

interface IntegrityEvent {
    event: Readonly<Record<string, unknown>>;
    lineNumber: number;
}

interface CapturedIntegrityInspection extends CapturedTimelineQueries {
    result: InspectTaskEventResult;
    events: IntegrityEvent[];
}

// The canonical parser has already frozen/bounded source records. Keep optional index
// wrappers outside that graph so they cannot tighten its depth/object acceptance bounds.
const verifiedEventIndices = new WeakMap<object, VerifiedTaskEventIndex>();

const INTEGRITY_INSPECTION_MEMOIZATION_KEY = createTaskTimelineMemoizationKey<CapturedIntegrityInspection>(
    'integrity-inspection'
);

function recordTaskTimelineReadFailure(
    result: InspectTaskEventResult,
    taskEventFile: string,
    error: unknown
): void {
    const snapshotMetadata = readTaskTimelineFileMetadataSnapshot(taskEventFile);
    if (snapshotMetadata.active && !snapshotMetadata.valid) {
        result.status = 'FAILED';
        const diagnostic = error instanceof Error ? error.message : String(error || '');
        result.violations.push(
            diagnostic.includes(' limit')
                ? `Task timeline read failed: ${diagnostic}`
                : 'Task timeline snapshot changed or became unavailable during this invocation.'
        );
        return;
    }
    if (isMissingPathError(error)) {
        result.status = 'MISSING';
        result.violations.push(`Task events file not found: ${result.source_path}`);
        return;
    }
    result.status = 'FAILED';
    result.violations.push(
        `Task timeline read failed: ${error instanceof Error ? error.message : String(error)}`
    );
}

function isTimelineAvailableForInspection(result: InspectTaskEventResult, taskEventFile: string): boolean {
    try {
        if (taskTimelineAwareFileExists(taskEventFile)) {
            return true;
        }
        const snapshotMetadata = readTaskTimelineFileMetadataSnapshot(taskEventFile);
        if (snapshotMetadata.active && !snapshotMetadata.valid) {
            result.status = 'FAILED';
            result.violations.push('Task timeline snapshot changed or became unavailable during this invocation.');
        } else {
            result.status = 'MISSING';
            result.violations.push(`Task events file not found: ${result.source_path}`);
        }
    } catch (error: unknown) {
        recordTaskTimelineReadFailure(result, taskEventFile, error);
    }
    return false;
}

function inspectTaskEventFileUncached(
    taskEventFile: string,
    taskId: string,
    options: InspectTaskEventOptions = {},
    captured?: { events: IntegrityEvent[]; queries: CapturedTimelineQueries }
): InspectTaskEventResult {
    return measureNextStepPhase('timeline_verify', () => {
    const result: InspectTaskEventResult = {
        source_path: String(taskEventFile).replace(/\\/g, '/'),
        status: 'UNKNOWN',
        events_scanned: 0,
        matching_events: 0,
        parse_errors: 0,
        task_id_mismatches: 0,
        legacy_event_count: 0,
        integrity_event_count: 0,
        first_integrity_sequence: null,
        last_integrity_sequence: null,
        duplicate_event_hashes: [],
        violations: []
    };
    if (!isTimelineAvailableForInspection(result, taskEventFile)) {
        return result;
    }

    const chain = createTaskEventIntegrityChain();
    const validatedIntegrityEvents = captured?.events ?? [];
    const queryPasses = captured ? beginTimelineQueryPasses(taskEventFile, taskId) : null;

    try {
        forEachTaskTimelineJsonlEntry(taskEventFile, (timelineEntry) => {
            const lineNumber = timelineEntry.lineNumber;
            result.events_scanned++;

            const event = timelineEntry.record;
            const startByte = readTaskTimelineEntryStartByte(timelineEntry);
            queryPasses?.acceptRecord(event, result.events_scanned - 1, startByte);
            if (!event) {
                result.parse_errors++;
                result.violations.push(`Task timeline contains invalid JSON at line ${lineNumber}.`);
                return;
            }

            const eventTaskId = toTrimmedString(event.task_id);
            if (eventTaskId !== taskId) {
                result.task_id_mismatches++;
                result.violations.push(
                    eventTaskId
                        ? `Task timeline contains foreign task_id '${eventTaskId}' at line ${lineNumber}.`
                        : `Task timeline is missing task_id at line ${lineNumber}.`
                );
                return;
            }

            result.matching_events++;
            queryPasses?.acceptTaskEvent(event, startByte);
            if (verifyTaskEventIntegrity(chain, result, event, lineNumber) && (options.onIntegrityEvent || captured)) {
                validatedIntegrityEvents.push({ event, lineNumber });
            }
        });
    } catch (error: unknown) {
        recordTaskTimelineReadFailure(result, taskEventFile, error);
        return result;
    }

    const delivered = deliverIntegrityEvents(result, taskEventFile, validatedIntegrityEvents, options);
    if (captured && queryPasses) {
        const { queries, index } = queryPasses.finish(delivered.status);
        Object.assign(captured.queries, queries);
        if (index) verifiedEventIndices.set(delivered, index);
    }
    return delivered;

    });
}

function deliverIntegrityEvents(
    result: InspectTaskEventResult,
    taskEventFile: string,
    validatedIntegrityEvents: readonly IntegrityEvent[],
    options: InspectTaskEventOptions
): InspectTaskEventResult {
    if (result.violations.length === 0 && options.onIntegrityEvent) {
        let expectedSnapshotSha256: string;
        try {
            expectedSnapshotSha256 = captureTaskTimelineReadSnapshotSha256(taskEventFile);
        } catch (error: unknown) {
            recordTaskTimelineReadFailure(result, taskEventFile, error);
            return result;
        }
        for (const { event, lineNumber } of validatedIntegrityEvents) {
            let observerFailed = false;
            let observerError: unknown = null;
            try {
                options.onIntegrityEvent(event, lineNumber);
            } catch (error: unknown) {
                observerFailed = true;
                observerError = error;
            }
            try {
                assertTaskTimelineReadSnapshotCurrent(taskEventFile, expectedSnapshotSha256);
            } catch (error: unknown) {
                recordTaskTimelineReadFailure(result, taskEventFile, error);
                return result;
            }
            if (observerFailed) {
                result.violations.push(
                    `Task timeline integrity-event observer failed at line ${lineNumber}: `
                    + (observerError instanceof Error ? observerError.message : String(observerError))
                );
                break;
            }
        }
    }

    if (result.violations.length > 0) {
        result.status = 'FAILED';
    } else if (result.matching_events === 0) {
        result.status = 'EMPTY';
    } else if (result.integrity_event_count === 0) {
        result.status = 'LEGACY_ONLY';
    } else if (result.legacy_event_count > 0) {
        result.status = 'PASS_WITH_LEGACY_PREFIX';
    } else {
        result.status = 'PASS';
    }

    return result;

}

function cloneInspectTaskEventResult(
    result: TaskTimelineDeepReadonly<InspectTaskEventResult>
): InspectTaskEventResult {
    return {
        ...result,
        duplicate_event_hashes: [...result.duplicate_event_hashes],
        violations: [...result.violations]
    };
}

/**
 * Reports a missing or invalid timeline through `status` and `violations`, so check `status`. An unsafe events root may
 * throw. Inside an invocation read observation a later change is detected only when the observation ends.
 * `onIntegrityEvent` sees signed events only, runs on every call even when the inspection itself is cached, and is
 * skipped when the timeline has violations.
 */
export function inspectTaskEventFile(
    taskEventFile: string,
    taskId: string,
    options: InspectTaskEventOptions = {}
): InspectTaskEventResult {
    if (!isTaskTimelineReadSnapshotActive(taskEventFile)) {
        return withTaskTimelineFileReadSnapshot(taskEventFile, () => (
            inspectTaskEventFile(taskEventFile, taskId, options)
        ));
    }
    let memoized: TaskTimelineMemoizedRead<CapturedIntegrityInspection>;
    try {
        memoized = captureIntegrityInspection(taskEventFile, taskId);
    } catch {
        return inspectTaskEventFileUncached(taskEventFile, taskId, options);
    }
    if (!memoized.active) {
        return inspectTaskEventFileUncached(taskEventFile, taskId, options);
    }
    if (memoized.valid && memoized.exists && memoized.value) {
        const result = cloneInspectTaskEventResult(memoized.value.result);
        return options.onIntegrityEvent
            ? deliverIntegrityEvents(result, taskEventFile, memoized.value.events, options)
            : result;
    }
    const result = inspectTaskEventFileUncached(taskEventFile, taskId, options);
    if (!memoized.valid) {
        result.status = 'FAILED';
        result.violations.push('Task timeline snapshot changed or became unavailable during this invocation.');
    }
    return result;
}

function captureIntegrityInspection(taskEventFile: string, taskId: string): TaskTimelineMemoizedRead<CapturedIntegrityInspection> {
    return memoizeTaskTimelineSnapshot(
        taskEventFile,
        INTEGRITY_INSPECTION_MEMOIZATION_KEY,
        `integrity-inspection-v3:${taskId}`,
        () => {
            const events: IntegrityEvent[] = [];
            const queries: CapturedTimelineQueries = {
                closedReviews: null, cadence: null, validationQueries: null,
                navigationQueries: null, routeQueries: null
            };
            const result = inspectTaskEventFileUncached(taskEventFile, taskId, {}, { events, queries });
            return { result, events, ...queries };
        }
    );
}

export interface InvocationVerifiedTaskEventTimeline {
    readonly sha256: string;
    readonly result: TaskTimelineDeepReadonly<InspectTaskEventResult>;
    readonly events: TaskTimelineDeepReadonly<IntegrityEvent[]>;
}

/**
 * Shared immutable view of the inspection, without event copies or observer calls. Returns null outside an active
 * invocation read observation and when the timeline cannot be read. A later change is detected only when the observation
 * ends. A returned view may still have a FAILED `result.status`, so check it before trusting `events`.
 */
export function readInvocationVerifiedTaskEventTimeline(
    taskEventFile: string, taskId: string
): InvocationVerifiedTaskEventTimeline | null {
    if (!isInvocationReadObservationActive()) return null;
    if (!isTaskTimelineReadSnapshotActive(taskEventFile)) {
        return withTaskTimelineFileReadSnapshot(taskEventFile, () => (
            readInvocationVerifiedTaskEventTimeline(taskEventFile, taskId)
        ));
    }
    let captured: TaskTimelineMemoizedRead<CapturedIntegrityInspection>;
    try { captured = captureIntegrityInspection(taskEventFile, taskId); }
    catch { return null; } // Retain the existing inspector's uncached fallback and rejection behavior.
    if (!captured.valid || !captured.exists || !captured.value) return null;
    return Object.freeze({
        sha256: captureTaskTimelineReadSnapshotSha256(taskEventFile),
        result: captured.value.result,
        events: captured.value.events
    });
}


export function readTaskTimelineClosedReviewQuery(taskEventFile: string, taskId: string): TaskTimelineDeepReadonly<ClosedReviewVerifiedCapture> | null {
    if (!isTaskTimelineReadSnapshotActive(taskEventFile)) {
        return withTaskTimelineFileReadSnapshot(taskEventFile, () => readTaskTimelineClosedReviewQuery(taskEventFile, taskId));
    }
    const captured = captureIntegrityInspection(taskEventFile, taskId);
    return captured.valid && captured.exists ? captured.value?.closedReviews ?? null : null;
}


export function readTaskTimelineCadenceWindow(taskEventFile: string, taskId: string): TaskTimelineDeepReadonly<ReviewCadenceWindow> | null {
    if (!isInvocationReadObservationActive()) return null;
    if (!isTaskTimelineReadSnapshotActive(taskEventFile)) {
        return withTaskTimelineFileReadSnapshot(taskEventFile, () => readTaskTimelineCadenceWindow(taskEventFile, taskId));
    }
    try {
        const captured = captureIntegrityInspection(taskEventFile, taskId);
        return captured.valid && captured.exists && captured.value?.result.status.startsWith('PASS')
            && captured.value.cadence?.available ? captured.value.cadence : null;
    } catch { return null; } // Preserve the exact native cadence reader fallback on an unusable capture.
}


export function readTaskTimelineValidationQuery(taskEventFile: string, taskId: string,
    requireLegacyJsonLines = false): { readonly sha256: string; readonly query: TaskTimelineDeepReadonly<ValidationTimelineQuery> } | null {
    if (!isTaskTimelineReadSnapshotActive(taskEventFile)) return withTaskTimelineFileReadSnapshot(taskEventFile,
        () => readTaskTimelineValidationQuery(taskEventFile, taskId, requireLegacyJsonLines));
    let captured: TaskTimelineMemoizedRead<CapturedIntegrityInspection>;
    try { captured = captureIntegrityInspection(taskEventFile, taskId); }
    catch { return null; }
    if (!captured.valid || !captured.exists || !captured.value?.validationQueries) return null;
    if (requireLegacyJsonLines && !readTaskTimelineValidationJsonLinesCompatible(taskEventFile)) return null;
    const sha256 = captureTaskTimelineReadSnapshotSha256(taskEventFile);
    bindValidationTimelineQuery(captured.value.validationQueries, taskEventFile, sha256);
    return Object.freeze({ sha256, query: captured.value.validationQueries });
}


export function readTaskTimelineNavigationQuery(taskEventFile: string, taskId: string): NavigationTimelineQuery | null {
    if (!isInvocationReadObservationActive()) return null;
    if (!isTaskTimelineReadSnapshotActive(taskEventFile)) {
        return withTaskTimelineFileReadSnapshot(taskEventFile, () => readTaskTimelineNavigationQuery(taskEventFile, taskId));
    }
    const captured = captureIntegrityInspection(taskEventFile, taskId);
    return captured.valid && captured.exists ? captured.value?.navigationQueries ?? null : null;
}


export function readTaskTimelineRouteQuery(taskEventFile: string, taskId: string): TaskRouteQuery | null {
    if (!isInvocationReadObservationActive()) return null;
    if (!isTaskTimelineReadSnapshotActive(taskEventFile)) return withTaskTimelineFileReadSnapshot(taskEventFile,
        () => readTaskTimelineRouteQuery(taskEventFile, taskId));
    try {
        const captured = captureIntegrityInspection(taskEventFile, taskId);
        return captured.valid && captured.exists ? captured.value?.routeQueries ?? null : null;
    } catch { return null; }
}

/** Immutable index of a verified timeline; null outside an active invocation read observation or without verification. */
export function readInvocationVerifiedEventIndex(file: string, taskId: string): VerifiedTaskEventIndex | null {
    if (!isInvocationReadObservationActive()) return null;
    if (!isTaskTimelineReadSnapshotActive(file)) return withTaskTimelineFileReadSnapshot(file,
        () => readInvocationVerifiedEventIndex(file, taskId));
    try {
        const captured = captureIntegrityInspection(file, taskId);
        return captured.valid && captured.exists && captured.value
            ? verifiedEventIndices.get(captured.value.result) ?? null : null;
    } catch { return null; } // Native readers retain their original rejection diagnostics.
}
