import { waitForProjectOwners } from './next-step-workspace-wait';
import { createCurrentScopeReader, type CurrentScopeReader } from './next-step-current-scope';
import type { createNextStepDecisionRouteCoordinator } from './next-step-decision-engine';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NavigatedCycle } from './next-step-navigated-cycle';
import type { NavigatedTask } from './next-step-navigated-task';
import { isGatePassed, type NavigationAudit } from './next-step-navigation-audit';
import {
    readPreflightScope,
    readPreflightWorkspace,
    resolveStaleRedAuthorityRoute,
    resolveZeroDiffPolicyRefreshRoute,
    type PreflightScope,
    type PreflightWorkspace
} from './next-step-preflight-scope';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { StartupDiagnosticCommands } from './next-step-startup-diagnostics';
import { readPreflightRefreshState, resolveStartupPhaseRoute, type PreflightRefreshState } from './next-step-startup-phase';

/** The classified scope of a task whose entry and startup evidence are accepted. */
export interface EnteredScope {
    workspace: PreflightWorkspace;
    scope: PreflightScope;
    refresh: PreflightRefreshState;
    currentScope: CurrentScopeReader;
}

/** Compares the workspace with its classification, then routes task entry and startup on what that comparison says. */
export function resolveEnteredScopePhase(
    context: NextStepResolutionContext,
    select: ReturnType<typeof createNextStepDecisionRouteCoordinator>,
    task: NavigatedTask,
    { summary, workflowConfig, workspaceSnapshotRequest }: NavigationAudit,
    cycle: NavigatedCycle,
    diagnostics: StartupDiagnosticCommands
): { route: NextStepDecisionRoutePayload; warning?: string } | { route: null; warning?: string; entered: EnteredScope } {
    const { reviews, projectMemory } = cycle;
    const workspace = readPreflightWorkspace(context, workspaceSnapshotRequest);
    if ('rejection' in workspace) return { route: workspace.rejection };
    if (!task.classified.bytesChanged && workspace.ready.pendingWorkspaceFiles) {
        const wait = waitForProjectOwners(context, workspace.ready.pendingWorkspaceFiles);
        if (wait) return { route: wait };
    }
    const classifyChangePassed = isGatePassed(summary, 'classify-change');
    const auditScopeRoute = resolveStaleRedAuthorityRoute(context, task, workspace.strict.ready, workspaceSnapshotRequest)
        ?? resolveZeroDiffPolicyRefreshRoute(context, task, classifyChangePassed, workspaceSnapshotRequest);
    if (auditScopeRoute) return { route: auditScopeRoute };
    const scope = readPreflightScope(context, workspace, { timeline: task.timeline, reviews, projectMemory });
    const refresh = readPreflightRefreshState(context, task, cycle, scope, { classifyChangePassed, diagnostics });
    const currentScope = createCurrentScopeReader(context, task.taskEntry, workspaceSnapshotRequest);
    const { route, warning } = resolveStartupPhaseRoute(context, {
        task, summary, reviews, scope, refresh,
        workspaceReady: workspace.ready.ready,
        diagnosticTaskModePath: diagnostics.taskModePath,
        workflowConfigLoaded: workflowConfig !== null,
        resolveProtectedScopeRoute: currentScope.resolveProtectedScopeRoute
    });
    const decision = select('startup', 'normal', route);
    return decision ? { route: decision, warning } : { route: null, warning, entered: { workspace, scope, refresh, currentScope } };
}
