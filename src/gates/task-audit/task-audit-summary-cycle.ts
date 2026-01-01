import * as path from 'node:path';
import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { readTaskTimelineJsonlEntries } from '../../gate-runtime/task-events';
import { readTaskTimelineNavigationQuery } from '../../gate-runtime/timeline/task-events-integrity';
import { navigationEventSequence, navigationLatestEvent, navigationQueryForEvents, navigationRawEvents,
    type NavigationTimelineQuery } from '../../gate-runtime/timeline/task-navigation-query';
import { isFullSuiteNotRequiredForZeroDiffNoReviewableScope } from '../full-suite/full-suite-validation';
import { resolveTaskCycleBindingSnapshot, type TaskCycleBindingSnapshot } from '../task-events-summary/task-events-summary';
import { getCurrentNoOpEventSha256, getNoOpEvidence, type NoOpEvidenceResult } from '../task-mode/no-op';
import { readImmutableOrderedTaskEvents, readNavigationOrderedTaskEvents, type OrderedTaskEvents,
    type TaskAuditEvent } from './task-audit-summary-lifecycle';
import { safeReadJson } from './task-audit-summary-review-common';
import type { TaskAuditSummaryResult } from './task-audit-summary-types';

export type FileOrderedEvents = Readonly<Record<string, unknown>>[];

export interface AuditTimeline {
    navigationQuery: NavigationTimelineQuery | null;
    ordered: OrderedTaskEvents;
    fileOrderedEvents: FileOrderedEvents;
}

/** The compile cycle an audit describes, or the audited no-op that stands in for it. */
export interface AuditedCycle {
    currentCycle: TaskCycleBindingSnapshot | null;
    noOp: { evidence: NoOpEvidenceResult; eventSha256: string | null } | null;
    zeroDiffScope: boolean;
    lifecycleEvents: TaskAuditEvent[];
    fileOrderedEvents: FileOrderedEvents;
}

const PRE_NO_OP_LIFECYCLE_TYPES = new Set([
    'TASK_MODE_ENTERED',
    'RULE_PACK_LOADED',
    'RULE_PACK_LOAD_FAILED',
    'HANDSHAKE_DIAGNOSTICS_RECORDED',
    'SHELL_SMOKE_PREFLIGHT_RECORDED',
    'PREFLIGHT_CLASSIFIED',
    'PREFLIGHT_FAILED'
]);

function readNativeFileOrderedEvents(taskEventFile: string): FileOrderedEvents {
    return readTaskTimelineJsonlEntries(taskEventFile)
        .map((entry) => (countNextStepWork('visit:task-audit-summary:414'), entry.record))
        .filter((entry): entry is Readonly<Record<string, unknown>> => (countNextStepWork('visit:task-audit-summary:414'), entry !== null))
        .map((entry) => (countNextStepWork('visit:task-audit-summary:414'), ({ ...entry })));
}

export function readAuditTimeline(taskEventFile: string, taskId: string, inspectReviewHistory: boolean): AuditTimeline {
    const navigationQuery = inspectReviewHistory ? null : readTaskTimelineNavigationQuery(taskEventFile, taskId);
    const ordered = inspectReviewHistory ? readImmutableOrderedTaskEvents(taskEventFile, taskId)
        : readNavigationOrderedTaskEvents(taskEventFile, taskId);
    const fileOrderedEvents = navigationQuery
        ? navigationRawEvents(navigationQuery) as FileOrderedEvents : readNativeFileOrderedEvents(taskEventFile);
    return { navigationQuery, ordered, fileOrderedEvents };
}

function selectCompileEvents(events: TaskAuditEvent[], navigationQuery: NavigationTimelineQuery | null): TaskAuditEvent[] {
    if (!navigationQuery?.ordered) return events;
    const passed = navigationLatestEvent(navigationQuery, 'COMPILE_GATE_PASSED', true);
    const failed = navigationLatestEvent(navigationQuery, 'COMPILE_GATE_FAILED', true);
    const latest = passed && failed ? (navigationEventSequence(passed) > navigationEventSequence(failed) ? passed : failed) : passed || failed;
    return latest ? [latest] : [];
}

function findLatestTaskEntryIndex(fileOrderedEvents: FileOrderedEvents): number {
    for (let index = fileOrderedEvents.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:task-audit-summary:443');
        if (fileOrderedEvents[index].event_type === 'TASK_MODE_ENTERED') return index;
    }
    return -1;
}

/** Keeps the startup events of the no-op cycle and everything recorded after its NO_OP_RECORDED event. */
function selectNoOpLifecycleEvents(cycleEvents: TaskAuditEvent[], fileOrderedEvents: FileOrderedEvents,
    noOpEventSha256: string | null): TaskAuditEvent[] {
    const noOpEvent = noOpEventSha256
        ? fileOrderedEvents.find((event) => {
            countNextStepWork('visit:task-audit-summary:435');
            const integrity = event.integrity && typeof event.integrity === 'object'
                ? event.integrity as Record<string, unknown>
                : null;
            return integrity?.event_sha256 === noOpEventSha256;
        })
        : null;
    const noOpAnchorIndex = noOpEvent ? cycleEvents.indexOf(noOpEvent) : -1;
    if (noOpAnchorIndex < 0) return cycleEvents;
    return cycleEvents.filter((event, index) => (countNextStepWork('visit:task-audit-summary:463'), (
        index > noOpAnchorIndex || PRE_NO_OP_LIFECYCLE_TYPES.has(String(event.event_type || '').trim().toUpperCase())
    )));
}

export function resolveAuditedCycle(options: {
    repoRoot: string;
    eventsRoot: string;
    reviewsRoot: string;
    taskId: string;
    taskEventFile: string;
    timeline: AuditTimeline;
}): AuditedCycle {
    const { repoRoot, eventsRoot, reviewsRoot, taskId, timeline } = options;
    const { navigationQuery } = timeline;
    const events = timeline.ordered.events;
    const compileCycle = resolveTaskCycleBindingSnapshot(
        taskId, selectCompileEvents(events, navigationQuery), repoRoot, reviewsRoot
    );
    const preflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
    const preflight = safeReadJson(preflightPath);
    const evidence = getNoOpEvidence(repoRoot, taskId, path.join(reviewsRoot, `${taskId}-no-op.json`), preflightPath);
    const zeroDiffScope = isFullSuiteNotRequiredForZeroDiffNoReviewableScope(preflight || {});
    if (!zeroDiffScope || evidence.evidence_status !== 'PASS') {
        return { currentCycle: compileCycle, noOp: null, zeroDiffScope, lifecycleEvents: events,
            fileOrderedEvents: timeline.fileOrderedEvents };
    }
    // Native no-op filtering relies on separately copied raw record identities; preserve that boundary.
    const fileOrderedEvents = navigationQuery ? readNativeFileOrderedEvents(options.taskEventFile) : timeline.fileOrderedEvents;
    const eventSha256 = getCurrentNoOpEventSha256(repoRoot, taskId, evidence, eventsRoot);
    const latestTaskEntryIndex = navigationQuery?.latestTaskEntryIndex ?? findLatestTaskEntryIndex(fileOrderedEvents);
    const cycleEvents = latestTaskEntryIndex >= 0
        ? countNextStepArrayCopy('visit:task-audit-summary:copy:453', fileOrderedEvents.slice(latestTaskEntryIndex))
        : events;
    return { currentCycle: null, noOp: { evidence, eventSha256 }, zeroDiffScope, fileOrderedEvents,
        lifecycleEvents: selectNoOpLifecycleEvents(cycleEvents, fileOrderedEvents, eventSha256) };
}

export function hasCompletionPassEvent(lifecycleEvents: TaskAuditEvent[]): boolean {
    const query = navigationQueryForEvents(lifecycleEvents);
    return query?.ordered
        ? !!navigationLatestEvent(query, 'COMPLETION_GATE_PASSED', true)
        : lifecycleEvents.some((event) => (countNextStepWork('visit:task-audit-summary:482'), String(event.event_type || '').trim().toUpperCase() === 'COMPLETION_GATE_PASSED'));
}

export function buildNavigationCycleBinding(cycle: AuditedCycle): TaskAuditSummaryResult['final_closeout']['cycle_binding'] {
    const { currentCycle, noOp } = cycle;
    if (currentCycle) {
        return { preflight_path: currentCycle.preflight_path, preflight_sha256: currentCycle.preflight_sha256,
            compile_gate_timestamp: currentCycle.compile_gate_timestamp };
    }
    return noOp?.eventSha256 && noOp.evidence.evidence_hash && noOp.evidence.preflight_path && noOp.evidence.preflight_sha256 ? {
        preflight_path: noOp.evidence.preflight_path, preflight_sha256: noOp.evidence.preflight_sha256,
        compile_gate_timestamp: null, no_op_sha256: noOp.evidence.evidence_hash, no_op_event_sha256: noOp.eventSha256
    } : null;
}
