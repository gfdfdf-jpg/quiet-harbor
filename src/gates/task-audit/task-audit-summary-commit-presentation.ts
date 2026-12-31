import { normalizeGitChangeClassificationEvidence } from '../../core/git-change-classification';
import { resolveLocalCommitAvailability } from '../../core/auth/local-commit-availability';
import { countNextStepWork } from '../../core/next-step-measurement';
import { getNodeCliCommandForTarget } from '../../materialization/command-constants';
import { toPosix } from '../shared/helpers';
import { getTaskOwnedPreflightScopeFromPreflight } from '../workspace/dirty-worktree-protection';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import type { TaskQueueMetadata } from './task-audit-summary-collectors';
import { buildCommitCommandSuggestion, buildCommitStagingCommand } from './task-audit-summary-commit-suggestion';
import { ignoredTaskCommitWarning, isLocalControlPlaneCommitPath, resolveCommittableChangedFiles } from './task-audit-summary-drift';

export const NO_COMMIT_REQUIRED_MESSAGE = 'No commit required: no committable changes are present.';
export const NO_COMMIT_CONFIRMATION_MESSAGE = 'No commit confirmation required.';

export interface CommitPresentation {
    commitCommandTemplate: string;
    commitCommandSuggestion: string;
    commitQuestionText: string;
    commitStagingCommand: string | null;
    localCommitEnabled: boolean;
}

function filterCommitCandidatesToTaskOwnedPreflightScope(
    repoRoot: string,
    preflight: Record<string, unknown> | null,
    candidateFiles: readonly string[]
): string[] {
    if (!preflight) {
        return [...candidateFiles];
    }
    const taskScope = getTaskOwnedPreflightScopeFromPreflight(repoRoot, preflight);
    if (
        taskScope.task_owned_files.length === 0
        && taskScope.excluded_untouched_baseline_files.length === 0
    ) {
        return [...candidateFiles];
    }
    const taskScopeSet = new Set(taskScope.changed_files);
    return candidateFiles.filter((changedFile) => (countNextStepWork('visit:task-audit-summary:240'), taskScopeSet.has(toPosix(changedFile))));
}

export function buildCommitPresentation(options: {
    repoRoot: string;
    taskId: string;
    taskMetadata: TaskQueueMetadata | null;
    preflight: Record<string, unknown> | null;
    preflightChangedFiles: readonly string[];
    changedFiles: readonly string[];
    commitGuardEnabled: boolean;
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
}): CommitPresentation {
    const { repoRoot, preflight, changedFiles } = options;
    const localCommitEnabled = resolveLocalCommitAvailability(repoRoot).enabled;
    const committableChangedFiles = resolveCommittableChangedFiles(repoRoot, options.workspaceSnapshotRequest);
    const warning = committableChangedFiles && ignoredTaskCommitWarning(
        repoRoot, preflight, new Set(options.preflightChangedFiles), committableChangedFiles);
    if (warning) return { commitCommandTemplate: warning, commitCommandSuggestion: warning,
        commitQuestionText: '', commitStagingCommand: warning, localCommitEnabled };
    const rawCommitCandidateChangedFiles = committableChangedFiles == null
        ? changedFiles.filter((changedFile) => (countNextStepWork('visit:task-audit-summary:864'), !isLocalControlPlaneCommitPath(changedFile)))
        : committableChangedFiles;
    const commitCandidateChangedFiles = filterCommitCandidatesToTaskOwnedPreflightScope(
        repoRoot,
        // Include only the docs accepted by the audit, with the same dirty-baseline exclusions.
        preflight && { ...preflight, changed_files: changedFiles },
        rawCommitCandidateChangedFiles
    );
    const commitRequired = commitCandidateChangedFiles.length > 0;
    const commitCommand = buildCommitCommandSuggestion(
        commitRequired
            ? commitCandidateChangedFiles
            : filterCommitCandidatesToTaskOwnedPreflightScope(repoRoot, preflight, changedFiles),
        options.taskMetadata,
        options.commitGuardEnabled,
        { taskId: options.taskId, requireOperatorConfirmation: !localCommitEnabled },
        `${getNodeCliCommandForTarget(repoRoot)} gate`
    );
    // Never re-stage tracked files in a staged task: they may have later worktree edits.
    const stagedScope = ['git_staged_only', 'git_staged_plus_untracked'].includes(String(preflight?.detection_source || ''));
    const untracked = stagedScope && commitRequired && committableChangedFiles
        ? normalizeGitChangeClassificationEvidence(options.workspaceSnapshotRequest.read('git_auto', true, []).git_change_classification)?.untracked_files
        : undefined;
    const acceptedChangedFiles = new Set(changedFiles.map((changedFile) => toPosix(changedFile)));
    return {
        commitCommandTemplate: commitRequired ? commitCommand.template : 'No commit command required.',
        commitCommandSuggestion: commitRequired ? commitCommand.suggestion : NO_COMMIT_REQUIRED_MESSAGE,
        commitQuestionText: commitRequired
            ? localCommitEnabled ? '' : 'Do you want me to commit now? (yes/no)'
            : NO_COMMIT_CONFIRMATION_MESSAGE,
        commitStagingCommand: commitRequired
            ? buildCommitStagingCommand(commitCandidateChangedFiles.filter((changedFile) => (
                (!stagedScope || untracked?.includes(toPosix(changedFile)))
            && acceptedChangedFiles.has(toPosix(changedFile)) && !isLocalControlPlaneCommitPath(changedFile))))
            : null,
        localCommitEnabled
    };
}
