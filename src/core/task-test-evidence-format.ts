import { isPlainRecord } from './records';

/**
 * Historical label for task-test records in history and audit output.
 *
 * It reads only top-level metadata of an already parsed artifact and the latest selection event.
 * It never authenticates, rewrites or gates evidence: existing gate checks keep that role, and
 * an old record of one task never blocks another task.
 */
export type TaskTestEvidenceFormat = 'CURRENT' | 'OLD_FORMAT' | 'NOT_EXECUTED' | 'MISSING' | 'UNRECOGNIZED';

export interface TaskTestEvidenceFormatSummary {
    format: TaskTestEvidenceFormat;
    label: string;
    blocking: false;
    visible_summary_line: string;
}

export const OLD_FORMAT_TASK_TEST_LABEL = 'old format, not checked';

const LABELS: Readonly<Record<TaskTestEvidenceFormat, string>> = Object.freeze({
    CURRENT: 'current format',
    OLD_FORMAT: OLD_FORMAT_TASK_TEST_LABEL,
    NOT_EXECUTED: 'no task tests executed',
    MISSING: 'no task-test record',
    UNRECOGNIZED: 'unrecognized record, not checked'
});

const SELECTION_EVENT = 'TASK_TEST_SELECTION_RECORDED';
const SELECTION_END_EVENTS = new Set(['TASK_RESET', 'TASK_DISCARDED']);

/** Current task-test runs carry both the validation plan and the process evidence. */
export function classifyTaskTestArtifactFormat(artifact: unknown): TaskTestEvidenceFormat {
    if (!isPlainRecord(artifact)) return 'UNRECOGNIZED';
    const plan = artifact.task_test_validation_plan;
    const process = artifact.task_test_process_evidence;
    if (plan !== undefined || process !== undefined) {
        return isPlainRecord(plan) && isPlainRecord(process) ? 'CURRENT' : 'UNRECOGNIZED';
    }
    const executed = artifact.command_executed !== false && artifact.status !== 'SKIPPED' && artifact.enabled !== false
        && (typeof artifact.exit_code === 'number' || artifact.timed_out === true);
    return executed ? 'OLD_FORMAT' : 'NOT_EXECUTED';
}

/** Format of the latest recorded selection, or null when no selection is in effect. */
export function classifyLatestTaskTestSelectionFormat(events: ReadonlyArray<unknown>): 'CURRENT' | 'OLD_FORMAT' | null {
    let latest: 'CURRENT' | 'OLD_FORMAT' | null = null;
    for (const event of events) {
        if (!isPlainRecord(event)) continue;
        if (SELECTION_END_EVENTS.has(String(event.event_type))) latest = null;
        if (event.event_type !== SELECTION_EVENT || event.outcome !== 'PASS') continue;
        const authority = isPlainRecord(event.details) ? event.details.task_test_selection_authority : undefined;
        if (!isPlainRecord(authority)) continue;
        latest = isPlainRecord(authority.validation_plan) ? 'CURRENT' : 'OLD_FORMAT';
    }
    return latest;
}

export function buildTaskTestEvidenceFormatSummary(input: {
    artifactPresent: boolean;
    artifact: unknown;
    events?: ReadonlyArray<unknown>;
}): TaskTestEvidenceFormatSummary {
    let format: TaskTestEvidenceFormat = input.artifactPresent ? classifyTaskTestArtifactFormat(input.artifact) : 'MISSING';
    if (format === 'MISSING' && classifyLatestTaskTestSelectionFormat(input.events ?? []) === 'OLD_FORMAT') format = 'OLD_FORMAT';
    const label = LABELS[format];
    const retained = format === 'OLD_FORMAT' || format === 'UNRECOGNIZED'
        ? ' Kept unchanged; it does not block other tasks.' : '';
    return { format, label, blocking: false, visible_summary_line: `Task-test evidence: ${label}.${retained}` };
}
