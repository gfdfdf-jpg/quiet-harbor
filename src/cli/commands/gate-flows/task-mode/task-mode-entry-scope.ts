import * as fs from 'node:fs';
import { assertNoInstalledBundleScope } from '../../../../gates/protected-control-plane/installed-bundle-guard';
import {
    listPlanScopeFiles,
    normalizePlannedChangedFiles,
    selectProtectedControlPlaneScope
} from '../../../../gates/task-mode/task-mode-plan-protection';
import { getTaskModeEvidence, getTaskModeEvidenceViolations } from '../../../../gates/task-mode/task-mode';
import type { TaskModeEvidenceResult } from '../../../../gates/task-mode/task-mode-contracts';
import { findFilesOfOtherTasks } from '../../../../gates/workspace/active-implementation-ownership';
import type { DirtyWorkspaceBaseline } from '../../../../gates/workspace/dirty-worktree-protection';

export { normalizePlannedChangedFiles };

export interface TaskModeEntryScope {
    plannedChangedFiles: string[];
    protectedPlannedFiles: string[];
    workflowConfigPlannedFiles: string[];
}

export function resolveTaskModeEntryScope(
    repoRoot: string, rawPlannedChangedFiles: unknown, readPlanFiles?: () => readonly string[]
): TaskModeEntryScope {
    const plannedChangedFiles = normalizePlannedChangedFiles(repoRoot, rawPlannedChangedFiles, readPlanFiles);
    assertNoInstalledBundleScope(repoRoot, plannedChangedFiles);
    const {
        protectedFiles: protectedPlannedFiles,
        workflowConfigFiles: workflowConfigPlannedFiles
    } = selectProtectedControlPlaneScope(repoRoot, plannedChangedFiles);
    return {
        plannedChangedFiles,
        protectedPlannedFiles,
        workflowConfigPlannedFiles
    };
}

/**
 * Files modified before the entry belong to a task only when it names them. Without planned files the approved plan
 * names them, and every later step reads that one answer. Orchestrator work already takes its scope from the baseline.
 */
export function resolvePlannedFilesFromPlan(input: {
    repoRoot: string;
    scope: TaskModeEntryScope;
    planScopeFiles: readonly string[] | undefined;
    dirtyWorkspaceBaseline: DirtyWorkspaceBaseline;
    orchestratorWork: boolean;
}): TaskModeEntryScope {
    const { repoRoot, scope, planScopeFiles, dirtyWorkspaceBaseline, orchestratorWork } = input;
    if (scope.plannedChangedFiles.length > 0 || orchestratorWork || dirtyWorkspaceBaseline.changed_files.length === 0) return scope;
    const plannedChangedFiles = listPlanScopeFiles(repoRoot, planScopeFiles);
    const { protectedFiles, workflowConfigFiles } = selectProtectedControlPlaneScope(repoRoot, plannedChangedFiles);
    return { plannedChangedFiles, protectedPlannedFiles: protectedFiles, workflowConfigPlannedFiles: workflowConfigFiles };
}

interface TaskModeScopeUpgradeState {
    dirtyWorkspaceBaseline: DirtyWorkspaceBaseline;
    allowedDirtyWorkflowConfigFiles: string[];
    workflowConfigFileHashes: Record<string, string | null> | null;
    workflowConfigCompatibilityBaselineFiles: string[];
}

export function resolveTaskModeScopeUpgrade(input: {
    repoRoot: string;
    taskId: string;
    artifactPath: string;
    requested: boolean;
    requireCompleteUpgradeScope: boolean;
    previousTaskMode?: TaskModeEvidenceResult;
    orchestratorWork: boolean;
    workflowConfigWork: boolean;
    plannedChangedFiles: string[];
    currentDirtyWorkspaceBaseline: DirtyWorkspaceBaseline;
    dirtyWorkflowConfigFiles: string[];
}): TaskModeScopeUpgradeState | null {
    if (!input.requested) {
        return null;
    }

    const previousTaskMode = input.previousTaskMode || getTaskModeEvidence(input.repoRoot, input.taskId, input.artifactPath);
    const violations = getTaskModeEvidenceViolations(previousTaskMode);
    if (violations.length > 0) {
        throw new Error(
            'Cannot upgrade task-mode scope without valid current task-mode evidence. ' + violations.join(' ')
        );
    }
    if (previousTaskMode.orchestrator_work === true && !input.orchestratorWork) {
        throw new Error('Task-mode scope upgrade cannot remove the existing --orchestrator-work authorization.');
    }
    if (previousTaskMode.workflow_config_work === true && !input.workflowConfigWork) {
        throw new Error('Task-mode scope upgrade cannot remove the existing --workflow-config-work authorization.');
    }
    if (!previousTaskMode.dirty_workspace_baseline) {
        // Legacy identity validation checks both the artifact and its entry event before backfilling.
        if (!input.requireCompleteUpgradeScope && previousTaskMode.identity_backfilled_from_legacy && previousTaskMode.evidence_path) {
            const originalArtifact = JSON.parse(fs.readFileSync(previousTaskMode.evidence_path, 'utf8')) as Record<string, unknown>;
            if (!Object.prototype.hasOwnProperty.call(originalArtifact, 'dirty_workspace_baseline')) {
                return null;
            }
        }
        throw new Error('Cannot upgrade task-mode scope because the original dirty workspace baseline is missing.');
    }

    const originalBaselineFiles = new Set(previousTaskMode.dirty_workspace_baseline.changed_files);
    const plannedFiles = new Set(input.plannedChangedFiles);
    const unplannedTaskOwnedFiles = input.currentDirtyWorkspaceBaseline.changed_files.filter((entry) => (
        !originalBaselineFiles.has(entry) && !plannedFiles.has(entry)
    ));
    if (input.requireCompleteUpgradeScope && unplannedTaskOwnedFiles.length > 0) {
        // Files that another unfinished task declared are its own post-entry changes.
        const foreign = new Set(findFilesOfOtherTasks(input.repoRoot, input.taskId, unplannedTaskOwnedFiles));
        const missing = unplannedTaskOwnedFiles.filter(file => !foreign.has(file));
        if (missing.length > 0) throw new Error(
            'Task-mode scope upgrade requires every post-entry changed file in the planned scope: ' + missing.join(', ') + '.'
        );
    }

    const preExistingWorkflowConfigFiles = input.dirtyWorkflowConfigFiles.filter((entry) => (
        originalBaselineFiles.has(entry)
    ));
    if (preExistingWorkflowConfigFiles.length > 0) {
        throw new Error(
            'Task-mode scope upgrade cannot authorize workflow config files that were already dirty at original entry: ' +
            preExistingWorkflowConfigFiles.join(', ') + '.'
        );
    }
    if (input.dirtyWorkflowConfigFiles.length > 0 && !previousTaskMode.workflow_config_file_hashes) {
        throw new Error(
            'Task-mode scope upgrade cannot authenticate the original workflow config baseline because its hashes are missing.'
        );
    }

    return {
        dirtyWorkspaceBaseline: previousTaskMode.dirty_workspace_baseline,
        allowedDirtyWorkflowConfigFiles: [...input.dirtyWorkflowConfigFiles],
        workflowConfigFileHashes: previousTaskMode.workflow_config_file_hashes,
        workflowConfigCompatibilityBaselineFiles: previousTaskMode.workflow_config_compatibility_baseline_files
    };
}
