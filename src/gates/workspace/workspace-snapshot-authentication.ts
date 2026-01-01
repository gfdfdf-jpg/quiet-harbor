import type { getWorkspaceSnapshot } from '../compile/compile-gate';
import { normalizeGitChangeClassificationEvidence } from '../../core/git-change-classification';
import { stringSha256, normalizePath } from '../shared/helpers';
import { pathListSha256 } from '../shared/canonical-path-list';
import {
    normalizeExplicitChangedFiles,
    normalizeExplicitRequestFiles,
    type WorkspaceSnapshotCacheParams
} from './workspace-snapshot-params';

export type WorkspaceSnapshot = ReturnType<typeof getWorkspaceSnapshot>;

function normalizeIgnoredGeneratedRuntimeFiles(filePaths: string[]): string[] {
    return [...new Set(
        (filePaths || [])
            .map((filePath) => normalizePath(filePath))
            .filter(Boolean)
    )].sort();
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function authenticatePathBindings(snapshot: WorkspaceSnapshot): { changedFiles: string[]; authorizedFiles: string[] } {
    const changedFiles = normalizeExplicitChangedFiles(snapshot.changed_files);
    const authorizedFiles = normalizeExplicitChangedFiles(snapshot.authorized_files);
    const ignoredGeneratedRuntimeFiles = normalizeIgnoredGeneratedRuntimeFiles(
        snapshot.ignored_generated_runtime_files
    );
    if (
        !sameStringList(changedFiles, snapshot.changed_files)
        || snapshot.changed_files_count !== changedFiles.length
        || snapshot.changed_files_sha256 !== pathListSha256(changedFiles)
    ) {
        throw new Error('Workspace snapshot authentication failed: changed-file binding is inconsistent.');
    }
    if (
        !sameStringList(authorizedFiles, snapshot.authorized_files)
        || snapshot.authorized_files_count !== authorizedFiles.length
        || snapshot.authorized_files_sha256 !== pathListSha256(authorizedFiles)
    ) {
        throw new Error('Workspace snapshot authentication failed: authorized-file binding is inconsistent.');
    }
    if (
        !sameStringList(ignoredGeneratedRuntimeFiles, snapshot.ignored_generated_runtime_files)
        || snapshot.ignored_generated_runtime_files_count !== ignoredGeneratedRuntimeFiles.length
    ) {
        throw new Error('Workspace snapshot authentication failed: ignored generated-file binding is inconsistent.');
    }
    const ignoredBuildOutputFiles = normalizeExplicitChangedFiles(snapshot.ignored_build_output_files);
    if (!sameStringList(ignoredBuildOutputFiles, snapshot.ignored_build_output_files)
        || snapshot.ignored_build_output_files_count !== ignoredBuildOutputFiles.length
        || ignoredBuildOutputFiles.some(file => authorizedFiles.includes(file) || ignoredGeneratedRuntimeFiles.includes(file))) {
        throw new Error('Workspace snapshot authentication failed: ignored build-output binding is inconsistent.');
    }
    const normalizedClassification = normalizeGitChangeClassificationEvidence(snapshot.git_change_classification);
    if (
        snapshot.git_change_classification != null
        && (
            !normalizedClassification
            || !sameStringList(normalizedClassification.effective_changed_files, changedFiles)
        )
    ) {
        throw new Error('Workspace snapshot authentication failed: canonical Git classification is inconsistent.');
    }
    return { changedFiles, authorizedFiles };
}

function authenticateLineStats(snapshot: WorkspaceSnapshot, changedFiles: string[]): void {
    const changedFileStats = snapshot.changed_file_stats;
    if (!changedFileStats || typeof changedFileStats !== 'object' || Array.isArray(changedFileStats)) {
        throw new Error('Workspace snapshot authentication failed: changed-file stats are missing.');
    }
    const statPaths = Object.keys(changedFileStats).sort();
    if (!sameStringList(statPaths, changedFiles)) {
        throw new Error('Workspace snapshot authentication failed: changed-file stats scope is inconsistent.');
    }
    let additionsTotal = 0;
    let deletionsTotal = 0;
    for (const relativePath of statPaths) {
        const stats = changedFileStats[relativePath];
        if (
            !stats
            || !Number.isSafeInteger(stats.additions)
            || stats.additions < 0
            || !Number.isSafeInteger(stats.deletions)
            || stats.deletions < 0
            || !Number.isSafeInteger(stats.changed_lines)
            || stats.changed_lines !== stats.additions + stats.deletions
        ) {
            throw new Error('Workspace snapshot authentication failed: changed-file stats are inconsistent.');
        }
        additionsTotal += stats.additions;
        deletionsTotal += stats.deletions;
    }
    if (
        snapshot.additions_total !== additionsTotal
        || snapshot.deletions_total !== deletionsTotal
        || snapshot.changed_lines_total !== additionsTotal + deletionsTotal
    ) {
        throw new Error('Workspace snapshot authentication failed: aggregate line totals are inconsistent.');
    }
}

function authenticateScopeBinding(snapshot: WorkspaceSnapshot, changedFiles: string[], authorizedFiles: string[]): void {
    const normalizedSource = String(snapshot.detection_source || '').trim().toLowerCase();
    const expectedUseStaged = ['git_staged_only', 'git_staged_plus_untracked'].includes(normalizedSource);
    const expectedScopeSha256 = normalizedSource === 'explicit_changed_files'
        ? stringSha256(
            `${normalizedSource}|false|${snapshot.include_untracked}|${authorizedFiles.length}|${snapshot.authorized_files_sha256}|`
            + `${changedFiles.length}|${snapshot.changed_lines_total}|${snapshot.changed_files_sha256}|${snapshot.scope_content_sha256}`
        )
        : stringSha256(
            `${normalizedSource}|${expectedUseStaged}|${snapshot.include_untracked}|${changedFiles.length}|`
            + `${snapshot.changed_lines_total}|${snapshot.changed_files_sha256}|${snapshot.scope_content_sha256}`
        );
    if (snapshot.use_staged !== expectedUseStaged || snapshot.scope_sha256 !== expectedScopeSha256) {
        throw new Error('Workspace snapshot authentication failed: scope binding is inconsistent.');
    }
}

function authenticateRequestBinding(snapshot: WorkspaceSnapshot, params: WorkspaceSnapshotCacheParams): void {
    const requestParameterBindingMatches = params.detection_source === 'explicit_changed_files'
        ? params.explicit_changed_files_hash === stringSha256(normalizeExplicitRequestFiles(params.repo_root, [
            ...snapshot.authorized_files,
            ...snapshot.ignored_generated_runtime_files,
            ...snapshot.ignored_build_output_files
        ]).join('\n'))
        : snapshot.authorized_files_sha256 === snapshot.changed_files_sha256;
    if (
        String(snapshot.detection_source || '').trim().toLowerCase() !== params.detection_source
        || snapshot.include_untracked !== params.include_untracked
        || !requestParameterBindingMatches
    ) {
        throw new Error('Workspace snapshot authentication failed: request parameter binding is inconsistent.');
    }
}

export function authenticateWorkspaceSnapshot(snapshot: WorkspaceSnapshot, params?: WorkspaceSnapshotCacheParams): void {
    const { changedFiles, authorizedFiles } = authenticatePathBindings(snapshot);
    for (const hash of [snapshot.changed_files_sha256, snapshot.scope_content_sha256, snapshot.scope_sha256]) {
        if (!/^[0-9a-f]{64}$/u.test(String(hash || '').trim().toLowerCase())) {
            throw new Error('Workspace snapshot authentication failed: scope hash is invalid.');
        }
    }
    authenticateLineStats(snapshot, changedFiles);
    authenticateScopeBinding(snapshot, changedFiles, authorizedFiles);
    if (params) authenticateRequestBinding(snapshot, params);
}
