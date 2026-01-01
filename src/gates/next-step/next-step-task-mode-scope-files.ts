import * as fs from 'node:fs';
import * as path from 'node:path';

import { countNextStepWork } from '../../core/next-step-measurement';
import { isPathRealpathInsideRoot, normalizePath } from '../shared/helpers';
import {
    normalizeDirtyWorkspaceBaseline,
    normalizeWorkspaceRelativePath,
    normalizeWorkspaceRelativePaths,
    type DirtyWorkspaceBaseline
} from '../workspace/dirty-worktree-protection';

export function getTaskModePlannedChangedFiles(taskMode: Record<string, unknown> | null): string[] {
    return Array.isArray(taskMode?.planned_changed_files)
        ? taskMode.planned_changed_files.map((entry) => normalizePath(entry)).filter(Boolean)
        : [];
}

/** What was already changed when a task entered that named none of its files; null when another scope decides. */
export function readOwnScopeBaseline(repoRoot: string, taskMode: Record<string, unknown> | null): DirtyWorkspaceBaseline | null {
    return !taskMode || taskMode.orchestrator_work === true || taskMode.workflow_config_work === true
        || getTaskModePlannedChangedFiles(taskMode).length > 0
        ? null
        : normalizeDirtyWorkspaceBaseline(taskMode.dirty_workspace_baseline, repoRoot);
}

/** Files that were already changed at entry and that the task did not plan. Protected work names its files by other rules. */
export function readForeignEntryFiles(repoRoot: string, taskMode: Record<string, unknown> | null): string[] {
    if (!taskMode || taskMode.orchestrator_work === true || taskMode.workflow_config_work === true) return [];
    const planned = new Set(getTaskModePlannedChangedFiles(taskMode));
    return (normalizeDirtyWorkspaceBaseline(taskMode.dirty_workspace_baseline, repoRoot)?.changed_files ?? [])
        .filter(file => !planned.has(file));
}

export function getTaskModeDirtyWorkspaceBaselineChangedFiles(
    repoRoot: string,
    taskMode: Record<string, unknown> | null
): string[] {
    if (taskMode?.orchestrator_work !== true) {
        return [];
    }
    const dirtyWorkspaceBaseline = taskMode.dirty_workspace_baseline;
    if (!dirtyWorkspaceBaseline || typeof dirtyWorkspaceBaseline !== 'object' || Array.isArray(dirtyWorkspaceBaseline)) {
        return [];
    }
    const changedFiles = (dirtyWorkspaceBaseline as Record<string, unknown>).changed_files;
    return normalizeWorkspaceRelativePaths(repoRoot, changedFiles);
}

export function getTaskModeDirtyWorkspaceBaselineCommandChangedFiles(
    repoRoot: string,
    taskMode: Record<string, unknown> | null
): string[] {
    if (taskMode?.orchestrator_work !== true) {
        return [];
    }
    const dirtyWorkspaceBaseline = taskMode.dirty_workspace_baseline;
    if (!dirtyWorkspaceBaseline || typeof dirtyWorkspaceBaseline !== 'object' || Array.isArray(dirtyWorkspaceBaseline)) {
        return [];
    }
    const changedFiles = (dirtyWorkspaceBaseline as Record<string, unknown>).changed_files;
    return Array.isArray(changedFiles)
        ? [...new Set(changedFiles
            .map((entry) => normalizeDirtyBaselineCommandPath(repoRoot, entry))
            .filter((entry): entry is string => !!entry))]
            .sort()
        : [];
}

function normalizeDirtyBaselineCommandPath(repoRoot: string, value: unknown): string | null {
    const rawPath = String(value || '').trim();
    const normalizedRawPath = normalizePath(rawPath);
    if (!normalizedRawPath) {
        return null;
    }
    const resolvedRoot = path.resolve(repoRoot);
    const resolvedPath = path.resolve(resolvedRoot, rawPath);
    const relativeFromRoot = path.relative(resolvedRoot, resolvedPath);
    if (!relativeFromRoot || relativeFromRoot.startsWith('..') || path.isAbsolute(relativeFromRoot)) {
        return null;
    }
    const normalizedRelativePath = normalizePath(relativeFromRoot);
    if (!normalizedRelativePath) {
        return null;
    }
    try {
        if (
            fs.existsSync(resolvedPath)
            && !isPathRealpathInsideRoot(resolvedPath, repoRoot, { allowMissing: false })
        ) {
            return null;
        }
        return normalizedRelativePath;
    } catch {
        return null;
    }
}

export function getTaskModeDirtyWorkspaceBaselineFileHashes(
    repoRoot: string,
    taskMode: Record<string, unknown> | null
): Record<string, string> {
    if (taskMode?.orchestrator_work !== true) {
        return {};
    }
    const dirtyWorkspaceBaseline = taskMode.dirty_workspace_baseline;
    if (!dirtyWorkspaceBaseline || typeof dirtyWorkspaceBaseline !== 'object' || Array.isArray(dirtyWorkspaceBaseline)) {
        return {};
    }
    const fileHashes = (dirtyWorkspaceBaseline as Record<string, unknown>).file_hashes;
    if (!fileHashes || typeof fileHashes !== 'object' || Array.isArray(fileHashes)) {
        return {};
    }
    const normalized: Record<string, string> = {};
    for (const [filePath, hash] of Object.entries(fileHashes as Record<string, unknown>)) {
        countNextStepWork('visit:next-step-lifecycle-command-builders:event:493');
        const normalizedPath = normalizeWorkspaceRelativePath(repoRoot, filePath);
        const normalizedHash = typeof hash === 'string' ? hash.trim().toLowerCase() : '';
        if (normalizedPath && normalizedHash) {
            normalized[normalizedPath] = normalizedHash;
        }
    }
    return normalized;
}

export function getTaskModeClassifyChangedFiles(repoRoot: string, taskMode: Record<string, unknown> | null): string[] {
    const plannedChangedFiles = getTaskModePlannedChangedFiles(taskMode);
    const dirtyBaselineCommandFiles = getTaskModeDirtyWorkspaceBaselineCommandChangedFiles(repoRoot, taskMode);
    if (taskMode?.workflow_config_work === true) {
        return [...new Set([
            ...plannedChangedFiles,
            ...dirtyBaselineCommandFiles
        ])].sort();
    }
    if (plannedChangedFiles.length > 0) {
        return [...new Set(plannedChangedFiles)].sort();
    }
    return [...new Set(dirtyBaselineCommandFiles)].sort();
}
