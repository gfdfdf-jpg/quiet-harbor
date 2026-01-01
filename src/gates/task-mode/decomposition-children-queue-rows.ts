import {
    formatActiveTaskQueueTable,
    parseCanonicalActiveTaskQueue,
    replaceTaskMdTableCell,
    type CanonicalActiveTaskQueueRow
} from '../../core/task-md-table';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import {
    extractExplicitLinkedChildTaskIds,
    formatDecomposedTaskProvenanceNote
} from '../next-step/next-step-task-queue';
import type { StrictDecompositionWorkPackage, StrictDecompositionWorkPackageContract } from './strict-decomposition-work-package-contract';

const MAX_TITLE_LENGTH = 180;
const MAX_NOTES_FRAGMENT_LENGTH = 600;
const REQUIRED_REVIEWS_SENTENCE_PATTERN = /(^|[.!?]\s+|;\s*|\r?\n[ \t]*)(required\s+reviews\b|reviews(?=\s*:))/giu;

function sanitizeCell(value: string, maxLength: number): string {
    const text = value.replace(/[|\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim();
    return text.length > maxLength ? `${text.slice(0, maxLength - 3).trimEnd()}...` : text;
}

function asSentence(value: string): string {
    const text = sanitizeCell(value, MAX_NOTES_FRAGMENT_LENGTH);
    return /[.!?]$/u.test(text) ? text : `${text}.`;
}

const STALE_PARENT_WIP_NOTE = 'Parent WIP: stale (HEAD moved after its capture), not restored; start from the current HEAD.';

function buildChildNotes(parentTaskId: string, pkg: StrictDecompositionWorkPackage, index: number, total: number, contractSha: string,
    staleParentWip: boolean): string {
    return [
        `Parent: ${parentTaskId} (work package ${index + 1} of ${total}; contract sha256 ${contractSha.slice(0, 12)}).`,
        ...(staleParentWip ? [STALE_PARENT_WIP_NOTE] : []),
        `Root cause area: ${pkg.root_cause_area}.`,
        `Obligations: ${pkg.scope_obligations.map(asSentence).join(' ')}`,
        `Verify: ${pkg.validation_contract.map(asSentence).join(' ')}`,
        ...(pkg.required_review_types.length > 0 ? [`Required reviews: ${pkg.required_review_types.join(', ')}.`] : [])
    ].join(' ');
}

/** Generated notes must carry exactly the package's review declaration and no child-list marker of their own. */
function findChildNotesViolation(childTaskId: string, notes: string, pkg: StrictDecompositionWorkPackage, knownTaskIds: string[]): string | null {
    const declarations = [...notes.matchAll(REQUIRED_REVIEWS_SENTENCE_PATTERN)].length;
    if (declarations !== (pkg.required_review_types.length > 0 ? 1 : 0)) {
        return `work package ${childTaskId} text would add another review declaration to its TASK.md notes`;
    }
    if (extractExplicitLinkedChildTaskIds(notes, knownTaskIds, childTaskId).length > 0) {
        return `work package ${childTaskId} text would read as a child-task list in its TASK.md notes`;
    }
    return null;
}

function buildChildRows(params: {
    parentRow: CanonicalActiveTaskQueueRow;
    contract: StrictDecompositionWorkPackageContract;
    contractSha: string;
    knownTaskIds: string[];
    today: string;
    staleParentWip: boolean;
}): { rows: string[]; violations: string[] } {
    const packages = params.contract.work_packages;
    const violations: string[] = [];
    const titles = new Set<string>();
    const rows = packages.map((pkg, index) => {
        const title = sanitizeCell(pkg.objective, MAX_TITLE_LENGTH);
        if (titles.has(title.toLowerCase())) violations.push(`work package ${pkg.task_id} repeats the title of another package`);
        titles.add(title.toLowerCase());
        const notes = buildChildNotes(params.parentRow.taskId, pkg, index, packages.length, params.contractSha, params.staleParentWip);
        const violation = findChildNotesViolation(pkg.task_id, notes, pkg, params.knownTaskIds);
        if (violation) violations.push(violation);
        const cells = [pkg.task_id, 'TODO', params.parentRow.priority, params.parentRow.area, title,
            params.parentRow.owner, params.today, pkg.profile, notes];
        return `| ${cells.join(' | ')} |`;
    });
    return { rows, violations };
}

function findInsertionLineIndex(parentRow: CanonicalActiveTaskQueueRow, rows: readonly CanonicalActiveTaskQueueRow[]): number {
    const prefix = `${parentRow.taskId.toLowerCase()}-`;
    return rows.reduce((lineIndex, row) => (
        row.taskId.toLowerCase().startsWith(prefix) ? Math.max(lineIndex, row.lineIndex) : lineIndex
    ), parentRow.lineIndex);
}

/** Whether TASK.md already holds these children: none of them, all of them, or the reason a partial set blocks the command. */
export function assessExistingRows(
    taskEntries: Map<string, TaskQueueEntry>,
    parentTaskId: string,
    childTaskIds: string[]
): 'none' | 'complete' | string {
    const parentNotes = taskEntries.get(parentTaskId)?.notes || '';
    const linked = extractExplicitLinkedChildTaskIds(parentNotes, taskEntries.keys(), parentTaskId);
    const existing = childTaskIds.filter((childTaskId) => taskEntries.has(childTaskId));
    if (existing.length === childTaskIds.length && linked.length === childTaskIds.length
        && childTaskIds.every((childTaskId) => linked.includes(childTaskId))) {
        return 'complete';
    }
    if (existing.length === 0 && linked.length === 0 && !/\bdecomposition\s+source\s*:/iu.test(parentNotes)) {
        return 'none';
    }
    return `TASK.md already holds part of this decomposition (existing child rows: ${existing.join(', ') || 'none'}; `
        + `linked children: ${linked.join(', ') || 'none'}). Complete or remove the partial rows and links by hand, then rerun this command.`;
}

/** TASK.md with the child rows and the parent provenance note added, or the reason they cannot be added. */
export function buildQueueChange(original: string, parentTaskId: string, contract: StrictDecompositionWorkPackageContract,
    contractSha: string, childTaskIds: string[], staleParentWip: boolean): string | { next: string } {
    const parsed = parseCanonicalActiveTaskQueue(original);
    if (!parsed.found) return parsed.unavailableReason || 'Canonical Active Queue table not found.';
    const parentRow = parsed.rows.find((row) => row.taskId === parentTaskId);
    if (!parentRow) return `TASK.md has no ${parentTaskId} row.`;
    const collisions = childTaskIds.filter((childTaskId) => parsed.rows.some((row) => row.taskId === childTaskId));
    if (collisions.length > 0) return `TASK.md already has rows ${collisions.join(', ')}.`;
    const knownTaskIds = [...parsed.rows.map((row) => row.taskId), ...childTaskIds];
    const today = new Date().toISOString().slice(0, 10);
    const childRows = buildChildRows({ parentRow, contract, contractSha, knownTaskIds, today, staleParentWip });
    if (childRows.violations.length > 0) return `The work-package contract cannot become TASK.md rows: ${childRows.violations.join('; ')}.`;
    const provenance = formatDecomposedTaskProvenanceNote({ source: 'orchestrator', childTaskIds, recordedOn: today });
    const parentNotes = parentRow.notes.trim() ? `${parentRow.notes.trim()} ${provenance}` : provenance;
    const linked = extractExplicitLinkedChildTaskIds(parentNotes, knownTaskIds, parentTaskId);
    if (linked.length !== childTaskIds.length || childTaskIds.some((childTaskId) => !linked.includes(childTaskId))) {
        return `The parent notes would not link exactly ${childTaskIds.join(', ')} (parsed: ${linked.join(', ') || 'none'}).`;
    }
    const updatedParentLine = replaceTaskMdTableCell(parentRow.rawLine, 8, ` ${parentNotes} `);
    if (!updatedParentLine) return 'Failed to replace the TASK.md parent notes cell.';
    const newline = original.includes('\r\n') ? '\r\n' : '\n';
    const lines = original.split(/\r?\n/u);
    lines[parentRow.lineIndex] = updatedParentLine;
    lines.splice(findInsertionLineIndex(parentRow, parsed.rows) + 1, 0, ...childRows.rows);
    return { next: formatActiveTaskQueueTable(lines.join(newline)) };
}
