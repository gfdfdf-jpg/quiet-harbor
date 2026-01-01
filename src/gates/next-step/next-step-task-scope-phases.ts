import { resolveClassifiedScopePhase, type ClassifiedScope } from './next-step-classified-scope-phase';
import type { createNextStepDecisionRouteCoordinator } from './next-step-decision-engine';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import { resolveEnteredScopePhase, type EnteredScope } from './next-step-entered-scope-phase';
import { buildAuditedNoOpCommand, resolveFinishedTaskPhase } from './next-step-finished-task-phase';
import type { NavigationState } from './next-step-navigation-state';
import {
    buildNextStepQualityChecklistSummary,
    markQualityChecklistReadinessStaleForWorkspace
} from './next-step-quality-checklist-readiness';
import { buildTaskMetadataValidationRoute } from './next-step-required-review-declaration';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { RouteResultBuilder } from './next-step-route-results';
import { resolvePendingStartupDiagnosticRoute, type StartupDiagnosticCommands } from './next-step-startup-diagnostics';
import { resolveTaskIdentityRoute } from './next-step-task-admission';

/** The step a phase named, and what its answer shows instead of the facts read before the decision. */
export interface PhaseStep {
    route: NextStepDecisionRoutePayload;
    overrides?: Parameters<RouteResultBuilder['fromDecision']>[1];
}

/** The scope the cycle guards, validation and reviews continue from. */
export interface AcceptedTaskScope {
    entered: EnteredScope;
    classified: ClassifiedScope;
    /** The rebind route is set while an accepted no-op lacks its current event. */
    auditedNoOp: { command: string; rebindRoute: NextStepDecisionRoutePayload | null };
}

/** Routes a task that is misdeclared, finished, not started or not classified, until its scope is accepted. */
export function resolveTaskScopePhases(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    select: ReturnType<typeof createNextStepDecisionRouteCoordinator>,
    state: Pick<NavigationState, 'task' | 'audit' | 'cycle' | 'optionalSkillSelection' | 'navigatorCommand' | 'missingArtifacts' | 'presentArtifacts'>,
    { diagnostics, buildGroupedCompletionResumeRoute }: {
        diagnostics: StartupDiagnosticCommands;
        buildGroupedCompletionResumeRoute: (preflightPath: string) => NextStepDecisionRoutePayload;
    }
): { warnings: string[] } & (PhaseStep | { route: null; accepted: AcceptedTaskScope }) {
    const { task, audit, cycle, optionalSkillSelection, navigatorCommand, missingArtifacts, presentArtifacts } = state;
    const { reviews, checklist } = cycle;
    const metadataRoute = buildTaskMetadataValidationRoute(context, task, audit.workspaceSnapshotRequest);
    const identityRoute = resolveTaskIdentityRoute(context, select, task, { metadataRoute, presentArtifacts });
    if (identityRoute) return { route: identityRoute, warnings: [] };

    const auditedNoOpCommand = buildAuditedNoOpCommand(context, diagnostics.taskModePath);
    const finished = resolveFinishedTaskPhase(context, effects, select, {
        task, summary: audit.summary, reviews: reviews.lanes, auditedNoOpCommand, missingArtifacts, presentArtifacts,
        buildGroupedCompletionResumeRoute
    });
    const finishedRoute = finished.route
        ?? resolvePendingStartupDiagnosticRoute(context, task.taskEntries, cycle.pendingDiagnostic, diagnostics);
    if (finishedRoute) return { route: finishedRoute, warnings: [] };

    const entry = resolveEnteredScopePhase(context, select, task, audit, cycle, diagnostics);
    const warnings = entry.warning ? [entry.warning] : [];
    if (entry.route) return { route: entry.route, warnings };
    const { entered } = entry;

    const classification = resolveClassifiedScopePhase(context, effects, select, {
        task, audit, reviews, testSelection: cycle.taskTests.settings.selection, entered, metadataRoute,
        optionalSkillSelection, navigatorCommand, missingArtifacts, presentArtifacts
    });
    if (classification.route) {
        const { route, staleChecklistReason } = classification;
        return { route, warnings, overrides: checklist && staleChecklistReason !== undefined ? {
            qualityChecklist: buildNextStepQualityChecklistSummary(
                markQualityChecklistReadinessStaleForWorkspace(checklist, staleChecklistReason))
        } : undefined };
    }
    return { route: null, warnings, accepted: {
        entered, classified: classification.classified,
        auditedNoOp: { command: auditedNoOpCommand, rebindRoute: finished.auditedNoOpRebindRoute }
    } };
}
