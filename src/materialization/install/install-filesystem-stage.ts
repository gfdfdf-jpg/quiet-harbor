import * as fs from 'node:fs';
import * as path from 'node:path';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { pathExists, readTextFile } from '../../core/filesystem';
import { formatJson } from '../../core/json';
import {
    bindContainedDestination,
    ensureContainedDirectory,
    removeContainedPath,
    writeContainedFile
} from '../../core/contained-filesystem';
import {
    INSTALL_BACKUP_CANDIDATE_PATHS,
    CLAUDE_AGENTS_IMPORT,
    MANAGED_END,
    MANAGED_START,
    buildTaskContentWithExistingQueue,
    removeClaudeAgentsImportLine,
    syncManagedBlockInContent
} from '../content-builders';
import {
    applyMaterializationStage,
    createCopyFileStage,
    createRemoveFileStage,
    createWriteTextFileStage
} from '../staged-side-effects';
import { withLifecycleRuntimeMutationGenerationForPath } from '../../lifecycle/runtime-mutation-generation';
import type {
    InstallFilesystemStage,
    InstallStageMetrics
} from './install-contracts';

export interface CreateInstallFilesystemStageOptions {
    targetRoot: string;
    backupRoot: string;
    dryRun: boolean;
    skipBackups: boolean;
    deploymentDate: string;
    canonicalEntryFile: string;
    /** Shared canonical file another provider's entrypoint imports; its existing unmarked text is the user's and stays. */
    sharedCanonicalEntryFile?: string | null;
}

export function escapeInstallRegex(text: string): string {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Returns the content with the current managed block, or null when it is already current. */
function applyManagedBlock(
    relativePath: string, content: string, managedBlock: string, isSharedCanonicalFile: boolean
): string | null {
    if (relativePath === 'CLAUDE.md' && managedBlock === CLAUDE_AGENTS_IMPORT
        && content.split(/\r?\n/u).includes(CLAUDE_AGENTS_IMPORT) && !content.includes(MANAGED_START)) {
        return null;
    }
    if (isSharedCanonicalFile && content.trim() && !content.includes(MANAGED_START)) {
        return `${managedBlock}\r\n\r\n${content}`;
    }
    const result = syncManagedBlockInContent(content, managedBlock);
    return result.changed ? result.content : null;
}

/** Returns the trimmed user text left without Garda's block or import line, or null when neither is present. */
function removeManagedContent(relativePath: string, content: string): string | null {
    const pattern = new RegExp(
        `${escapeInstallRegex(MANAGED_START)}[\\s\\S]*?${escapeInstallRegex(MANAGED_END)}`,
        'm'
    );
    if (pattern.test(content)) return content.replace(pattern, '').trim();
    return relativePath === 'CLAUDE.md' ? removeClaudeAgentsImportLine(content)?.trim() ?? null : null;
}

function removeEmptyParentDirectories(targetRoot: string, startDir: string): void {
    let current = path.resolve(startDir);
    const root = path.resolve(targetRoot);
    while (current !== root) {
        const relative = path.relative(root, current);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
            return;
        }
        bindContainedDestination(targetRoot, current);
        if (
            !pathExists(current)
            || !fs.statSync(current).isDirectory()
            || fs.readdirSync(current).length > 0
        ) {
            return;
        }
        removeContainedPath(targetRoot, current);
        current = path.dirname(current);
    }
}

/** Records which files existed before the install and backs up each changed file once. */
function createInstallBackups(
    options: Pick<CreateInstallFilesystemStageOptions, 'targetRoot' | 'backupRoot' | 'dryRun' | 'skipBackups'>,
    metrics: InstallStageMetrics
): Pick<InstallFilesystemStage, 'writeBackupManifest' | 'backupFile'> {
    const { targetRoot, backupRoot, dryRun, skipBackups } = options;
    const backedUpSet = new Set<string>();

    function copyToBackup(sourcePath: string, backupPath: string): void {
        applyMaterializationStage(createCopyFileStage(sourcePath, backupPath, targetRoot), { dryRun });
    }

    function writeBackupManifest(timestamp: string): void {
        const preExistingPaths = INSTALL_BACKUP_CANDIDATE_PATHS
            .filter((relativePath) => pathExists(path.join(targetRoot, relativePath)))
            .sort();
        if (skipBackups || dryRun || preExistingPaths.length === 0) {
            return;
        }
        const manifestPath = path.join(backupRoot, '_install-backup.manifest.json');
        withLifecycleRuntimeMutationGenerationForPath(
            manifestPath,
            'lifecycle-install-backup-manifest-write',
            () => {
                writeContainedFile(targetRoot, manifestPath, formatJson({
                    Version: 1,
                    CreatedAt: timestamp,
                    PreExistingFiles: preExistingPaths
                }));
            }
        );
    }

    function backupFile(destPath: string, relativePath: string): void {
        if (skipBackups || !pathExists(destPath)) return;
        const key = relativePath.toLowerCase().replace(/\\/g, '/');
        if (backedUpSet.has(key)) return;
        const backupPath = path.join(backupRoot, relativePath);
        if (dryRun) {
            copyToBackup(destPath, backupPath);
        } else {
            withLifecycleRuntimeMutationGenerationForPath(
                backupPath,
                'lifecycle-install-backup-file-write',
                () => copyToBackup(destPath, backupPath)
            );
        }
        metrics.backedUp++;
        backedUpSet.add(key);
    }

    return { writeBackupManifest, backupFile };
}

/** Returns the template text with the task-queue placeholders filled in, or null when it is missing or blank. */
function readTemplateContent(
    sourcePath: string,
    relativePath: string,
    placeholders: Pick<CreateInstallFilesystemStageOptions, 'deploymentDate' | 'canonicalEntryFile'>
): string | null {
    if (!pathExists(sourcePath)) return null;
    let content = readTextFile(sourcePath);
    if (!content || !content.trim()) return null;
    const normalizedRelativePath = relativePath.replace(/\\/g, '/');
    if (normalizedRelativePath === TASK_QUEUE_FILENAME) {
        content = content.replaceAll('{{DEPLOYMENT_DATE}}', placeholders.deploymentDate);
        content = content.replaceAll('{{CANONICAL_ENTRYPOINT}}', placeholders.canonicalEntryFile);
    }
    return content;
}

export function createInstallFilesystemStage(
    options: CreateInstallFilesystemStageOptions
): InstallFilesystemStage {
    const { targetRoot, dryRun, sharedCanonicalEntryFile = null } = options;
    const metrics: InstallStageMetrics = {
        deployed: 0,
        backedUp: 0,
        skippedExisting: 0,
        aligned: 0,
        forcedOverwrites: 0
    };
    const { writeBackupManifest, backupFile } = createInstallBackups(options, metrics);

    function writeTextFile(filePath: string, content: string): void {
        applyMaterializationStage(createWriteTextFileStage(filePath, content, targetRoot), { dryRun });
    }

    function syncManagedBlockOnDisk(
        destPath: string,
        relativePath: string,
        managedBlock: string
    ): boolean {
        if (!pathExists(destPath)) return false;
        const nextContent = applyManagedBlock(
            relativePath, readTextFile(destPath), managedBlock, relativePath === sharedCanonicalEntryFile
        );
        if (nextContent === null) return false;
        backupFile(destPath, relativePath);
        writeTextFile(destPath, nextContent);
        return true;
    }

    function syncTaskFileOnDisk(
        destPath: string,
        relativePath: string,
        templateContent: string
    ): boolean {
        if (!pathExists(destPath)) return false;
        const content = readTextFile(destPath);
        const nextContent = buildTaskContentWithExistingQueue(templateContent, content);
        if (!nextContent || nextContent === content) return false;
        backupFile(destPath, relativePath);
        writeTextFile(destPath, nextContent);
        return true;
    }

    function removeManagedBlockOrFileOnDisk(
        destPath: string,
        relativePath: string
    ): boolean {
        if (!pathExists(destPath) || !fs.statSync(destPath).isFile()) return false;
        const content = readTextFile(destPath);
        const nextContent = removeManagedContent(relativePath, content);
        if (nextContent === null) return false;
        backupFile(destPath, relativePath);
        if (!dryRun) {
            if (nextContent) {
                writeTextFile(
                    destPath,
                    `${nextContent}${content.includes('\r\n') ? '\r\n' : '\n'}`
                );
            } else {
                applyMaterializationStage(createRemoveFileStage(destPath, targetRoot), { dryRun });
                removeEmptyParentDirectories(targetRoot, path.dirname(destPath));
            }
        }
        return true;
    }

    function applyEntrypointManagedBlock(relativePath: string, managedBlock: string): void {
        const destPath = path.join(targetRoot, relativePath);
        if (!pathExists(destPath)) {
            if (!dryRun) {
                ensureContainedDirectory(targetRoot, path.dirname(destPath));
                writeTextFile(destPath, `${managedBlock}\r\n`);
            }
            metrics.deployed++;
            return;
        }
        if (syncManagedBlockOnDisk(destPath, relativePath, managedBlock)) {
            metrics.aligned++;
        }
    }

    return {
        metrics,
        writeBackupManifest,
        backupFile,
        syncManagedBlockOnDisk,
        syncTaskFileOnDisk,
        removeManagedBlockOrFileOnDisk,
        applyEntrypointManagedBlock,
        getTemplateContent: (sourcePath, relativePath) => readTemplateContent(sourcePath, relativePath, options),
        writeTextFile
    };
}
