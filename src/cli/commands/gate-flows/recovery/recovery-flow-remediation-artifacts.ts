import * as path from 'node:path';

import { writeReviewArtifactJson } from '../../../../gate-runtime/review-artifacts';
import { createGitPathSelector, GIT_PATH_LISTING_MAX_BUFFER_BYTES, runGit } from '../../../../core/git-helpers';
import { splitNulRecords } from '../../../../core/git-path-output';
import { DEFAULT_GIT_TIMEOUT_MS } from '../../../../core/subprocess';
import { filterMaterializedPlannedFiles } from '../../../../core/workspace-planned-files';
import { getWorkspaceSnapshot } from '../../../../gates/compile/compile-gate';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { findFilesOfOtherTasks } from '../../../../gates/workspace/active-implementation-ownership';
import { selectForeignBaselineFiles } from '../../../../gates/workspace/task-baseline-drift';
import { excludeUnchangedDirtyWorkspaceBaselineFiles, normalizeChangedFiles } from './recovery-flow-shared';
import type {
    ResolvedReplayScope,
    ReviewRemediationScopeBoundary
} from './recovery-flow-types';

/**
 * A named file that Git tracks and that is identical to HEAD in the index and the worktree was not changed.
 * classify-change drops such files from an explicit list; the remediation scope does the same, so planned but
 * unmodified files never count as added remediation paths. Untracked, ignored and deleted paths are kept.
 */
function omitUnchangedTrackedFiles(
    repoRoot: string,
    namedFiles: readonly string[],
    workspaceChangedFiles: readonly string[]
): string[] {
    const changedSet = new Set(normalizeChangedFiles(workspaceChangedFiles));
    const candidates = normalizeChangedFiles(namedFiles).filter((file) => !changedSet.has(file));
    if (candidates.length === 0) {
        return normalizeChangedFiles(namedFiles);
    }
    // The whole index listing is filtered here, so a long named list never reaches the command line.
    const tracked = new Set(normalizeChangedFiles(splitNulRecords(runGit(
        repoRoot,
        ['ls-files', '-z', '--cached'],
        { timeoutMs: DEFAULT_GIT_TIMEOUT_MS, maxBuffer: GIT_PATH_LISTING_MAX_BUFFER_BYTES }
    )).filter(createGitPathSelector(candidates))));
    return normalizeChangedFiles(namedFiles).filter((file) => changedSet.has(file) || !tracked.has(file));
}

export function resolveCurrentRemediationChangedFiles(
    repoRoot: string,
    replayScope: ResolvedReplayScope,
    dirtyWorkspaceBaseline?: unknown,
    taskId = ''
): string[] {
    const detectionSource = replayScope.useStaged
        ? (replayScope.includeUntracked ? 'git_staged_plus_untracked' : 'git_staged_only')
        : 'git_auto';
    const includeUntracked = replayScope.includeUntracked ?? !replayScope.useStaged;
    const snapshot = getWorkspaceSnapshot(repoRoot, detectionSource, includeUntracked, []);
    const workspaceChangedFiles = snapshot.changed_files as string[];
    const changesSinceEntry = excludeUnchangedDirtyWorkspaceBaselineFiles(
        repoRoot,
        workspaceChangedFiles,
        dirtyWorkspaceBaseline
    );
    const foreignFiles = new Set([
        ...findFilesOfOtherTasks(repoRoot, taskId, changesSinceEntry),
        ...selectForeignBaselineFiles(repoRoot, dirtyWorkspaceBaseline, changesSinceEntry,
            [...replayScope.plannedChangedFiles, ...(replayScope.changedFiles ?? [])])
    ]);
    const currentTaskChanges = changesSinceEntry.filter(file => !foreignFiles.has(file));
    if (replayScope.useStaged || replayScope.explicitStagedReplay) {
        const extra = currentTaskChanges.filter(file => !replayScope.plannedChangedFiles.includes(file));
        if (extra.length) throw new Error('Review restart found staged or untracked files outside the task scope: ' + extra.join(', '));
    }
    // A named file that exists nowhere (a planned file never created) has nothing to review; once written, it is a
    // workspace change like any other.
    return normalizeChangedFiles([
        ...filterMaterializedPlannedFiles(repoRoot,
            omitUnchangedTrackedFiles(repoRoot, replayScope.changedFiles ?? [], workspaceChangedFiles), workspaceChangedFiles),
        ...currentTaskChanges
    ]);
}

export function writeReviewRemediationCycleArtifact(
    repoRoot: string,
    taskId: string,
    artifact: Record<string, unknown>
): string {
    const artifactPath = gateHelpers.joinOrchestratorPath(
        repoRoot,
        path.join('runtime', 'reviews', `${taskId}-review-remediation-cycle.json`)
    );
    writeReviewArtifactJson(artifactPath, artifact);
    return artifactPath;
}

export function resolveReviewRemediationClassifyChangedFiles(
    replayScope: ResolvedReplayScope,
    scopeBoundary: ReviewRemediationScopeBoundary,
    extraChangedFiles: readonly string[] = []
): string[] | undefined {
    const normalizedExtraChangedFiles = normalizeChangedFiles(extraChangedFiles);
    if (replayScope.changedFiles === undefined && normalizedExtraChangedFiles.length === 0) {
        return undefined;
    }
    // Drop previous files that are no longer changed; current files on the dirty baseline or allowed boundary
    // stay outside the task scope unless the previous preflight or the replay list already owned them.
    const previousChangedFiles = new Set(scopeBoundary.previousChangedFiles);
    return normalizeChangedFiles([
        ...scopeBoundary.currentChangedFiles.filter((file) => previousChangedFiles.has(file)),
        ...(replayScope.changedFiles ?? []),
        ...scopeBoundary.expandedNonTestFiles,
        ...scopeBoundary.allowedTestOnlyExpansionFiles,
        ...scopeBoundary.allowedDocumentExpansionFiles ?? [],
        ...normalizedExtraChangedFiles
    ]);
}
