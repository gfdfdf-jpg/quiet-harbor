import { countNextStepWork } from '../../core/next-step-measurement';
import { resolveFullSuiteValidationRequirementForOrderedTaskEvents } from '../../gate-runtime/lifecycle-event-types';
import { FULL_SUITE_TYPES, navigationEventSequence, navigationLatestEvent, navigationQueryForEvents } from '../../gate-runtime/timeline/task-navigation-query';
import { PROJECT_MEMORY_IMPACT_ASSESSED_EVENT, PROJECT_MEMORY_IMPACT_BLOCKED_EVENT } from '../project-memory-impact';
import {
    formatTimestamp,
    shouldIncludeFullSuiteTelemetryForCurrentCycle,
    type TaskCycleBindingSnapshot
} from '../task-events-summary/task-events-summary';
import type { BlockerEntry, GateOutcome } from './task-audit-summary-collectors';
import * as decomposedParentFacts from './task-audit-summary-decomposed-parent-facts';
import { findLatestGateEvent, isEventRelevantForLifecycleGate, type LifecycleGateSpec } from './task-audit-summary-lifecycle-gates';
import { readTaskEventSequence, taskEventOccursAfter, type TaskAuditEvent } from './task-audit-summary-ordered-events';

export {
    assertNativeParentQueueCurrent,
    readNativeParentArtifactInput,
    readNativeParentQueueInput,
    withNativeParentQueueReadScope,
    type NativeDecomposedParentFacts
} from './task-audit-summary-decomposed-parent-facts';
export { getLifecycleGates, type LifecycleGateSpec } from './task-audit-summary-lifecycle-gates';
export {
    readImmutableOrderedTaskEvents,
    readNavigationOrderedTaskEvents,
    readOrderedTaskEvents,
    type OrderedTaskEvents,
    type TaskAuditEvent
} from './task-audit-summary-ordered-events';
export { buildCompletionReviewOrderBlocker } from './task-audit-summary-review-order';
// A direct CommonJS binding, so the reader can still be replaced on this module.
export const { readNativeDecomposedParentFacts } = decomposedParentFacts;

export function hasCurrentCycleReviewProgress(events: ReadonlyArray<TaskAuditEvent>): boolean {
    const query = navigationQueryForEvents(events);
    if (query?.ordered) return query.hasReviewProgressAfterCompile;
    let latestCompileIndex = -1;
    let latestCompileSequence: number | null = null;
    for (let index = 0; index < events.length; index += 1) {
        countNextStepWork('visit:task-audit-summary-lifecycle:251');
        const eventType = String(events[index].event_type || '').trim().toUpperCase();
        if (eventType !== 'COMPILE_GATE_PASSED' && eventType !== 'COMPILE_GATE_FAILED') {
            continue;
        }
        const eventSequence = readTaskEventSequence(events[index]);
        if (
            latestCompileIndex === -1
            || (
                eventSequence != null
                && latestCompileSequence != null
                && eventSequence > latestCompileSequence
            )
            || (
                (eventSequence == null || latestCompileSequence == null)
                && index > latestCompileIndex
            )
        ) {
            latestCompileIndex = index;
            latestCompileSequence = eventSequence;
        }
    }
    if (latestCompileIndex === -1) {
        return true;
    }
    return events.some((event, index) => {
        countNextStepWork('visit:task-audit-summary-lifecycle:276');
        const eventType = String(event.event_type || '').trim().toUpperCase();
        const isReviewOrCompletionEvent = eventType.startsWith('REVIEW_')
            || eventType.startsWith('REVIEWER_')
            || eventType === 'COMPLETION_GATE_PASSED'
            || eventType === 'COMPLETION_GATE_FAILED';
        if (!isReviewOrCompletionEvent) {
            return false;
        }
        const eventSequence = readTaskEventSequence(event);
        return latestCompileSequence != null && eventSequence != null
            ? eventSequence > latestCompileSequence
            : index > latestCompileIndex;
    });
}

export function resolveFullSuiteValidationRequirementForCurrentCycle(
    events: TaskAuditEvent[],
    currentCycle: TaskCycleBindingSnapshot | null,
    repoRoot: string,
    liveFullSuiteValidationEnabled: boolean
): boolean {
    const query = navigationQueryForEvents(events);
    if (query?.ordered) {
        let latest: TaskAuditEvent | null = null, ambiguous = false;
        for (const type of FULL_SUITE_TYPES) {
            const event = navigationLatestEvent(query, type, true) as TaskAuditEvent | null;
            if (!event) continue;
            if (currentCycle?.compile_gate_timestamp && !shouldIncludeFullSuiteTelemetryForCurrentCycle(type,
                event.timestamp_utc, event.details as Record<string, unknown> | null, currentCycle, repoRoot)) { ambiguous = true; continue; }
            if (!latest || navigationEventSequence(event) > navigationEventSequence(latest)) latest = event;
        }
        if (!ambiguous) {
            if (latest) return resolveFullSuiteValidationRequirementForOrderedTaskEvents([String(latest.event_type)], liveFullSuiteValidationEnabled).required;
            if (currentCycle?.compile_gate_timestamp) return liveFullSuiteValidationEnabled;
            return resolveFullSuiteValidationRequirementForOrderedTaskEvents(
                navigationLatestEvent(query, 'COMPLETION_GATE_PASSED', true) ? ['COMPLETION_GATE_PASSED'] : [], liveFullSuiteValidationEnabled).required;
        }
    }
    if (!currentCycle?.compile_gate_timestamp) {
        return resolveFullSuiteValidationRequirementForOrderedTaskEvents(
            events.map((event) => (countNextStepWork('visit:task-audit-summary-lifecycle:412'), String(event.event_type || ''))),
            liveFullSuiteValidationEnabled
        ).required;
    }

    const currentCycleFullSuiteEventTypes = events
        .filter((event) => (countNextStepWork('visit:task-audit-summary-lifecycle:417'), shouldIncludeFullSuiteTelemetryForCurrentCycle(
            String(event.event_type || ''),
            event.timestamp_utc,
            event.details && typeof event.details === 'object'
                ? event.details as Record<string, unknown>
                : null,
            currentCycle,
            repoRoot
        )))
        .map((event) => (countNextStepWork('visit:task-audit-summary-lifecycle:417'), String(event.event_type || '').trim().toUpperCase()))
        .filter((eventType) => (countNextStepWork('visit:task-audit-summary-lifecycle:417'), eventType.startsWith('FULL_SUITE_VALIDATION_')));

    if (currentCycleFullSuiteEventTypes.length > 0) {
        return resolveFullSuiteValidationRequirementForOrderedTaskEvents(
            currentCycleFullSuiteEventTypes,
            liveFullSuiteValidationEnabled
        ).required;
    }

    return liveFullSuiteValidationEnabled;
}

export function hasCurrentCycleProjectMemoryImpactEvent(
    events: TaskAuditEvent[],
    currentCycle: TaskCycleBindingSnapshot | null,
    repoRoot: string
): boolean {
    const gate = 'project-memory-impact';
    const query = navigationQueryForEvents(events);
    if (query?.ordered) {
        for (const type of [PROJECT_MEMORY_IMPACT_ASSESSED_EVENT, PROJECT_MEMORY_IMPACT_BLOCKED_EVENT]) {
            const event = navigationLatestEvent(query, type, true);
            if (event && isEventRelevantForLifecycleGate(gate, type, event, currentCycle, repoRoot)) return true;
        }
        return false;
    }
    return events.some((event) => {
        countNextStepWork('visit:task-audit-summary-lifecycle:450');
        const eventType = String(event.event_type || '').trim().toUpperCase();
        if (eventType !== PROJECT_MEMORY_IMPACT_ASSESSED_EVENT && eventType !== PROJECT_MEMORY_IMPACT_BLOCKED_EVENT) {
            return false;
        }
        return isEventRelevantForLifecycleGate(gate, eventType, event, currentCycle, repoRoot);
    });
}

function resolveLifecycleGateStatus(
    gateSpec: LifecycleGateSpec,
    events: TaskAuditEvent[],
    currentCycle: TaskCycleBindingSnapshot | null,
    repoRoot: string
): { gateOutcome: GateOutcome; blocker: BlockerEntry | null } {
    const passEvents = gateSpec.pass_event === 'REVIEW_GATE_PASSED'
        ? [gateSpec.pass_event, 'REVIEW_GATE_PASSED_WITH_OVERRIDE']
        : gateSpec.pass_event === 'FULL_SUITE_VALIDATION_PASSED'
            ? [gateSpec.pass_event, 'FULL_SUITE_VALIDATION_WARNED']
            : [gateSpec.pass_event];
    const latestPass = findLatestGateEvent(gateSpec.gate, passEvents, events, currentCycle, repoRoot);
    const latestFail = findLatestGateEvent(gateSpec.gate, gateSpec.fail_events, events, currentCycle, repoRoot);

    if (latestPass && latestFail) {
        if (taskEventOccursAfter(latestFail.event, latestPass.event, currentCycle)) {
            return {
                gateOutcome: {
                    gate: gateSpec.gate,
                    status: 'FAIL',
                    event_type: latestFail.eventType,
                    timestamp_utc: formatTimestamp(latestFail.event.timestamp_utc)
                },
                blocker: {
                    gate: gateSpec.gate,
                    reason: `Gate emitted ${latestFail.eventType} after earlier pass`
                }
            };
        }
    }

    if (latestPass) {
        return {
            gateOutcome: {
                gate: gateSpec.gate,
                status: 'PASS',
                event_type: latestPass.eventType,
                timestamp_utc: formatTimestamp(latestPass.event.timestamp_utc)
            },
            blocker: null
        };
    }

    if (latestFail) {
        return {
            gateOutcome: {
                gate: gateSpec.gate,
                status: 'FAIL',
                event_type: latestFail.eventType,
                timestamp_utc: formatTimestamp(latestFail.event.timestamp_utc)
            },
            blocker: {
                gate: gateSpec.gate,
                reason: `Gate emitted ${latestFail.eventType}`
            }
        };
    }

    return {
        gateOutcome: {
            gate: gateSpec.gate,
            status: 'MISSING',
            event_type: gateSpec.pass_event
        },
        blocker: null
    };
}

export function buildLifecycleGateOutcomes(
    lifecycleGates: LifecycleGateSpec[],
    events: TaskAuditEvent[],
    currentCycle: TaskCycleBindingSnapshot | null,
    repoRoot: string
): { gates: GateOutcome[]; blockers: BlockerEntry[] } {
    const gates: GateOutcome[] = [];
    const blockers: BlockerEntry[] = [];

    for (const gateSpec of lifecycleGates) {
        countNextStepWork('visit:task-audit-summary-lifecycle:539');
        const resolvedGate = resolveLifecycleGateStatus(gateSpec, events, currentCycle, repoRoot);
        gates.push(resolvedGate.gateOutcome);
        if (resolvedGate.blocker) {
            blockers.push(resolvedGate.blocker);
        }
    }

    return { gates, blockers };
}
