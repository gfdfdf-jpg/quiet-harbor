const MAX_TIMELINE_WARNING_DETAIL_ITEMS = 5;

export type TimelineIssueKind = 'INVALID' | 'LEGACY' | 'INCOMPLETE' | 'INTEGRITY_FAILED';

export interface TimelineWarningDetail {
    task_id: string | null;
    file_name: string;
    kind: TimelineIssueKind | 'INVALID_FILE';
    details: string[];
    details_omitted_count: number;
    message: string;
    repair_guidance: string;
    timeline_path: string;
    task_status: string | null;
}

export interface TimelineIssueInput {
    taskId: string;
    cliPrefix?: string;
    fileName: string;
    timelinePath: string;
    taskStatus?: string | null;
    taskStatusScopeProvided?: boolean;
    taskStatusKnown?: boolean;
    statusSurface?: boolean;
    integrityStatus: string;
    completenessStatus: string;
    eventsMissing: string[];
    integrityViolations: string[];
}

function shortenIssueDetails(details: string[]): string {
    const normalized = normalizeIssueDetails(details);
    if (normalized.length === 0) {
        return 'none recorded';
    }
    return normalized.slice(0, 3).join('; ');
}

function normalizeIssueDetails(details: string[]): string[] {
    return details
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
}

function buildBoundedIssueDetails(details: string[]): { details: string[]; omittedCount: number } {
    const normalized = normalizeIssueDetails(details);
    const selected = normalized.slice(0, MAX_TIMELINE_WARNING_DETAIL_ITEMS);
    if (normalized.length > selected.length) {
        const priorityDetail = normalized.find((detail) => !selected.includes(detail) && /COMPLETION_GATE_PASSED/u.test(detail))
            || normalized.find((detail) => !selected.includes(detail) && /FULL_SUITE_VALIDATION/u.test(detail));
        if (priorityDetail && selected.length > 0) {
            selected[selected.length - 1] = priorityDetail;
        }
    }
    return {
        details: selected,
        omittedCount: Math.max(0, normalized.length - selected.length)
    };
}

function buildTimelineRepairGuidance(
    kind: TimelineIssueKind,
    taskId: string,
    timelinePath: string,
    taskStatus?: string | null,
    cliPrefix = 'node bin/garda.js'
): string {
    const displayPath = timelinePath.replace(/\\/g, '/');
    switch (kind) {
        case 'INVALID':
            return `inspect ${displayPath}; remove or restore malformed/foreign records, then run ${cliPrefix} repair rebuild-indexes --confirm --target-root "."`;
        case 'LEGACY':
            return `keep as historical evidence or replay/re-enter ${taskId} through current gates; then run ${cliPrefix} repair rebuild-indexes --confirm --target-root "."`;
        case 'INTEGRITY_FAILED':
            return `treat ${displayPath} as tampered/corrupt evidence; restore from trusted backup or reset the task before rebuilding indexes`;
        case 'INCOMPLETE':
            if (taskStatus === 'BLOCKED') {
                return `resolve the active BLOCKED task state for ${taskId} in TASK.md, then resume with ${cliPrefix} next-step "${taskId}" --repo-root "."`;
            }
            if (taskStatus === 'SPLIT_REQUIRED') {
                return `complete the SPLIT_REQUIRED decomposition path for ${taskId} in TASK.md, then resume with ${cliPrefix} next-step "${taskId}" --repo-root "."`;
            }
            return `resume ${taskId} with ${cliPrefix} next-step "${taskId}" --repo-root "." and complete the missing lifecycle gates`;
        default:
            return `inspect ${displayPath}`;
    }
}

function normalizeTimelineTaskStatus(taskStatus?: string | null): string {
    return String(taskStatus || '')
        .trim()
        .replace(/^[^A-Za-z0-9_]+/u, '')
        .trim()
        .toUpperCase()
        .replace(/\s+/gu, '_');
}

function shouldSuppressStatusTimelineIncomplete(input: TimelineIssueInput): boolean {
    if (input.statusSurface !== true) {
        return false;
    }

    const normalizedStatus = normalizeTimelineTaskStatus(input.taskStatus);
    return normalizedStatus === 'DONE'
        || normalizedStatus === 'DECOMPOSED'
        || (input.taskStatusScopeProvided === true && input.taskStatusKnown !== true);
}

export function buildTimelineWarningDetail(input: TimelineIssueInput): TimelineWarningDetail | null {
    let kind: TimelineIssueKind | null = null;
    let details: string[] = [];

    if (input.integrityStatus === 'MISSING' || input.integrityStatus === 'EMPTY') {
        kind = 'INVALID';
        details = input.integrityViolations.length > 0
            ? input.integrityViolations
            : [`integrity status ${input.integrityStatus}`];
    } else if (
        input.integrityStatus === 'FAILED'
        && input.integrityViolations.some((violation) =>
            violation.includes('invalid JSON') || violation.includes('foreign task_id')
        )
    ) {
        kind = 'INVALID';
        details = input.integrityViolations;
    } else if (input.integrityStatus === 'FAILED') {
        kind = 'INTEGRITY_FAILED';
        details = input.integrityViolations;
    } else if (input.integrityStatus === 'LEGACY_ONLY' || input.integrityStatus === 'PASS_WITH_LEGACY_PREFIX') {
        kind = 'LEGACY';
        details = [`integrity status ${input.integrityStatus}`];
    } else if (input.completenessStatus !== 'COMPLETE') {
        if (shouldSuppressStatusTimelineIncomplete(input)) {
            return null;
        }
        kind = 'INCOMPLETE';
        details = input.eventsMissing;
    }

    if (!kind) {
        return null;
    }

    const repairGuidance = buildTimelineRepairGuidance(kind, input.taskId, input.timelinePath, input.taskStatus, input.cliPrefix);
    const boundedDetails = buildBoundedIssueDetails(details);
    const statusLayerNote = input.statusSurface === true
        ? ' Note: task-cycle diagnostic; workspace readiness is evaluated separately.'
        : '';
    return {
        task_id: input.taskId,
        file_name: input.fileName,
        kind,
        details: boundedDetails.details,
        details_omitted_count: boundedDetails.omittedCount,
        message: `${kind} timeline: ${input.fileName} (${shortenIssueDetails(details)}). Repair: ${repairGuidance}.${statusLayerNote}`,
        repair_guidance: repairGuidance,
        timeline_path: input.timelinePath.replace(/\\/g, '/'),
        task_status: input.taskStatus || null
    };
}

export function buildInvalidTimelineFileWarningDetail(fileName: string, timelinePath: string): TimelineWarningDetail {
    const stem = fileName.endsWith('.jsonl') ? fileName.slice(0, -'.jsonl'.length).trim() : fileName;
    const repairGuidance = `remove or rename ${timelinePath.replace(/\\/g, '/')} to a canonical T-<segment>(-<segment>)*.jsonl timeline filename before rebuilding derived indexes`;
    return {
        task_id: null,
        file_name: fileName,
        kind: 'INVALID_FILE',
        details: [`invalid task id '${stem}'`],
        details_omitted_count: 0,
        message: `INVALID timeline file: ${fileName} (invalid task id '${stem}'). Repair: ${repairGuidance}`,
        repair_guidance: repairGuidance,
        timeline_path: timelinePath.replace(/\\/g, '/'),
        task_status: null
    };
}
