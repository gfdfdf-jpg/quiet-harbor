import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBundleName } from '../../core/constants';
import { pathExists, readTextFile } from '../../core/filesystem';
import { readJsonFile } from '../../core/json';
import { MANAGED_END, MANAGED_START } from '../../materialization/content-builders';
import { copyPathRecursive, ensureRelativeSafe, ensureWithinRoot, removePathRecursive } from '../common';
import {
    addUninstallBackupGitignoreEntry,
    removeManagedFileContent,
    removeManagedSettingsEntries,
    type ManagedContentRemoval
} from './uninstall-content-cleanup';
import {
    getInitializationBackupManifest,
    removeEmptyDirectoriesUpwards,
    shouldRestoreItemFromInitializationBackup
} from './uninstall-helpers';

/** What one uninstall changed, or would change in a dry run. */
export interface UninstallChanges {
    readonly targetRoot: string;
    /** Created with the first backed up item. */
    readonly backupRoot: string;
    readonly dryRun: boolean;
    readonly skipBackups: boolean;
    readonly backedUp: Set<string>;
    readonly warnings: string[];
    readonly previewAffectedFiles: string[];
    filesUpdated: number;
    filesDeleted: number;
    filesRestored: number;
    directoriesDeleted: number;
}

export interface InitializationBackup {
    root: string | null;
    manifest: ReturnType<typeof getInitializationBackupManifest>;
}

interface PreservedBundleData {
    runtimePath: string | null;
    projectMemoryPath: string | null;
}

export function createUninstallChanges(
    scope: Pick<UninstallChanges, 'targetRoot' | 'backupRoot' | 'dryRun' | 'skipBackups'>
): UninstallChanges {
    return {
        ...scope,
        backedUp: new Set(),
        warnings: [],
        previewAffectedFiles: [],
        filesUpdated: 0,
        filesDeleted: 0,
        filesRestored: 0,
        directoriesDeleted: 0
    };
}

function getBackupKey(relativePath: string): string {
    return relativePath.replace(/\//g, path.sep).toLowerCase();
}

export function isBackedUp(changes: UninstallChanges, relativePath: string): boolean {
    return changes.backedUp.has(getBackupKey(relativePath));
}

function backupItem(changes: UninstallChanges, itemPath: string, relativePath: string, forcePreserve = false): void {
    if (!fs.existsSync(itemPath)) return;
    if (changes.skipBackups && !forcePreserve) return;
    if (isBackedUp(changes, relativePath)) return;

    if (!changes.dryRun) {
        const backupPath = path.join(changes.backupRoot, relativePath.replace(/\//g, path.sep));
        fs.mkdirSync(path.dirname(backupPath), { recursive: true });
        copyPathRecursive(itemPath, backupPath);
    }

    changes.backedUp.add(getBackupKey(relativePath));
}

function updateOrRemoveFile(changes: UninstallChanges, filePath: string, relativePath: string, content: string): void {
    backupItem(changes, filePath, relativePath);
    changes.previewAffectedFiles.push(relativePath);

    if (!content || !content.trim()) {
        if (!changes.dryRun) {
            fs.rmSync(filePath, { force: true });
        }
        changes.filesDeleted++;
        changes.directoriesDeleted += removeEmptyDirectoriesUpwards(
            path.dirname(filePath), changes.targetRoot, changes.dryRun
        );
        return;
    }

    if (!changes.dryRun) {
        fs.writeFileSync(filePath, content, 'utf8');
    }
    changes.filesUpdated++;
}

function applyRemoval(
    changes: UninstallChanges, filePath: string, relativePath: string, removal: ManagedContentRemoval
): void {
    if (!removal) return;
    if ('warning' in removal) {
        changes.warnings.push(removal.warning);
        return;
    }
    updateOrRemoveFile(changes, filePath, relativePath, removal.content);
}

export function removeManagedFile(changes: UninstallChanges, relativePath: string): void {
    ensureRelativeSafe(relativePath, 'Uninstall managed file path');
    ensureWithinRoot(changes.targetRoot, path.join(changes.targetRoot, relativePath), 'Uninstall managed file');
    cleanUpTextFile(changes, relativePath, (content) => removeManagedFileContent(relativePath, content));
}

export function cleanUpTextFile(
    changes: UninstallChanges,
    relativePath: string,
    removeManagedContent: (content: string) => ManagedContentRemoval
): void {
    const filePath = path.join(changes.targetRoot, relativePath);
    if (!pathExists(filePath)) return;
    applyRemoval(changes, filePath, relativePath, removeManagedContent(readTextFile(filePath)));
}

export function cleanUpSettingsFile(
    changes: UninstallChanges,
    relativePath: string,
    section: string,
    list: string,
    managedEntries: readonly string[]
): void {
    const filePath = path.join(changes.targetRoot, relativePath);
    if (!pathExists(filePath)) return;

    let settings: unknown;
    try {
        settings = readJsonFile(filePath);
    } catch {
        changes.warnings.push(`Skipping '${relativePath}' because it is no longer valid JSON.`);
        return;
    }
    applyRemoval(changes, filePath, relativePath,
        removeManagedSettingsEntries(relativePath, settings, section, list, managedEntries));
}

export function ignoreUninstallBackups(changes: UninstallChanges): void {
    const filePath = path.join(changes.targetRoot, '.gitignore');
    const existingContent = pathExists(filePath) ? readTextFile(filePath) : '';
    const content = addUninstallBackupGitignoreEntry(existingContent);
    if (content === null) return;

    if (!changes.dryRun) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content, 'utf8');
    }
    if (existingContent) changes.filesUpdated++;
}

export function restoreItemFromInitializationBackup(
    changes: UninstallChanges, backup: InitializationBackup, relativePath: string
): boolean {
    ensureRelativeSafe(relativePath, 'Uninstall restore path');
    if (!backup.root) return false;
    const backupPath = path.join(backup.root, relativePath);
    if (!fs.existsSync(backupPath)) return false;

    if (!shouldRestoreItemFromInitializationBackup(relativePath, backupPath, backup.manifest, MANAGED_START, MANAGED_END)) {
        return false;
    }

    const destinationPath = path.join(changes.targetRoot, relativePath);
    ensureWithinRoot(changes.targetRoot, destinationPath, 'Uninstall restore destination');
    backupItem(changes, destinationPath, relativePath);

    if (!changes.dryRun) {
        fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
        const backupItemStats = fs.lstatSync(backupPath);
        if (fs.existsSync(destinationPath)) {
            const destinationItem = fs.lstatSync(destinationPath);
            if (destinationItem.isDirectory() !== backupItemStats.isDirectory()) {
                removePathRecursive(destinationPath);
            }
        }
        if (backupItemStats.isDirectory()) {
            removePathRecursive(destinationPath);
            copyPathRecursive(backupPath, destinationPath);
        } else {
            fs.copyFileSync(backupPath, destinationPath);
        }
    }

    changes.filesRestored++;
    changes.previewAffectedFiles.push(relativePath);
    return true;
}

/** Removes the bundle and returns where its runtime and project memory were kept. */
export function removeBundleDirectory(
    changes: UninstallChanges, orchestratorRoot: string, keepRuntime: boolean
): PreservedBundleData {
    const preserved: PreservedBundleData = { runtimePath: null, projectMemoryPath: null };
    if (!fs.existsSync(orchestratorRoot) || !fs.lstatSync(orchestratorRoot).isDirectory()) return preserved;

    changes.previewAffectedFiles.push(resolveBundleName() + '/');
    const runtimePath = path.join(orchestratorRoot, 'runtime');

    if (keepRuntime && fs.existsSync(runtimePath) && fs.lstatSync(runtimePath).isDirectory()) {
        const relativePath = path.join(resolveBundleName(), 'runtime');
        backupItem(changes, runtimePath, relativePath, true);
        preserved.runtimePath = path.join(changes.backupRoot, relativePath);
    }

    const projectMemoryPath = path.join(orchestratorRoot, 'live', 'docs', 'project-memory');
    const shouldBackupProjectMemory = fs.existsSync(projectMemoryPath)
        && fs.lstatSync(projectMemoryPath).isDirectory()
        && (keepRuntime || !changes.skipBackups);
    if (shouldBackupProjectMemory) {
        const relativePath = path.join(resolveBundleName(), 'live', 'docs', 'project-memory');
        backupItem(changes, projectMemoryPath, relativePath, keepRuntime);
        preserved.projectMemoryPath = path.join(changes.backupRoot, relativePath);
    }

    if (!changes.dryRun) {
        removePathRecursive(orchestratorRoot);
    }
    changes.directoriesDeleted++;
    return preserved;
}
