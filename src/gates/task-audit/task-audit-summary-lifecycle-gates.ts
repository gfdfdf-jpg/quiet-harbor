import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { navigationEventSequence, navigationLatestEvent, navigationQueryForEvents } from '../../gate-runtime/timeline/task-navigation-query';
import { PROJECT_MEMORY_IMPACT_ASSESSED_EVENT, PROJECT_MEMORY_IMPACT_BLOCKED_EVENT } from '../project-memory-impact';
import {
    parseTimestamp,
    shouldIncludeFullSuiteTelemetryForCurrentCycle,
    type TaskCycleBindingSnapshot
} from '../task-events-summary/task-events-summary';
import { readTaskEventSequence, type TaskAuditEvent } from './task-audit-summary-ordered-events';

export interface LifecycleGateSpec {
    gate: string;
    pass_event: string;
    fail_events: string[];
}

export const BASE_LIFECYCLE_GATES: ReadonlyArray<LifecycleGateSpec> = [
    { gate: 'enter-task-mode', pass_event: 'TASK_MODE_ENTERED', fail_events: [] },
    { gate: 'load-rule-pack', pass_event: 'RULE_PACK_LOADED', fail_events: ['RULE_PACK_LOAD_FAILED'] },
    { gate: 'handshake-diagnostics', pass_event: 'HANDSHAKE_DIAGNOSTICS_RECORDED', fail_events: [] },
    { gate: 'shell-smoke-preflight', pass_event: 'SHELL_SMOKE_PREFLIGHT_RECORDED', fail_events: [] },
    { gate: 'classify-change', pass_event: 'PREFLIGHT_CLASSIFIED', fail_events: ['PREFLIGHT_FAILED'] },
    { gate: 'compile-gate', pass_event: 'COMPILE_GATE_PASSED', fail_events: ['COMPILE_GATE_FAILED'] },
    { gate: 'review-phase', pass_event: 'REVIEW_PHASE_STARTED', fail_events: [] },
    { gate: 'required-reviews-check', pass_event: 'REVIEW_GATE_PASSED', fail_events: ['REVIEW_GATE_FAILED'] },
    { gate: 'doc-impact-gate', pass_event: 'DOC_IMPACT_ASSESSED', fail_events: ['DOC_IMPACT_ASSESSMENT_FAILED'] },
    { gate: 'completion-gate', pass_event: 'COMPLETION_GATE_PASSED', fail_events: ['COMPLETION_GATE_FAILED'] }
];

export function getLifecycleGates(
    fullSuiteValidationEnabled: boolean,
    projectMemoryImpactRequired: boolean,
    compileGateRequired = true
): LifecycleGateSpec[] {
    const gates = BASE_LIFECYCLE_GATES
        .filter((entry) => (countNextStepWork('visit:task-audit-summary-lifecycle:79'), compileGateRequired || entry.gate !== 'compile-gate'))
        .map((entry) => (countNextStepWork('visit:task-audit-summary-lifecycle:79'), ({
            gate: entry.gate,
            pass_event: entry.pass_event,
            fail_events: countNextStepArrayCopy('visit:task-audit-summary-lifecycle:copy:85', [...entry.fail_events])
        })));
    if (fullSuiteValidationEnabled) {
        const completionIndex = gates.findIndex((entry) => (countNextStepWork('visit:task-audit-summary-lifecycle:87'), entry.gate === 'completion-gate'));
        const fullSuiteGate = {
            gate: 'full-suite-validation',
            pass_event: 'FULL_SUITE_VALIDATION_PASSED',
            fail_events: ['FULL_SUITE_VALIDATION_FAILED']
        };
        if (completionIndex === -1) {
            gates.push(fullSuiteGate);
        } else {
            gates.splice(completionIndex, 0, fullSuiteGate);
        }
    }
    if (projectMemoryImpactRequired) {
        const currentCompletionIndex = gates.findIndex((entry) => (countNextStepWork('visit:task-audit-summary-lifecycle:100'), entry.gate === 'completion-gate'));
        const projectMemoryGate = {
            gate: 'project-memory-impact',
            pass_event: PROJECT_MEMORY_IMPACT_ASSESSED_EVENT,
            fail_events: [PROJECT_MEMORY_IMPACT_BLOCKED_EVENT]
        };
        if (currentCompletionIndex === -1) {
            gates.push(projectMemoryGate);
        } else {
            gates.splice(currentCompletionIndex, 0, projectMemoryGate);
        }
    }
    return gates;
}

const CURRENT_CYCLE_DOWNSTREAM_GATES = new Set([
    'review-phase',
    'required-reviews-check',
    'doc-impact-gate',
    'full-suite-validation',
    'project-memory-impact',
    'completion-gate'
]);

export function isEventRelevantForLifecycleGate(
    gate: string,
    eventType: string,
    event: TaskAuditEvent,
    currentCycle: TaskCycleBindingSnapshot | null,
    repoRoot: string
): boolean {
    if (!CURRENT_CYCLE_DOWNSTREAM_GATES.has(gate) || !currentCycle?.compile_gate_timestamp) {
        return true;
    }

    if (gate === 'full-suite-validation') {
        const details = event.details && typeof event.details === 'object'
            ? event.details as Record<string, unknown>
            : null;
        return shouldIncludeFullSuiteTelemetryForCurrentCycle(
            eventType,
            event.timestamp_utc,
            details,
            currentCycle,
            repoRoot
        );
    }

    const eventTime = parseTimestamp(event.timestamp_utc).getTime();
    const compileTime = parseTimestamp(currentCycle.compile_gate_timestamp).getTime();
    if (eventTime > 0 && compileTime > 0 && eventTime < compileTime) {
        return false;
    }

    return true;
}

/** The latest of the given events that still counts for the gate in the current cycle. */
export function findLatestGateEvent(
    gate: string,
    eventTypes: string[],
    events: TaskAuditEvent[],
    currentCycle: TaskCycleBindingSnapshot | null,
    repoRoot: string
): { event: TaskAuditEvent; eventType: string } | null {
    if (events.length === 0 || eventTypes.length === 0) {
        return null;
    }
    const query = navigationQueryForEvents(events);
    if (query?.ordered) {
        let selected: { event: TaskAuditEvent; eventType: string } | null = null;
        let ambiguous = false;
        for (const eventType of eventTypes) {
            const event = navigationLatestEvent(query, eventType) as TaskAuditEvent | null;
            if (!event) continue;
            if (!isEventRelevantForLifecycleGate(gate, eventType, event, currentCycle, repoRoot)) {
                // Other lifecycle predicates only exclude timestamps before the compile anchor.
                // A rejected full-suite binding can hide an older preserved-scope match: keep native fallback.
                if (eventType.startsWith('FULL_SUITE_VALIDATION_')) ambiguous = true;
                continue;
            }
            if (!selected || navigationEventSequence(event) > navigationEventSequence(selected.event)) selected = { event, eventType };
        }
        if (!ambiguous) return selected;
    }
    const wantedTypes = new Set(eventTypes);
    let latestSequenced: { event: TaskAuditEvent; eventType: string; sequence: number } | null = null;
    let latestUnsequenced: { event: TaskAuditEvent; eventType: string } | null = null;
    for (let index = 0; index < events.length; index += 1) {
        countNextStepWork('visit:task-audit-summary-lifecycle:181');
        const event = events[index];
        const eventType = String(event.event_type || '');
        if (!wantedTypes.has(eventType)) {
            continue;
        }
        if (!isEventRelevantForLifecycleGate(gate, eventType, event, currentCycle, repoRoot)) {
            continue;
        }
        const sequence = readTaskEventSequence(event);
        if (sequence == null) {
            latestUnsequenced = { event, eventType };
        } else if (!latestSequenced || sequence >= latestSequenced.sequence) {
            latestSequenced = { event, eventType, sequence };
        }
    }
    return latestSequenced || latestUnsequenced;
}
