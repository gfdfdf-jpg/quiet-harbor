import * as fs from 'node:fs';
import * as path from 'node:path';
import { rebuildIndex } from '../../gate-runtime/reviews-index';
import {
    cleanupItemSizeBytes,
    directoryEntries,
    fileSizeBytes
} from './cleanup-filesystem-utils';
import type { CleanupItem } from './cleanup-types';
import { BUILT_IN_REVIEW_TYPE_IDS } from '../../core/review-catalog';
import { escapeRegExpLiteral, isCanonicalTaskId } from '../../core/task-ids';
import {
    hasConsistentReviewArtifactTaskId,
    readTaskIdFromJsonReviewArtifact
} from './cleanup-review-artifact-ownership';

export function collectTaskReviewArtifactsInventory(
    reviewsDir: string,
    activeTaskIds: ReadonlySet<string>,
    taskIdFilter?: ReadonlySet<string>
): CleanupItem[] {
    if (!fs.existsSync(reviewsDir)) return [];
    const items: CleanupItem[] = [];

    let entries: string[];
    try {
        entries = fs.readdirSync(reviewsDir).sort();
    } catch {
        return [];
    }
    const indexedTaskIdsByFileName = new Map(
        rebuildIndex(reviewsDir).entries.map((entry) => [entry.fileName, entry.taskId])
    );
    const activeTaskIdsLower = new Set(Array.from(activeTaskIds, (taskId) => taskId.toLowerCase()));

    for (const entry of entries) {
        const entryPath = path.join(reviewsDir, entry);
        const taskId = indexedTaskIdsByFileName.get(entry) || null;
        if (!taskId || activeTaskIdsLower.has(taskId.toLowerCase())) {
            continue;
        }
        if (taskIdFilter && !taskIdFilter.has(taskId)) {
            continue;
        }
        if (!hasConsistentReviewArtifactTaskId(entryPath, taskId)) {
            continue;
        }
        try {
            if (!fs.statSync(entryPath).isFile()) {
                continue;
            }
        } catch {
            continue;
        }
        items.push({
            path: entryPath,
            category: 'reviews',
            reason: 'retention-inventory',
            sizeBytes: fileSizeBytes(entryPath),
            taskId
        });
    }

    const isSelected = (taskId: string | null): taskId is string => Boolean(taskId && isCanonicalTaskId(taskId)
        && !activeTaskIdsLower.has(taskId.toLowerCase()) && (!taskIdFilter || taskIdFilter.has(taskId)));
    const unindexedEntries = entries.filter((entry) => !indexedTaskIdsByFileName.has(entry));
    items.push(...collectTaskIntermediateReviewOutputs(reviewsDir, unindexedEntries, isSelected));
    return items;
}

const TASK_ID_CAPTURE = '(T-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)';
// A review type starts with a lower-case letter and may hold dashes. A lower-case segment could therefore belong to the
// task id or to the type, so a name with one tells no certain owner and its file stays.
const TYPED_TASK_ID_CAPTURE = `(T-[A-Za-z0-9]+(?:-[A-Z0-9][A-Za-z0-9]*)*)-(?:${BUILT_IN_REVIEW_TYPE_IDS.map(escapeRegExpLiteral).join('|')})`;
const SHA256 = '[0-9a-f]{64}';
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';

interface ReviewOutputKind {
    /** The first group is the owner. A pattern without a group belongs to records that name their task inside. */
    readonly pattern: RegExp;
    /** `raw` is the text of a refused report: it may be broken JSON, so only its name tells the owner. */
    readonly shape: 'record' | 'tree' | 'raw';
}

function fileKind(name: string, shape: 'record' | 'raw' = 'record'): ReviewOutputKind {
    return { pattern: new RegExp(`^${name}(?:\\.gz)?$`, 'u'), shape };
}

function treeKind(name: string): ReviewOutputKind {
    return { pattern: new RegExp(`^${name}$`, 'u'), shape: 'tree' };
}

// Task-owned review intermediates that the reviews index does not list. The healthy-DONE retention removes
// them with the task's other disposable review artifacts; receipts and final reports stay retained. A tree is one
// unit and is taken only when every file in it is an unshared regular file whose embedded task_id (if any) agrees.
const TASK_INTERMEDIATE_REVIEW_OUTPUTS: readonly ReviewOutputKind[] = Object.freeze([
    fileKind(`${TASK_ID_CAPTURE}-review-classification-${SHA256}\\.json`),
    fileKind(`${TASK_ID_CAPTURE}-source-acceptance-[0-9a-f]{40}(?:[0-9a-f]{24})?\\.json`),
    fileKind(`${TASK_ID_CAPTURE}-scoped-diff-summary\\.json`),
    // Match only the files published by the parent audit. fileKind also accepts gzip copies.
    { pattern: new RegExp(`^${TASK_ID_CAPTURE}-parent-(?:contract|validation-[0-9a-f]{24})(?:-${SHA256})?\\.json$`, 'u'), shape: 'record' },
    { pattern: new RegExp(`^${TASK_ID_CAPTURE}-parent-validation-[0-9a-f]{24}-output-${UUID}\\.log$`, 'u'), shape: 'record' },
    fileKind(`${TASK_ID_CAPTURE}-full-suite-output-${UUID}\\.log`),
    treeKind(`${TASK_ID_CAPTURE}-full-suite-failure-evidence`),
    treeKind(`${TASK_ID_CAPTURE}-full-suite-validation\\.json\\.snapshots`),
    treeKind(`${TASK_ID_CAPTURE}-full-suite-reports`),
    fileKind(`${TASK_ID_CAPTURE}-(?:preflight-snapshot|review-history-(?:state|navigation|journal)|final-navigation)\\.json`),
    fileKind(`${TASK_ID_CAPTURE}-task-mode-entry-failure(?:-${UUID})?\\.json`),
    fileKind(`T-.+-(?:accepted-claims-${SHA256}|output-correction(?:-attempt-\\d+-${SHA256})?)\\.json`),
    fileKind(`${TYPED_TASK_ID_CAPTURE}-rejected-output-${SHA256}\\.md`, 'raw'),
    treeKind(`${TYPED_TASK_ID_CAPTURE}-evidence-manifest-values`)
]);

function resolveReviewOutputOwner(kind: ReviewOutputKind, entry: string, entryPath: string): string | null {
    const named = kind.pattern.exec(entry)?.[1];
    if (named) return named;
    const recorded = readTaskIdFromJsonReviewArtifact(entryPath);
    return recorded && entry.startsWith(`${recorded}-`) ? recorded : null;
}

function isOwnedReviewOutput(kind: ReviewOutputKind, entryPath: string, stat: fs.Stats, taskId: string): boolean {
    if (kind.shape === 'tree') return isTaskOwnedTree(entryPath, taskId);
    if (!stat.isFile()) return false;
    return kind.shape === 'raw' ? stat.nlink === 1 : hasConsistentReviewArtifactTaskId(entryPath, taskId);
}

const INTERMEDIATE_COMMAND_MARKER = '-intermediate-command-';

function collectTaskIntermediateReviewOutputs(
    reviewsDir: string,
    unindexedEntries: readonly string[],
    isSelected: (taskId: string | null) => taskId is string
): CleanupItem[] {
    const items: CleanupItem[] = [];
    const add = (entryPath: string, taskId: string, stat: fs.Stats): void => {
        items.push({ path: entryPath, category: 'reviews', reason: 'retention-inventory',
            sizeBytes: cleanupItemSizeBytes(entryPath, stat), taskId });
    };
    for (const entry of unindexedEntries) {
        const kind = TASK_INTERMEDIATE_REVIEW_OUTPUTS.find(({ pattern }) => pattern.test(entry));
        if (!kind) continue;
        const entryPath = path.join(reviewsDir, entry);
        const taskId = resolveReviewOutputOwner(kind, entry, entryPath);
        if (!isSelected(taskId)) continue;
        const stat = fs.lstatSync(entryPath, { throwIfNoEntry: false });
        if (stat && isOwnedReviewOutput(kind, entryPath, stat, taskId)) add(entryPath, taskId, stat);
    }
    const attemptsDir = path.join(reviewsDir, 'intermediate-attempts');
    if (isRealDirectory(attemptsDir)) {
        for (const attempt of directoryEntries(attemptsDir)) {
            const attemptPath = path.join(attemptsDir, attempt);
            const taskId = resolveIntermediateAttemptTaskId(attemptPath);
            if (isSelected(taskId)) add(attemptPath, taskId, fs.lstatSync(attemptPath));
        }
    }
    const validationDir = path.join(reviewsDir, 'project-validation');
    if (isRealDirectory(validationDir)) {
        for (const taskId of directoryEntries(validationDir)) {
            const taskPath = path.join(validationDir, taskId);
            if (isSelected(taskId) && isTaskOwnedTree(taskPath, taskId)) add(taskPath, taskId, fs.lstatSync(taskPath));
        }
    }
    return items;
}

function isRealDirectory(directory: string): boolean {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    return Boolean(stat?.isDirectory() && !stat.isSymbolicLink());
}

/** A whole tree of one task: real directories and unshared regular files only, no lock, no foreign task_id. */
function isTaskOwnedTree(directory: string, taskId: string): boolean {
    return isRealDirectory(directory) && directoryEntries(directory).every((entry) => {
        const entryPath = path.join(directory, entry);
        if (entry.endsWith('.lock')) return false;
        return isRealDirectory(entryPath) ? isTaskOwnedTree(entryPath, taskId)
            : hasConsistentReviewArtifactTaskId(entryPath, taskId);
    });
}

/** One run-intermediate-command attempt directory holds only one task's JSON and log pair; anything else stays. */
function resolveIntermediateAttemptTaskId(attemptPath: string): string | null {
    const stat = fs.lstatSync(attemptPath, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return null;
    let taskId: string | null = null;
    for (const file of directoryEntries(attemptPath)) {
        const marker = file.indexOf(INTERMEDIATE_COMMAND_MARKER);
        const fileTaskId = marker > 0 ? file.slice(0, marker) : null;
        const filePath = path.join(attemptPath, file);
        if (!fileTaskId || !/\.(?:json|log)$/u.test(file) || (taskId !== null && fileTaskId !== taskId)
            || !fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile()
            || !hasConsistentReviewArtifactTaskId(filePath, fileTaskId)) {
            return null;
        }
        taskId = fileTaskId;
    }
    return taskId;
}
