import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { filterMaterializedPlannedFiles } from '../../core/workspace-planned-files';
import { isSafeOrdinaryDocumentationPath } from '../preflight/classify-change-doc-safety';
import {
    assessReviewRemediationScopeBoundary,
    getTaskManualValidationBoundaryFiles
} from '../review-remediation/review-remediation-scope-boundary';
import { resolveReviewReuseClassificationConfig } from '../review-reuse/review-reuse';
import { readCurrentGitWorkspaceSnapshot } from '../scope/docs-only-delta-readiness';
import { normalizePath } from '../shared/helpers';
import { selectProtectedControlPlaneScope } from '../task-mode/task-mode-plan-protection';
import {
    normalizeWorkspaceRelativePath,
    normalizeWorkspaceRelativePaths
} from '../workspace/dirty-worktree-protection';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { findFilesOfOtherTasks } from '../workspace/active-implementation-ownership';
import { selectForeignBaselineFiles } from '../workspace/task-baseline-drift';
import {
    buildClassifyChangeInvocation,
    getPreflightRefreshChangedFiles,
    getTaskModeDirtyWorkspaceBaselineChangedFiles,
    getTaskModeDirtyWorkspaceBaselineCommandChangedFiles,
    getTaskModeDirtyWorkspaceBaselineFileHashes,
    getStringField,
    getTaskModePlannedChangedFiles,
    resolveAuthenticatedSplitCheckpointCommandScope
} from './next-step-lifecycle-command-builders';
import {
    dirtyBaselineFileMatchesCurrent,
    filterSourceCheckoutGeneratedRuntimeArtifacts
} from './next-step-preflight-workspace-readiness';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { isTaskOwnedMetadataRefreshFile, mergeTaskOwnedMetadataRefreshFiles } from './next-step-task-owned-metadata';

export type CurrentGitWorkspaceSnapshot = NonNullable<ReturnType<typeof readCurrentGitWorkspaceSnapshot>>;

interface AuthenticatedScopeClassifyChangeParams {
    repoRoot: string;
    cliPrefix: string;
    taskId: string;
    taskMode: Record<string, unknown> | null;
    taskModePath: string | null;
    preflightCommandPath: string;
    rulePackCommandPath: string | null;
    includePlannedScope: boolean;
    changedFiles?: string[];
    agentNamesFiles?: boolean;
    taskIntent?: string | null;
    taskQueueEntries: ReadonlyMap<string, TaskQueueEntry>;
}

interface PreflightRefreshScopeParams {
    repoRoot: string;
    taskMode: Record<string, unknown> | null;
    preflight: Record<string, unknown> | null;
    fallbackChangedFiles: string[] | undefined;
    selectedRepairPaths?: string[];
    includeFullFailedReviewRemediationScope?: boolean;
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest;
}

interface DirtyBaselineScope {
    files: ReadonlySet<string>;
    /** Baseline files whose current content still matches the recorded hash. */
    unchangedFiles: ReadonlySet<string>;
}

/** Explicit files for a first classification; undefined keeps the ordinary planned-scope command. */
export function getFilteredNoPreflightClassifyChangedFiles(
    repoRoot: string,
    taskMode: Record<string, unknown> | null,
    workspaceSnapshot: CurrentGitWorkspaceSnapshot | null
): string[] | undefined {
    if (!workspaceSnapshot) {
        return undefined;
    }
    const rawChangedFiles = normalizeChangedFileSet(workspaceSnapshot.changed_files);
    const filteredChangedFiles = filterSourceCheckoutGeneratedRuntimeArtifacts(repoRoot, rawChangedFiles);
    const ignoredGeneratedRuntimeFiles = Array.isArray((workspaceSnapshot as Record<string, unknown>).ignored_generated_runtime_files)
        ? ((workspaceSnapshot as Record<string, unknown>).ignored_generated_runtime_files as unknown[])
            .map((entry) => normalizePath(entry))
            .filter(Boolean)
        : [];
    const taskModeChangedFiles = taskMode?.workflow_config_work === true
        ? filterSourceCheckoutGeneratedRuntimeArtifacts(repoRoot, getTaskModePlannedChangedFiles(taskMode))
        : [];
    const filteredWithTaskModeScope = [...new Set([
        ...filteredChangedFiles,
        ...taskModeChangedFiles
    ])].sort();
    if (ignoredGeneratedRuntimeFiles.length > 0 && filteredChangedFiles.length > 0) {
        return filteredWithTaskModeScope;
    }
    return filteredChangedFiles.length !== rawChangedFiles.length
        ? filteredWithTaskModeScope
        : undefined;
}

/**
 * Files a preflight refresh or restart command names. The entry plan wins, then the explicitly authorized preflight
 * scope, then the task-mode dirty baseline, then the current workspace scope.
 */
export function getPreflightRefreshCommandChangedFiles(params: PreflightRefreshScopeParams): string[] | undefined {
    const plannedChangedFiles = filterSourceCheckoutGeneratedRuntimeArtifacts(
        params.repoRoot,
        getTaskModePlannedChangedFiles(params.taskMode)
    );
    if (plannedChangedFiles.length > 0) {
        return params.taskMode?.workflow_config_work === true
            ? getWorkflowConfigRefreshChangedFiles(params)
            : getPlannedRefreshChangedFiles(params, plannedChangedFiles);
    }
    const explicitAuthorizedFiles = String(params.preflight?.detection_source || '').trim().toLowerCase()
        === 'explicit_changed_files'
        && Array.isArray(params.preflight?.authorized_files)
        ? normalizeWorkspaceRelativePaths(params.repoRoot, params.preflight.authorized_files)
        : [];
    if (explicitAuthorizedFiles.length > 0 && !params.includeFullFailedReviewRemediationScope) {
        return getAuthorizedRefreshChangedFiles(params, explicitAuthorizedFiles);
    }
    if (params.includeFullFailedReviewRemediationScope
        && ['git_staged_only', 'git_staged_plus_untracked'].includes(String(params.preflight?.detection_source))) {
        return readCurrentRefreshChangedFiles(params);
    }
    const dirtyBaselineCommandFiles = getTaskModeDirtyWorkspaceBaselineCommandChangedFiles(params.repoRoot, params.taskMode);
    if (dirtyBaselineCommandFiles.length > 0) {
        return filterSourceCheckoutGeneratedRuntimeArtifacts(params.repoRoot, dirtyBaselineCommandFiles);
    }
    return readCurrentRefreshChangedFiles(params);
}

/** The same files for a workspace whose changed files are known, else for the scope recorded at entry or classification. */
export function getCurrentRefreshCommandChangedFiles(
    { repoRoot, taskMode, preflight }: NextStepResolutionContext,
    workspaceSnapshotRequest: WorkspaceSnapshotRequest,
    currentChangedFiles: string[] | undefined,
    options: Pick<PreflightRefreshScopeParams, 'selectedRepairPaths' | 'includeFullFailedReviewRemediationScope'> = {}
): string[] | undefined {
    return getPreflightRefreshCommandChangedFiles({
        repoRoot, taskMode, preflight, workspaceSnapshotRequest, ...options,
        fallbackChangedFiles: currentChangedFiles ?? getPreflightRefreshChangedFiles(repoRoot, taskMode, preflight)
    });
}

function getWorkflowConfigRefreshChangedFiles(params: PreflightRefreshScopeParams): string[] {
    const taskScopedChangedFiles = filterSourceCheckoutGeneratedRuntimeArtifacts(
        params.repoRoot,
        getPreflightRefreshChangedFiles(params.repoRoot, params.taskMode, params.preflight)
    );
    const currentChangedFiles = readCurrentRefreshChangedFiles(params);
    return currentChangedFiles && currentChangedFiles.length > 0
        ? [...new Set([...taskScopedChangedFiles, ...currentChangedFiles])].sort()
        : taskScopedChangedFiles;
}

function getPlannedRefreshChangedFiles(params: PreflightRefreshScopeParams, plannedChangedFiles: string[]): string[] {
    const currentChangedFiles = readCurrentRefreshChangedFiles(params);
    if (!currentChangedFiles) {
        return plannedChangedFiles;
    }
    const plannedSet = new Set(plannedChangedFiles);
    const dirtyBaseline = readDirtyBaselineScope(params);
    const selectedRepairChangedFiles = getSelectedRepairRefreshChangedFiles(
        params, plannedSet, currentChangedFiles, dirtyBaseline
    );
    if (selectedRepairChangedFiles) {
        return selectedRepairChangedFiles;
    }
    const currentTaskScopeChangedFiles = currentChangedFiles.filter((changedFile) => (
        plannedSet.has(changedFile) || !dirtyBaseline.unchangedFiles.has(changedFile)
    ));
    const currentChangedSet = new Set(currentChangedFiles);
    const plannedRefreshChangedFiles = plannedChangedFiles.filter((changedFile) => (
        !dirtyBaseline.files.has(changedFile) || currentChangedSet.has(changedFile)
    ));
    return currentTaskScopeChangedFiles.length > 0
        ? [...new Set([...plannedRefreshChangedFiles, ...currentTaskScopeChangedFiles])].sort()
        : plannedChangedFiles;
}

/**
 * After a selected failure, keep the previous scope and propose only edited targets/fixtures for classification.
 * Do not replay just the plan or absorb unrelated workspace changes. Undefined leaves the ordinary planned refresh.
 */
function getSelectedRepairRefreshChangedFiles(
    params: PreflightRefreshScopeParams,
    plannedSet: ReadonlySet<string>,
    currentChangedFiles: string[],
    dirtyBaseline: DirtyBaselineScope
): string[] | undefined {
    const source = params.preflight?.detection_source;
    if (!params.selectedRepairPaths?.length || (source !== 'git_auto' && source !== 'explicit_changed_files')) {
        return undefined;
    }
    const previous = new Set(Array.isArray(params.preflight?.changed_files) ? params.preflight.changed_files.map(String) : []);
    const changed = source === 'git_auto'
        ? readCurrentGitWorkspaceSnapshot(params.repoRoot, params.preflight?.include_untracked !== false,
            params.workspaceSnapshotRequest)?.changed_files
        : currentChangedFiles;
    if (!changed) {
        return undefined;
    }
    const selected = new Set(params.selectedRepairPaths);
    const additions = changed.filter(file => selected.has(file) && !dirtyBaseline.files.has(file) && !plannedSet.has(file));
    const protectedScope = selectProtectedControlPlaneScope(params.repoRoot, additions);
    const excluded = new Set([...protectedScope.protectedFiles, ...protectedScope.workflowConfigFiles]);
    return [...new Set([
        ...plannedSet,
        ...changed.filter(file => previous.has(file) && !dirtyBaseline.unchangedFiles.has(file)),
        ...additions.filter(file => !excluded.has(file))
    ])].sort();
}

function getAuthorizedRefreshChangedFiles(params: PreflightRefreshScopeParams, authorizedFiles: string[]): string[] {
    const currentChangedFiles = readCurrentRefreshChangedFiles(params);
    if (!currentChangedFiles) {
        return authorizedFiles;
    }
    const authorizedSet = new Set(authorizedFiles);
    const dirtyBaseline = readDirtyBaselineScope(params);
    const taskScopedCurrentFiles = currentChangedFiles.filter((changedFile) => (
        authorizedSet.has(changedFile) || !dirtyBaseline.unchangedFiles.has(changedFile)
    ));
    return taskScopedCurrentFiles.length > 0
        ? taskScopedCurrentFiles
        : authorizedFiles;
}

/** Current refresh scope without generated runtime artifacts; undefined when neither Git nor the caller supplies one. */
function readCurrentRefreshChangedFiles(params: PreflightRefreshScopeParams): string[] | undefined {
    const changedFiles = getCurrentWorkspaceRefreshChangedFiles(params);
    if (!changedFiles) return undefined;
    const planned = getTaskModePlannedChangedFiles(params.taskMode);
    const unplanned = changedFiles.filter(file => !planned.includes(file));
    // What another unfinished task declared as its own is not this task's change, and neither is a file that was changed
    // before the task and that its last classification left out. A workflow-config refresh names the whole workspace.
    const foreign = new Set([
        ...findFilesOfOtherTasks(params.repoRoot, getStringField(params.taskMode, 'task_id', ''), unplanned),
        ...(params.taskMode?.workflow_config_work === true ? [] : selectForeignBaselineFiles(params.repoRoot,
            params.taskMode?.dirty_workspace_baseline, unplanned.filter(file => !isTaskOwnedMetadataRefreshFile(file)), [
                ...normalizeWorkspaceRelativePaths(params.repoRoot, params.preflight?.authorized_files),
                ...getPreflightChangedFilesForReviewRemediation(params.preflight)
            ]))
    ]);
    return filterSourceCheckoutGeneratedRuntimeArtifacts(params.repoRoot, changedFiles.filter(file => !foreign.has(file)));
}

function getCurrentWorkspaceRefreshChangedFiles(params: PreflightRefreshScopeParams): string[] | undefined {
    const { repoRoot, preflight, fallbackChangedFiles, workspaceSnapshotRequest } = params;
    const detectionSource = String(preflight?.detection_source || '').trim().toLowerCase();
    if (detectionSource !== 'explicit_changed_files') {
        return fallbackChangedFiles;
    }
    const includeUntracked = typeof preflight?.include_untracked === 'boolean'
        ? preflight.include_untracked
        : true;
    const currentSnapshot = readCurrentGitWorkspaceSnapshot(repoRoot, includeUntracked, workspaceSnapshotRequest);
    if (!currentSnapshot) {
        return fallbackChangedFiles;
    }
    return mergeTaskOwnedMetadataRefreshFiles(normalizeChangedFileSet(currentSnapshot.changed_files), fallbackChangedFiles);
}

/**
 * Task-mode hashes exist only for orchestrator work; an ordinary task proves an unchanged baseline through the
 * preflight's protected hashes, which win when both name a file.
 */
function readDirtyBaselineScope(params: PreflightRefreshScopeParams): DirtyBaselineScope {
    const { repoRoot, taskMode, preflight } = params;
    const files = new Set([
        ...getTaskModeDirtyWorkspaceBaselineChangedFiles(repoRoot, taskMode),
        ...normalizeWorkspaceRelativePaths(repoRoot, readPreflightTrigger(preflight, 'dirty_workspace_baseline_changed_files'))
    ]);
    const fileHashes = {
        ...getTaskModeDirtyWorkspaceBaselineFileHashes(repoRoot, taskMode),
        ...readPreflightProtectedFileHashes(repoRoot, preflight)
    };
    return {
        files,
        unchangedFiles: new Set([...files].filter((file) => dirtyBaselineFileMatchesCurrent(repoRoot, file, fileHashes)))
    };
}

function readPreflightTrigger(preflight: Record<string, unknown> | null, fieldName: string): unknown {
    return isPlainRecord(preflight?.triggers) ? preflight.triggers[fieldName] : undefined;
}

function readPreflightProtectedFileHashes(
    repoRoot: string,
    preflight: Record<string, unknown> | null
): Record<string, string> {
    const recordedHashes = readPreflightTrigger(preflight, 'dirty_workspace_protected_file_hashes');
    if (!isPlainRecord(recordedHashes)) {
        return {};
    }
    const hashes: Record<string, string> = {};
    for (const [filePath, hash] of Object.entries(recordedHashes)) {
        countNextStepWork('visit:next-step:event:2506');
        const normalizedPath = normalizeWorkspaceRelativePath(repoRoot, filePath);
        const normalizedHash = String(hash || '').trim().toLowerCase();
        if (normalizedPath && /^[0-9a-f]{64}$/u.test(normalizedHash)) {
            hashes[normalizedPath] = normalizedHash;
        }
    }
    return hashes;
}

export function getPreflightChangedFilesForReviewRemediation(preflight: Record<string, unknown> | null): string[] {
    return Array.isArray(preflight?.changed_files)
        ? preflight.changed_files.map((entry) => normalizePath(entry)).filter(Boolean)
        : [];
}

/** Changed files outside the reviewed scope that a failed review's fix may not add without widening the reviews. */
export function getExpandedNonTestReviewRemediationFiles(params: {
    repoRoot: string;
    taskId: string;
    preflight: Record<string, unknown> | null;
    currentChangedFiles?: readonly string[];
    taskMode: Record<string, unknown> | null;
}): string[] {
    if (!params.preflight || !params.currentChangedFiles || params.currentChangedFiles.length === 0) {
        return [];
    }
    const classificationConfig = resolveReviewReuseClassificationConfig(params.preflight, params.repoRoot);
    const scopeBoundary = assessReviewRemediationScopeBoundary(
        getPreflightChangedFilesForReviewRemediation(params.preflight),
        params.currentChangedFiles,
        [
            ...getTaskModeDirtyWorkspaceBaselineChangedFiles(params.repoRoot, params.taskMode),
            ...getTaskManualValidationBoundaryFiles(params.taskId, params.currentChangedFiles, params.repoRoot)
        ],
        classificationConfig.test_trigger_regexes,
        classificationConfig.file_roles,
        (filePath) => isSafeOrdinaryDocumentationPath(filePath, classificationConfig)
    );
    // A planned file never created widens nothing; restart-review-cycle ignores it the same way.
    return scopeBoundary.expandedNonTestFiles.length
        ? filterMaterializedPlannedFiles(params.repoRoot, scopeBoundary.expandedNonTestFiles, [])
        : [];
}

/** Classify command for the caller's scope; an authenticated split checkpoint replaces an absent or equal caller scope. */
export function buildAuthenticatedScopeClassifyChangeInvocation(
    params: AuthenticatedScopeClassifyChangeParams
): ReturnType<typeof buildClassifyChangeInvocation> {
    const authenticatedTaskIntent = params.taskIntent
        || params.taskQueueEntries.get(params.taskId)?.title;
    const classifyParams = {
        ...params,
        taskIntent: authenticatedTaskIntent
    };
    const splitCheckpointScope = resolveAuthenticatedSplitCheckpointCommandScope(
        params.repoRoot,
        params.taskId,
        params.taskQueueEntries
    );
    const callerChangedFiles = normalizeChangedFileSet(params.changedFiles || []);
    if (
        splitCheckpointScope
        && !splitCheckpointScope.violation
        && splitCheckpointScope.changedFiles.length > 0
        && splitCheckpointScope.detectionSource
    ) {
        if (
            callerChangedFiles.length > 0
            && !sameChangedFileSet(callerChangedFiles, splitCheckpointScope.changedFiles)
        ) {
            return buildClassifyChangeInvocation(classifyParams);
        }
        return buildClassifyChangeInvocation({
            ...classifyParams,
            includePlannedScope: false,
            changedFiles: splitCheckpointScope.changedFiles,
            detectionSource: splitCheckpointScope.detectionSource
        });
    }
    return buildClassifyChangeInvocation(classifyParams);
}

/** classify-change for exactly these files of an entered task. */
export function buildPreflightRefreshInvocation(
    { repoRoot, cliPrefix, taskId, taskMode, taskModePath, preflightCommandPath, rulePackCommandPath }: NextStepResolutionContext,
    task: { taskIntent: string; taskQueueEntries: ReadonlyMap<string, TaskQueueEntry> },
    changedFiles: string[] | undefined
): ReturnType<typeof buildClassifyChangeInvocation> {
    return buildAuthenticatedScopeClassifyChangeInvocation({
        repoRoot, cliPrefix, taskId, taskMode, taskModePath, preflightCommandPath, rulePackCommandPath,
        includePlannedScope: false, ...task, changedFiles
    });
}

function normalizeChangedFileSet(changedFiles: readonly string[]): string[] {
    return [...new Set(changedFiles.map((entry) => normalizePath(entry)).filter(Boolean))].sort();
}

function sameChangedFileSet(left: readonly string[], right: readonly string[]): boolean {
    const normalizedLeft = normalizeChangedFileSet(left);
    const normalizedRight = normalizeChangedFileSet(right);
    return normalizedLeft.length === normalizedRight.length
        && normalizedLeft.every((entry, index) => entry === normalizedRight[index]);
}
