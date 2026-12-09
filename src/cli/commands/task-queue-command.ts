import * as path from 'node:path';
import { writeContainedFile } from '../../core/contained-filesystem';
import { readTransactionBytes } from '../../core/file-transaction-journal';
import { TASK_ARCHIVE_FILENAME, TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { buildExactTaskIdReferencePattern } from '../../core/task-ids';
import { assertCanonicalActiveTaskQueueIntegrity, findFirstCanonicalQueueTableIndexes, parseCanonicalActiveTaskQueue } from '../../core/task-md-table';
import { withTaskQueueTransaction, writeTaskQueueFile } from '../../core/task-queue/task-queue-repository';
import { isTaskQueueDoneStatus } from '../../core/task-queue/active-task-state';
import { parseOptions } from './cli-parsing';

export const TASK_ROW_DEFINITIONS = {
    '--repo-root': { key: 'repoRoot', type: 'string' },
    '--target-root': { key: 'repoRoot', type: 'string' }
};

function readQueue(content: string) {
    const queue = parseCanonicalActiveTaskQueue(content);
    if (!queue.found) throw new Error(queue.unavailableReason ?? 'Task queue unavailable.');
    return queue;
}

export function handleTaskQueueRow(taskId: string, action: 'show' | 'archive', argv: string[]): void {
    const { options } = parseOptions(argv, TASK_ROW_DEFINITIONS);
    const root = path.resolve(String(options.repoRoot || '.'));
    const taskPath = path.join(root, TASK_QUEUE_FILENAME);
    if (action === 'show') {
        const findRow = (filePath: string) => {
            const content = readTransactionBytes(root, filePath)?.toString('utf8');
            if (content === undefined && filePath !== taskPath) return undefined;
            const queue = readQueue(content ?? '');
            assertCanonicalActiveTaskQueueIntegrity({
                ...queue, diagnostics: queue.diagnostics?.filter(item => item.taskId?.toLowerCase() === taskId.toLowerCase())
            });
            return queue.rows.find(row => row.taskId === taskId);
        };
        const row = findRow(taskPath);
        if (row) {
            console.log(row.rawLine);
            return;
        }
        // Report archived IDs too, so an agent can check an ID before proposing it.
        const archivedRow = findRow(path.join(root, TASK_ARCHIVE_FILENAME));
        if (!archivedRow) throw new Error(`Task '${taskId}' was not found in the Active Queue.`);
        console.log(`Task ${taskId} is archived in ${TASK_ARCHIVE_FILENAME}: ${archivedRow.rawLine}`);
        return;
    }

    withTaskQueueTransaction(taskPath, message => { throw new Error(message); }, () => {
        const content = readTransactionBytes(root, taskPath)?.toString('utf8') ?? '';
        const queue = readQueue(content);
        assertCanonicalActiveTaskQueueIntegrity(queue);
        const { rows } = queue;
        const row = rows.find(row => row.taskId === taskId);
        if (!row || !isTaskQueueDoneStatus(row.status)) {
            throw new Error(`Only a DONE Active Queue row can be archived: ${taskId}.`);
        }
        const foldedId = taskId.toLowerCase();
        // Child and follow-up IDs are allocated from Active Queue rows only, so a row leaves after its ancestors.
        const ancestor = rows.find(candidate => foldedId.startsWith(`${candidate.taskId.toLowerCase()}-`));
        if (ancestor) throw new Error(`Archive ${ancestor.taskId} before ${taskId}: new IDs under it are allocated from the Active Queue.`);
        const reference = buildExactTaskIdReferencePattern(foldedId);
        const liveRelation = rows.find(candidate => !isTaskQueueDoneStatus(candidate.status)
            && (reference.test(candidate.notes.toLowerCase()) || candidate.taskId.toLowerCase().startsWith(`${foldedId}-`)));
        if (liveRelation) throw new Error(`Task ${liveRelation.taskId} still needs ${taskId} in the Active Queue.`);

        const archivePath = path.join(root, TASK_ARCHIVE_FILENAME);
        const archived = readTransactionBytes(root, archivePath)?.toString('utf8');
        const archiveQueue = archived === undefined ? null : readQueue(archived);
        if (archiveQueue) assertCanonicalActiveTaskQueueIntegrity(archiveQueue);
        const existing = archiveQueue?.rows.find(item => item.taskId.toLowerCase() === foldedId);
        if (existing && existing.rawLine !== row.rawLine) {
            throw new Error(`The archive already has a different row for ${taskId}.`);
        }
        if (!existing) {
            const newline = archived?.includes('\r\n') ? '\r\n' : '\n';
            const archive = archived ?? [
                '# Task Archive', '', '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
                '|---|---|---|---|---|---|---|---|---|', ''
            ].join(newline);
            const lines = archive.split(/\r?\n/u);
            const table = findFirstCanonicalQueueTableIndexes(lines);
            if (!table) throw new Error('Task archive table is missing.');
            lines.splice(table.rowsEndIndex, 0, row.rawLine);
            // Write the archive first. A retry can finish moving an identical row if queue publication failed.
            writeContainedFile(root, archivePath, lines.join(newline));
        }
        const lines = content.split(/\r?\n/u);
        lines.splice(row.lineIndex, 1);
        writeTaskQueueFile(taskPath, lines.join(content.includes('\r\n') ? '\r\n' : '\n'));
    });
    console.log(`Archived ${taskId} in ${TASK_ARCHIVE_FILENAME}.`);
}
