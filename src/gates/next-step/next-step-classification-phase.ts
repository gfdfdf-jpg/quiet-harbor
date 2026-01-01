import type { NextStepArtifactState, NextStepOptionalSkillSelectionSummary } from './next-step';
import type { CurrentScopeReader } from './next-step-current-scope';
import type { createNextStepDecisionRouteCoordinator } from './next-step-decision-engine';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import { resolveFirstClassificationRoute } from './next-step-first-classification';
import type { NavigatedTask } from './next-step-navigated-task';
import { resolveOptionalSkillSelectionRoute } from './next-step-optional-skill-selection';
import { buildDeclaredTestRoleRefreshRoute } from './next-step-preflight-refresh';
import type { PreflightScope } from './next-step-preflight-scope';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewCycleGuardReadEvaluationResult } from './next-step-review-cycle-guard';
import { buildTaskCoherentRestartCommand } from './next-step-scope-restart-commands';
import type { PreflightRefreshState } from './next-step-startup-phase';
import { isStrictSplitRetained, resolveStrictDecompositionRoute } from './next-step-strict-decomposition-phase';
import { buildStrictDecompositionDecisionRequirement } from './next-step-strict-decomposition-routing';
import type { ValidationPreflightRefresh } from './next-step-validation-routes';

/** The strict decomposition of this task, asked before its first classification and again after the cycle guards. */
export interface StrictDecomposition {
    /** A split already decided owns its continuation before the stale parent scope is classified again. */
    resolveRetainedSplitRoute: () => NextStepDecisionRoutePayload | null;
    resolveRoute: (guardRead: ReviewCycleGuardReadEvaluationResult | null) => NextStepDecisionRoutePayload | null;
}

export function createStrictDecomposition(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    inputs: {
        task: NavigatedTask;
        requiredReviewTypes: string[];
        classifyChangePassed: boolean;
        scope: PreflightScope;
        refresh: PreflightRefreshState;
        readSnapshot: CurrentScopeReader['readSnapshot'];
        missingArtifacts: NextStepArtifactState[];
        presentArtifacts: NextStepArtifactState[];
    }
): StrictDecomposition {
    const { repoRoot, taskId, taskMode, preflight, preflightSha256 } = context;
    const { task: { taskEntries, taskEntry, timeline, classified, profile }, scope, refresh, requiredReviewTypes } = inputs;
    // A failed classification can leave the superseded artifact on disk.
    const currentPreflight = inputs.classifyChangePassed && !refresh.lostPreflight ? preflight : null;
    const currentCandidatePreflight = timeline.errors.length === 0 && classified.event?.integrity
        && classified.eventSha256 && classified.eventSha256 === preflightSha256 && scope.cycle.ready
        && scope.strictWorkspace.scopeFingerprintMatched
        && taskMode?.orchestrator_work !== true && taskMode?.workflow_config_work !== true ? currentPreflight : null;
    const requirement = buildStrictDecompositionDecisionRequirement({
        repoRoot, taskId, taskEntry, taskMode, preflight: currentPreflight, profileSummary: profile, requiredReviewTypes
    });
    const resolveRoute: StrictDecomposition['resolveRoute'] = guardRead => resolveStrictDecompositionRoute(context, effects, {
        requirement,
        requiredReviewTypes,
        taskEntries,
        taskIntent: refresh.taskIntent,
        currentPreflight,
        currentCandidatePreflight,
        readWorkspaceSnapshot: inputs.readSnapshot,
        missingArtifacts: inputs.missingArtifacts,
        presentArtifacts: inputs.presentArtifacts
    }, guardRead);
    return {
        resolveRetainedSplitRoute: () => isStrictSplitRetained(context, requirement) ? resolveRoute(null) : null,
        resolveRoute
    };
}

/** Routes a missing or superseded classification, its declared test roles and its optional-skill selection. */
export function resolveClassificationPhaseRoute(
    context: NextStepResolutionContext,
    select: ReturnType<typeof createNextStepDecisionRouteCoordinator>,
    inputs: {
        task: NavigatedTask;
        /** Replaces the first classification while the preflight omits a required review lane. */
        metadataRoute: NextStepDecisionRoutePayload | null;
        classifyChangePassed: boolean;
        refresh: PreflightRefreshState;
        currentScope: CurrentScopeReader;
        resolveStrictDecompositionRoute: () => NextStepDecisionRoutePayload | null;
        refreshPreflight: ValidationPreflightRefresh;
        optionalSkillSelection: NextStepOptionalSkillSelectionSummary | null;
    }
): NextStepDecisionRoutePayload | null {
    const { repoRoot, cliPrefix, taskId } = context;
    const { task: { taskEntry, taskEntries, restartTaskIntent, requiredReviews }, refresh, currentScope, refreshPreflight } = inputs;
    // An omitted-lane refresh waits for policy adoption and current startup evidence, using the ordered classify
    // checkpoint. Otherwise classify-change refuses the frozen capability or the partial startup cycle.
    const classifyRoute = requiredReviews.selectionStale ? inputs.metadataRoute : resolveFirstClassificationRoute(context, {
        lostPreflight: refresh.lostPreflight,
        classifyChangePassed: inputs.classifyChangePassed,
        taskEntry,
        taskEntries,
        taskIntent: refresh.taskIntent,
        executionProvider: null,
        readWorkspaceSnapshot: currentScope.readSnapshot,
        resolveStrictDecompositionRoute: inputs.resolveStrictDecompositionRoute,
        resolveProtectedScopeRoute: currentScope.resolveProtectedScopeRoute
    });
    const classifyDecision = select('classify', 'normal', classifyRoute);
    if (classifyDecision) {
        return classifyDecision;
    }
    if (refresh.declaredTestRoleReason) {
        return buildDeclaredTestRoleRefreshRoute(
            refresh.declaredTestRoleReason, refresh.pending, refresh.diagnosticPrefix, refreshPreflight,
            () => buildTaskCoherentRestartCommand(context, { requiresReviewRestartApproval: false, taskIntent: restartTaskIntent })
        );
    }
    return select('optional-skill-selection', 'normal', resolveOptionalSkillSelectionRoute({
        repoRoot,
        cliPrefix,
        taskId,
        taskText: taskEntry?.title || taskId,
        optionalSkillSelection: inputs.optionalSkillSelection,
        buildRefresh: refreshPreflight
    }));
}
