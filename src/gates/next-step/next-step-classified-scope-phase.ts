import type { NextStepArtifactState, NextStepOptionalSkillSelectionSummary } from './next-step';
import {
    createStrictDecomposition,
    resolveClassificationPhaseRoute,
    type StrictDecomposition
} from './next-step-classification-phase';
import { createPreflightRefresh } from './next-step-current-scope';
import type { createNextStepDecisionRouteCoordinator } from './next-step-decision-engine';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import type { EnteredScope } from './next-step-entered-scope-phase';
import type { FullSuiteSettings } from './next-step-full-suite-readiness';
import type { NavigatedTask } from './next-step-navigated-task';
import { isGatePassed, type NavigationAudit } from './next-step-navigation-audit';
import { getPendingOptionalSkillActivationCommand } from './next-step-optional-skill-selection';
import { readPreGuardEvidence, resolvePreGuardPhaseRoute, type PreGuardEvidence } from './next-step-pre-guard-phase';
import { readSelectedRepairPaths } from './next-step-preflight-refresh';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewCycleState } from './next-step-review-cycle-state';
import type { CurrentTaskScope } from './next-step-scope-restart-commands';
import type { ValidationPreflightRefresh } from './next-step-validation-routes';
import { getCurrentRefreshCommandChangedFiles } from './next-step-workspace-scope';

interface ClassifiedScopeInputs {
    task: NavigatedTask;
    audit: NavigationAudit;
    reviews: ReviewCycleState;
    testSelection: FullSuiteSettings['selection'];
    entered: EnteredScope;
    metadataRoute: NextStepDecisionRoutePayload | null;
    optionalSkillSelection: NextStepOptionalSkillSelectionSummary | null;
    navigatorCommand: string;
    missingArtifacts: NextStepArtifactState[];
    presentArtifacts: NextStepArtifactState[];
}

/** The classified scope this cycle continues from, and the commands and decisions that depend on it. */
export interface ClassifiedScope {
    taskScope: CurrentTaskScope;
    strictDecomposition: StrictDecomposition;
    compilePassBeforePreflight: PreGuardEvidence['coherentCycle']['compilePassBeforePreflight'];
    refreshTask: Parameters<typeof createPreflightRefresh>[1];
    refreshWorkspace: ValidationPreflightRefresh;
}

/** Routes a missing, stale or protected scope until the cycle guards may judge it. */
export function resolveClassifiedScopePhase(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    select: ReturnType<typeof createNextStepDecisionRouteCoordinator>,
    inputs: ClassifiedScopeInputs
): {
    route: NextStepDecisionRoutePayload;
    /** Why the checklist recorded for the old workspace is stale once this route refreshes it. */
    staleChecklistReason?: string;
} | { route: null; classified: ClassifiedScope } {
    const { task, audit: { summary, workspaceSnapshotRequest }, reviews, optionalSkillSelection, metadataRoute,
        missingArtifacts, presentArtifacts } = inputs;
    const { scope, refresh, currentScope } = inputs.entered;
    const classifyChangePassed = isGatePassed(summary, 'classify-change');
    const strictDecomposition = createStrictDecomposition(context, effects, {
        task, requiredReviewTypes: reviews.lanes.requiredReviewTypes, classifyChangePassed, scope, refresh,
        readSnapshot: currentScope.readSnapshot, missingArtifacts, presentArtifacts
    });
    const refreshTask = { taskIntent: refresh.taskIntent, taskQueueEntries: task.taskEntries };
    const selectedRepairPaths = readSelectedRepairPaths(context, inputs.testSelection);
    const refreshPreflight = createPreflightRefresh(context, refreshTask, () => getCurrentRefreshCommandChangedFiles(
        context, workspaceSnapshotRequest, undefined, { selectedRepairPaths }
    ));
    const classificationRoute = strictDecomposition.resolveRetainedSplitRoute()
        ?? resolveClassificationPhaseRoute(context, select, {
            task, metadataRoute, classifyChangePassed, refresh, currentScope,
            resolveStrictDecompositionRoute: () => strictDecomposition.resolveRoute(null), refreshPreflight, optionalSkillSelection
        });
    if (classificationRoute) return { route: classificationRoute };

    const taskScope: CurrentTaskScope = {
        workspace: scope.currentWorkspace, workspaceSnapshotRequest, remediationOwner: scope.remediationOwner,
        reviewGatePassed: reviews.gatePassed, taskIntent: task.restartTaskIntent
    };
    const evidence = readPreGuardEvidence(context, taskScope);
    const protectedScopeRoute = select('protected-scope', 'normal', currentScope.resolveProtectedScopeRoute());
    if (protectedScopeRoute) return { route: protectedScopeRoute };
    const refreshWorkspace = createPreflightRefresh(context, refreshTask, () => getCurrentRefreshCommandChangedFiles(
        context, workspaceSnapshotRequest, taskScope.workspace.currentChangedFiles,
        { selectedRepairPaths, includeFullFailedReviewRemediationScope: scope.remediationOwner !== null }
    ));
    const preGuardRoute = select('pre-guard', 'normal', resolvePreGuardPhaseRoute(context, taskScope, {
        evidence, reviews: reviews.lanes, taskEntry: task.taskEntry,
        completionGatePassed: isGatePassed(summary, 'completion-gate'),
        closedCycleBoundary: reviews.closedBoundary,
        preflightCycle: scope.cycle, pendingRefresh: refresh.pending, diagnosticPrefix: refresh.diagnosticPrefix,
        refreshPreflight, refreshWorkspace, navigatorCommand: inputs.navigatorCommand,
        optionalSkillActivation: getPendingOptionalSkillActivationCommand(optionalSkillSelection)
    }));
    if (preGuardRoute) {
        return { route: preGuardRoute,
            staleChecklistReason: preGuardRoute.nextGate === 'classify-change' ? preGuardRoute.reason : undefined };
    }
    return { route: null, classified: {
        taskScope, strictDecomposition, compilePassBeforePreflight: evidence.coherentCycle.compilePassBeforePreflight,
        refreshTask, refreshWorkspace
    } };
}
