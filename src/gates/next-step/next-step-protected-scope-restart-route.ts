import { resolveTaskResetAvailability } from '../../core/task-reset-availability';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { formatInstalledBundleMaintenanceGuidance } from '../protected-control-plane/installed-bundle-guard';
import { taskMetadataAllowsWorkflowConfigWork } from '../workflow-config/workflow-config-work-paths';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import { buildCommand } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { buildOrchestratorWorkRestartCommand } from './next-step-lifecycle-command-builders';
import {
    readCurrentProtectedScopeBeforePreflight,
    type CurrentGitWorkspaceSnapshotLike
} from './next-step-protected-scope';

type CurrentProtectedScope = NonNullable<ReturnType<typeof readCurrentProtectedScopeBeforePreflight>>;

/** The scope holds workflow-config files, but task mode was entered without --workflow-config-work. */
export function lacksWorkflowConfigWork(scope: CurrentProtectedScope, taskMode: Record<string, unknown> | null): boolean {
    return scope.workflowConfigFiles.length > 0 && taskMode?.workflow_config_work !== true;
}

export function needsProtectedTaskModeRestart(scope: CurrentProtectedScope, taskMode: Record<string, unknown> | null): boolean {
    return taskMode?.orchestrator_work !== true || lacksWorkflowConfigWork(scope, taskMode);
}

export interface CurrentProtectedScopeRestartRouteOptions {
    repoRoot: string;
    cliPrefix: string;
    taskId: string;
    taskMode: Record<string, unknown> | null;
    taskEntry: TaskQueueEntry | null;
    defaultExecutionProvider: string | null;
    /** The navigator's shared workspace snapshot; the navigator owns its reuse. */
    readSnapshot: () => CurrentGitWorkspaceSnapshotLike | null;
    /** Read only when the shared snapshot is unavailable. */
    readFreshSnapshot: () => CurrentGitWorkspaceSnapshotLike | null;
    /**
     * Read only once a restart is needed. The navigator supplies its own check because it resolves the bundle root
     * differently from the failed-classification recovery.
     */
    isSelfGuardDeny: () => boolean;
}

function buildUnownedWorkflowConfigUpdateRoute(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    protectedScopeList: string
): NextStepDecisionRoutePayload {
    const taskResetAvailability = resolveTaskResetAvailability(repoRoot);
    return taskResetAvailability.enabled
        ? {
            status: 'BLOCKED',
            nextGate: 'task-reset',
            decision: 'operator',
            title: 'Reset stale task mode after an operator workflow-config update.',
            reason:
                `The current workspace contains operator-approved workflow-config updates outside this task's ownership: ${protectedScopeList}. ` +
                'Ask the operator to reset the stale lifecycle evidence for rerun, then rerun next-step to enter task mode against the approved config baseline.',
            commands: [
                attachNextStepCommandExecution(buildCommand(
                    'Preview task reset for fresh workflow-config baseline',
                    `${cliPrefix} gate task-reset --task-id "${taskId}" --reopen --dry-run --repo-root "."`
                ), 'operator', null)
            ]
        }
        : {
            status: 'BLOCKED',
            nextGate: 'operator-maintenance',
            title: 'Enable audited task reset for workflow-config baseline recovery.',
            reason:
                `The current workspace contains operator-approved workflow-config updates outside this task's ownership: ${protectedScopeList}. ` +
                'Audited task reset must be enabled before the stale task-mode baseline can be replaced.',
            commands: [
                buildCommand('Enable task reset', taskResetAvailability.remediationCommand)
            ]
        };
}

/** Every call reads the current protected scope again; the result is never retained between calls. */
export function resolveCurrentProtectedScopeRestartRoute(
    options: CurrentProtectedScopeRestartRouteOptions
): NextStepDecisionRoutePayload | null {
    const { repoRoot, cliPrefix, taskId, taskMode, taskEntry, defaultExecutionProvider } = options;
    const currentProtectedScope = readCurrentProtectedScopeBeforePreflight(
        repoRoot,
        options.readSnapshot(),
        options.readFreshSnapshot,
        taskMode
    );
    if (!currentProtectedScope || !needsProtectedTaskModeRestart(currentProtectedScope, taskMode)) {
        return null;
    }
    const protectedScopeList = currentProtectedScope.protectedFiles.join(', ');
    const missingFlagLabel = lacksWorkflowConfigWork(currentProtectedScope, taskMode)
        ? '--orchestrator-work --workflow-config-work'
        : '--orchestrator-work';
    if (options.isSelfGuardDeny()) {
        return {
            status: 'BLOCKED',
            nextGate: 'operator-maintenance',
            title: 'Garda self-guard blocks agent-owned protected control-plane work.',
            reason:
                `The current workspace already contains protected Garda control-plane files before classify-change: ${protectedScopeList}. ` +
                formatInstalledBundleMaintenanceGuidance(cliPrefix, taskId),
            commands: [
                buildCommand('Inspect Garda installation', `${cliPrefix} doctor --target-root "."`)
            ]
        };
    }
    if (
        currentProtectedScope.workflowConfigFiles.length > 0
        && !taskMetadataAllowsWorkflowConfigWork(taskEntry)
    ) {
        return buildUnownedWorkflowConfigUpdateRoute(repoRoot, cliPrefix, taskId, protectedScopeList);
    }
    return {
        status: 'BLOCKED',
        nextGate: 'enter-task-mode',
        title: 'Restart task mode for protected scope before classify.',
        reason:
            `The current workspace already contains protected orchestrator control-plane files before classify-change: ${protectedScopeList}. ` +
            `Task-mode evidence must declare ${missingFlagLabel} before protected scope is classified; fresh operator approval is required.`,
        commands: [
            buildCommand(
                currentProtectedScope.workflowConfigFiles.length > 0
                    ? 'Restart task mode with workflow-config work'
                    : 'Restart task mode with orchestrator work',
                buildOrchestratorWorkRestartCommand(
                    repoRoot,
                    cliPrefix,
                    taskId,
                    taskMode,
                    currentProtectedScope.changedFiles,
                    currentProtectedScope.workflowConfigFiles.length > 0,
                    defaultExecutionProvider
                )
            )
        ]
    };
}
