import { normalizePath } from '../shared/helpers';
import {
    findLatestTimelineEvent,
    findLatestStageOccurrence,
    findLatestStageOccurrenceInRange
} from './completion-evidence';
import type { TimelineEventEntry } from './completion-evidence';
import { TASK_LIFECYCLE_PHASE_IDS } from '../../schemas/task-lifecycle-phase-manifest';
import type { TaskLifecyclePhaseId } from '../../schemas/task-lifecycle-phase-manifest';

const COMPLETION_STAGE_EVENTS_BY_PHASE: Readonly<Record<TaskLifecyclePhaseId, readonly string[]>> = Object.freeze({
    startup: Object.freeze([
        'TASK_MODE_ENTERED',
        'HANDSHAKE_DIAGNOSTICS_RECORDED',
        'SHELL_SMOKE_PREFLIGHT_RECORDED'
    ]),
    preflight: Object.freeze(['PREFLIGHT_CLASSIFIED']),
    implementation: Object.freeze(['IMPLEMENTATION_STARTED']),
    validation: Object.freeze(['COMPILE_GATE_PASSED']),
    review: Object.freeze([
        'REVIEW_PHASE_STARTED',
        'REVIEW_RECORDED',
        'REVIEW_GATE_PASSED'
    ]),
    closeout: Object.freeze([]),
    terminal: Object.freeze([])
});

export const STAGE_SEQUENCE_ORDER: readonly string[] = Object.freeze(
    TASK_LIFECYCLE_PHASE_IDS.flatMap((phaseId) => COMPLETION_STAGE_EVENTS_BY_PHASE[phaseId])
);

export const NO_REVIEW_RECORDED_STAGE_SEQUENCE_ORDER: readonly string[] = Object.freeze(
    STAGE_SEQUENCE_ORDER.filter((stage) => stage !== 'REVIEW_RECORDED' && stage !== 'REVIEW_PHASE_STARTED')
);

export const NON_CODE_STAGE_SEQUENCE_ORDER = NO_REVIEW_RECORDED_STAGE_SEQUENCE_ORDER;

export interface StageSequenceEvidence {
    observed_order: string[];
    expected_order: string[];
    code_changed: boolean;
    review_skill_ids: string[];
    review_skill_reference_paths: string[];
    review_artifact_keys: string[];
    reviewer_execution_modes: string[];
    violations: string[];
}

const CYCLE_BOUNDARY_EVENTS = new Set([
    'REVIEW_GATE_PASSED',
    'REVIEW_GATE_PASSED_WITH_OVERRIDE',
    'COMPLETION_GATE_FAILED',
    'COMPLETION_GATE_PASSED'
]);

const UPSTREAM_CYCLE_RESTART_EVENTS = new Set([
    'HANDSHAKE_DIAGNOSTICS_RECORDED',
    'SHELL_SMOKE_PREFLIGHT_RECORDED',
    'PREFLIGHT_CLASSIFIED'
]);

const CYCLE_LOCAL_STAGES = new Set([
    'HANDSHAKE_DIAGNOSTICS_RECORDED',
    'SHELL_SMOKE_PREFLIGHT_RECORDED',
    'PREFLIGHT_CLASSIFIED',
    'IMPLEMENTATION_STARTED',
    'COMPILE_GATE_PASSED',
    'REVIEW_PHASE_STARTED',
    'REVIEW_RECORDED',
    'REVIEW_GATE_PASSED'
]);

interface LatestCycleStages {
    entries: Map<string, TimelineEventEntry>;
    upperBoundExclusive: number;
}

function resolveExpectedStages(reviewRecordedRequired: boolean, compileGateRequired: boolean): string[] {
    const baseExpectedStages = reviewRecordedRequired
        ? [...STAGE_SEQUENCE_ORDER]
        : [...NO_REVIEW_RECORDED_STAGE_SEQUENCE_ORDER];
    return compileGateRequired
        ? baseExpectedStages
        : baseExpectedStages.filter((stage) => (
            stage !== 'IMPLEMENTATION_STARTED'
            && stage !== 'COMPILE_GATE_PASSED'
        ));
}

function findCycleFloor(events: TimelineEventEntry[], anchorEntry: TimelineEventEntry): number {
    const latestUpstreamRestart = findLatestTimelineEvent(
        events,
        (entry) => entry.sequence < anchorEntry.sequence && UPSTREAM_CYCLE_RESTART_EVENTS.has(entry.event_type)
    );
    if (!latestUpstreamRestart) {
        return Number.NEGATIVE_INFINITY;
    }
    const previousCycleEnd = findLatestTimelineEvent(
        events,
        (entry) => entry.sequence < latestUpstreamRestart.sequence && CYCLE_BOUNDARY_EVENTS.has(entry.event_type)
    );
    return previousCycleEnd ? previousCycleEnd.sequence : Number.NEGATIVE_INFINITY;
}

function findLatestCycleStages(events: TimelineEventEntry[], expectedStages: string[]): LatestCycleStages {
    const anchorStage = expectedStages[expectedStages.length - 1];
    const anchorEntry = anchorStage
        ? findLatestStageOccurrence(events, anchorStage, Number.POSITIVE_INFINITY)
        : null;
    const cycleFloorExclusive = anchorEntry ? findCycleFloor(events, anchorEntry) : Number.NEGATIVE_INFINITY;
    const upperBoundExclusive = anchorEntry ? anchorEntry.sequence + 1 : Number.POSITIVE_INFINITY;
    const entries = new Map<string, TimelineEventEntry>();
    for (const stage of expectedStages) {
        const lowerBoundExclusive = CYCLE_LOCAL_STAGES.has(stage) ? cycleFloorExclusive : Number.NEGATIVE_INFINITY;
        const latest = findLatestStageOccurrenceInRange(events, stage, lowerBoundExclusive, upperBoundExclusive);
        if (latest) {
            entries.set(stage, latest);
        }
    }
    return { entries, upperBoundExclusive };
}

function formatBackfillHint(events: TimelineEventEntry[], stage: string, upperBoundExclusive: number): string {
    return findLatestStageOccurrence(events, stage, upperBoundExclusive)
        ? ` Do not backfill '${stage}' from an older execution cycle.`
        : '';
}

function describeMissingStage(
    events: TimelineEventEntry[],
    missingStage: string,
    laterStage: string,
    laterEntry: TimelineEventEntry,
    upperBoundExclusive: number
): string {
    return `latest '${laterStage}' evidence (seq ${laterEntry.sequence}) has no matching ` +
        `'${missingStage}' evidence inside the latest execution cycle.` +
        formatBackfillHint(events, missingStage, upperBoundExclusive);
}

function collectSkippedStageIssues(
    events: TimelineEventEntry[],
    expectedStages: string[],
    { entries, upperBoundExclusive }: LatestCycleStages
): string[] {
    const issues: string[] = [];
    for (let index = 0; index < expectedStages.length; index += 1) {
        const stage = expectedStages[index];
        if (entries.has(stage)) {
            continue;
        }
        const laterStage = expectedStages
            .slice(index + 1)
            .find((candidate) => entries.has(candidate));
        const laterEntry = laterStage ? entries.get(laterStage) : undefined;
        if (laterStage && laterEntry) {
            issues.push(describeMissingStage(events, stage, laterStage, laterEntry, upperBoundExclusive));
        }
    }
    return issues;
}

function collectAdjacentStageIssues(
    events: TimelineEventEntry[],
    expectedStages: string[],
    { entries, upperBoundExclusive }: LatestCycleStages
): string[] {
    const issues: string[] = [];
    for (let index = 1; index < expectedStages.length; index += 1) {
        const previousStage = expectedStages[index - 1];
        const currentStage = expectedStages[index];
        const previousEntry = entries.get(previousStage);
        const currentEntry = entries.get(currentStage);
        if (!currentEntry) {
            continue;
        }
        if (!previousEntry) {
            issues.push(describeMissingStage(events, previousStage, currentStage, currentEntry, upperBoundExclusive));
        } else if (currentEntry.sequence < previousEntry.sequence) {
            issues.push(
                `latest '${currentStage}' evidence (seq ${currentEntry.sequence}) appears before ` +
                `latest '${previousStage}' evidence (seq ${previousEntry.sequence}) in the latest execution cycle.` +
                formatBackfillHint(events, previousStage, currentEntry.sequence)
            );
        }
    }
    return issues;
}

export function validateStageSequence(
    events: TimelineEventEntry[],
    codeChanged: boolean,
    timelinePath: string,
    reviewRecordedRequired: boolean = codeChanged,
    compileGateRequired = true
): StageSequenceEvidence {
    const normalizedTimelinePath = normalizePath(timelinePath);
    const expectedStages = resolveExpectedStages(reviewRecordedRequired, compileGateRequired);
    const latestCycle = findLatestCycleStages(events, expectedStages);
    // Both checks report a missing stage that stands right before a recorded one.
    const violations = [...new Set([
        ...collectSkippedStageIssues(events, expectedStages, latestCycle),
        ...collectAdjacentStageIssues(events, expectedStages, latestCycle)
    ])].map((issue) => (
        `Stage sequence violation in '${normalizedTimelinePath}': ${issue} Expected order: ${expectedStages.join(' → ')}.`
    ));

    // For code-changing tasks, PREFLIGHT_CLASSIFIED is mandatory
    if (codeChanged && !latestCycle.entries.has('PREFLIGHT_CLASSIFIED')) {
        violations.push(
            `Task timeline '${normalizedTimelinePath}' is missing PREFLIGHT_CLASSIFIED. ` +
            'Code-changing tasks must carry preflight classification evidence.'
        );
    }

    return {
        observed_order: expectedStages.filter((stage) => latestCycle.entries.has(stage)),
        expected_order: expectedStages,
        code_changed: codeChanged,
        review_skill_ids: [],
        review_skill_reference_paths: [],
        review_artifact_keys: [],
        reviewer_execution_modes: [],
        violations
    };
}
