import * as fs from 'node:fs';
import * as path from 'node:path';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { withTaskQueueTransaction, writeTaskQueueFile } from '../../core/task-queue/task-queue-repository';
import { ensureDirectory, pathExists, readTextFile } from '../../core/filesystem';
import {
    buildTaskContentWithExistingQueue,
    getTaskQueueTableRange,
    setTaskQueueRowsInManagedBlock
} from '../content-builders';
import type { InstallFilesystemStage } from './install-contracts';

export interface RunInstallTaskStageOptions {
    sourceRoot: string;
    targetRoot: string;
    dryRun: boolean;
    preserveExisting: boolean;
    answerDependentOnly: boolean;
    filesystem: InstallFilesystemStage;
}

function inspectSafeTaskFile(taskPath: string, targetRoot: string): boolean {
    const resolvedTargetRoot = path.resolve(targetRoot);
    const resolvedTaskPath = path.resolve(taskPath);
    const relativePath = path.relative(resolvedTargetRoot, resolvedTaskPath);
    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
        throw new Error(`GARDA_INSTALL_BLOCKED: TASK.md escapes target root: ${taskPath}`);
    }

    let stats: fs.Stats;
    try {
        stats = fs.lstatSync(taskPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return false;
        }
        throw error;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new Error(`GARDA_INSTALL_BLOCKED: TASK.md must be a regular file inside target root: ${taskPath}`);
    }
    return true;
}

function buildTaskContentPreservingExplicitEmptyQueue(
    templateContent: string,
    existingContent: string
): string | null {
    const nextContent = buildTaskContentWithExistingQueue(templateContent, existingContent);
    if (!nextContent) return null;

    const existingQueue = getTaskQueueTableRange(existingContent);
    if (existingQueue && existingQueue.rowsStartIndex === existingQueue.rowsEndIndex) {
        return setTaskQueueRowsInManagedBlock(nextContent, []);
    }
    return nextContent;
}

export function runInstallTaskStage(options: RunInstallTaskStageOptions): void {
    if (options.dryRun) return runInstallTaskStageLocked(options);
    ensureDirectory(options.targetRoot);
    const taskPath = path.join(options.targetRoot, TASK_QUEUE_FILENAME);
    inspectSafeTaskFile(taskPath, options.targetRoot);
    return withTaskQueueTransaction(taskPath, (message) => { throw new Error(message); }, () => (
        runInstallTaskStageLocked({
            ...options,
            filesystem: {
                ...options.filesystem,
                writeTextFile: (filePath, content) => {
                    if (path.resolve(filePath) !== path.resolve(taskPath)) {
                        throw new Error('Task installation attempted to write a non-queue path.');
                    }
                    writeTaskQueueFile(filePath, content);
                }
            }
        })
    ));
}

/** Moves the rows of an existing queue onto the current template. */
function alignExistingTaskFile(options: RunInstallTaskStageOptions, sourcePath: string, destPath: string): void {
    const { dryRun, preserveExisting, answerDependentOnly, filesystem } = options;
    const { metrics } = filesystem;
    if (!dryRun) {
        filesystem.backupFile(destPath, TASK_QUEUE_FILENAME);
    }
    const templateContent = filesystem.getTemplateContent(sourcePath, TASK_QUEUE_FILENAME);
    if (templateContent === null) return;

    const existingContent = readTextFile(destPath);
    const nextContent = buildTaskContentPreservingExplicitEmptyQueue(templateContent, existingContent);
    if (!answerDependentOnly && preserveExisting) metrics.skippedExisting++;
    if (nextContent && nextContent !== existingContent) {
        if (!dryRun) {
            filesystem.writeTextFile(destPath, nextContent);
        }
        metrics.aligned++;
    }
    if (!answerDependentOnly && !preserveExisting) metrics.deployed++;
}

function runInstallTaskStageLocked(options: RunInstallTaskStageOptions): void {
    const { sourceRoot, targetRoot, dryRun, answerDependentOnly, filesystem } = options;
    const sourcePath = path.join(sourceRoot, TASK_QUEUE_FILENAME);
    const destPath = path.join(targetRoot, TASK_QUEUE_FILENAME);
    if (!pathExists(sourcePath)) return;
    const destDir = path.dirname(destPath);
    if (!dryRun && !pathExists(destDir)) {
        ensureDirectory(destDir);
    }

    if (inspectSafeTaskFile(destPath, targetRoot)) {
        alignExistingTaskFile(options, sourcePath, destPath);
        return;
    }
    // An answer-dependent dry run only counts the missing file.
    if (!answerDependentOnly || !dryRun) {
        const content = filesystem.getTemplateContent(sourcePath, TASK_QUEUE_FILENAME);
        if (content && !dryRun) {
            filesystem.writeTextFile(destPath, content);
        }
    }
    filesystem.metrics.deployed++;
}
