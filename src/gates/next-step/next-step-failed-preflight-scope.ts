import * as path from 'node:path';
import { normalizePath, resolvePathInsideRepo } from '../shared/helpers';
import { getWorkflowConfigChangedFiles } from '../workflow-config/workflow-config-work-paths';
import type { TimelineEventEntry } from '../completion/completion-evidence';

export function normalizeEventPathList(value: unknown): string[] {
    return [...new Set((Array.isArray(value) ? value : [])
        .map((entry) => normalizePath(entry))
        .filter(Boolean))]
        .sort();
}

function readProtectedPreflightAuthorizedScope(
    event: TimelineEventEntry
): string[] {
    if (String(event.details?.preflight_failure_reason_code || '').trim() !== 'protected_scope_requires_orchestrator_work') {
        return [];
    }
    const authorizedFiles = normalizeEventPathList(event.details?.authorized_scope_changed_files);
    const protectedFiles = normalizeEventPathList(event.details?.changed_protected_files);
    if (
        authorizedFiles.length === 0
        || protectedFiles.length === 0
        || protectedFiles.some((entry) => !authorizedFiles.includes(entry))
    ) {
        return [];
    }
    return authorizedFiles;
}

function readLegacyProtectedPreflightAuthorizedScope(
    repoRoot: string,
    taskId: string,
    errorText: string
): string[] {
    const failureMarker = 'Preflight scope touches protected orchestrator control-plane files without task-mode --orchestrator-work:';
    const recoveryMarker = '. Restart task mode as orchestrator work before preflight classification. Suggested command:';
    const failureStart = errorText.indexOf(failureMarker);
    const recoveryStart = errorText.indexOf(recoveryMarker, failureStart + failureMarker.length);
    if (failureStart < 0 || recoveryStart < 0) {
        return [];
    }
    const protectedFiles = normalizeEventPathList(
        errorText
            .slice(failureStart + failureMarker.length, recoveryStart)
            .split(',')
    );
    const suggestedCommand = errorText.slice(recoveryStart + recoveryMarker.length).trim();
    const normalizedPlannedFiles = readCanonicalProtectedRestartCommandScope(
        repoRoot,
        taskId,
        suggestedCommand
    );
    return protectedFiles.length > 0
        && protectedFiles.every((entry) => normalizedPlannedFiles.includes(entry))
        ? normalizedPlannedFiles
        : [];
}

function readProtectedManifestDriftAuthorizedScope(
    repoRoot: string,
    taskId: string,
    errorText: string
): string[] {
    const failureMarker = 'Trusted protected control-plane manifest drift detected before preflight classification:';
    const recoveryMarker = '. Restart task mode with:';
    const failureStart = errorText.indexOf(failureMarker);
    const recoveryStart = errorText.indexOf(recoveryMarker, failureStart + failureMarker.length);
    if (failureStart < 0 || recoveryStart < 0) {
        return [];
    }
    const driftFiles = normalizeEventPathList(
        errorText
            .slice(failureStart + failureMarker.length, recoveryStart)
            .split(',')
    );
    if (driftFiles.length === 0) {
        return [];
    }
    return readCanonicalProtectedRestartCommandScope(
        repoRoot,
        taskId,
        errorText.slice(recoveryStart + recoveryMarker.length).trim()
    );
}

function readCanonicalProtectedRestartCommandScope(
    repoRoot: string,
    taskId: string,
    suggestedCommand: string
): string[] {
    if (
        !/^node (?:bin|garda-agent-orchestrator\/bin)\/garda\.js gate enter-task-mode\b/.test(normalizePath(suggestedCommand))
        || /[;&|`\r\n]/.test(suggestedCommand)
        || suggestedCommand.includes('$(')
        || !suggestedCommand.includes('--orchestrator-work')
    ) {
        return [];
    }
    const taskMatches = [...suggestedCommand.matchAll(/--task-id\s+"([^"\r\n]+)"/g)];
    if (taskMatches.length !== 1 || taskMatches[0][1] !== taskId) {
        return [];
    }
    const plannedFiles = [...suggestedCommand.matchAll(/--planned-changed-file\s+"([^"\r\n]+)"/g)]
        .map((match) => normalizePath(match[1]))
        .filter(Boolean);
    if (plannedFiles.length === 0 || new Set(plannedFiles).size !== plannedFiles.length) {
        return [];
    }
    for (const plannedFile of plannedFiles) {
        if (path.isAbsolute(plannedFile)) {
            return [];
        }
        try {
            const resolvedPath = resolvePathInsideRepo(plannedFile, repoRoot, {
                allowMissing: true,
                enforceInside: true
            });
            if (!resolvedPath || normalizePath(path.relative(repoRoot, resolvedPath)) !== plannedFile) {
                return [];
            }
        } catch {
            return [];
        }
    }
    const normalizedPlannedFiles = [...plannedFiles].sort();
    return normalizedPlannedFiles;
}

export function parseWorkflowConfigFilesFromError(errorText: string): string[] {
    const marker = '--workflow-config-work:';
    const start = errorText.indexOf(marker);
    if (start < 0) {
        return [];
    }
    const afterMarker = errorText.slice(start + marker.length);
    const end = afterMarker.indexOf('. Re-enter task mode');
    const listText = end >= 0 ? afterMarker.slice(0, end) : afterMarker;
    return getWorkflowConfigChangedFiles(listText
        .split(',')
        .map((entry) => normalizePath(entry))
        .filter(Boolean));
}

export function formatPathList(paths: string[]): string {
    if (paths.length === 0) {
        return '[none]';
    }
    const preview = paths.slice(0, 12).join(', ');
    return paths.length > 12
        ? `[${preview}, ... +${paths.length - 12} more]`
        : `[${preview}]`;
}

/**
 * The files the failed classification itself named as its scope: its typed event details, the restart command in an
 * older error text, or the restart command of a manifest drift refusal. Empty when none of them authenticates.
 */
export function readReportedAuthorizedScope(
    repoRoot: string,
    taskId: string,
    failure: TimelineEventEntry,
    errorText: string
): string[] {
    const structuredScope = readProtectedPreflightAuthorizedScope(failure);
    if (structuredScope.length > 0) {
        return structuredScope;
    }
    const legacyScope = readLegacyProtectedPreflightAuthorizedScope(repoRoot, taskId, errorText);
    return legacyScope.length > 0
        ? legacyScope
        : readProtectedManifestDriftAuthorizedScope(repoRoot, taskId, errorText);
}
