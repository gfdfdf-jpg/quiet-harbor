import { resolveCloseoutPhaseRoute } from './next-step-closeout-phase';
import { resolveCycleGuardPhase } from './next-step-cycle-guard-phase';
import type { createNextStepDecisionRouteCoordinator } from './next-step-decision-engine';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import { isGatePassed } from './next-step-navigation-audit';
import type { NavigationState } from './next-step-navigation-state';
import { resolveRequiredTaskValidationRoute } from './next-step-required-task-validation';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { NextStepReviewerLaneRequest } from './next-step-review-launch-planner';
import { resolveReviewPhase } from './next-step-review-phase';
import { withFixNowReview } from './next-step-review-summary';
import type { AcceptedTaskScope, PhaseStep } from './next-step-task-scope-phases';
import type { TaskTestState } from './next-step-task-test-routing';
import { resolveValidationCheckpoints } from './next-step-validation-checkpoints';

type RouteSelector = ReturnType<typeof createNextStepDecisionRouteCoordinator>;

interface TaskCycleInputs {
    reviewerLaneRequest: NextStepReviewerLaneRequest | undefined;
    buildLostReviewEvidenceRoute: Parameters<typeof resolveCycleGuardPhase>[3]['buildLostReviewEvidenceRoute'];
    recoveryRoutes: Parameters<typeof resolveReviewPhase>[2]['recoveryRoutes'];
}

/** Routes an accepted scope through its cycle guards, its validation and the review it needs next. */
export function resolveTaskCyclePhases(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    select: RouteSelector,
    state: Pick<NavigationState, 'task' | 'audit' | 'cycle' | 'contextRecovery' | 'reviewSummary' | 'navigatorCommand' | 'missingArtifacts' | 'presentArtifacts'>,
    { entered: { workspace, scope }, classified, auditedNoOp }: AcceptedTaskScope,
    { reviewerLaneRequest, buildLostReviewEvidenceRoute, recoveryRoutes }: TaskCycleInputs
): { warnings: string[] } & (PhaseStep | { route: null; taskTests: TaskTestState }) {
    const { task, audit, cycle, contextRecovery, reviewSummary, navigatorCommand, missingArtifacts, presentArtifacts } = state;
    const { summary, workspaceSnapshotRequest } = audit;
    const { reviews, taskTests: { settings } } = cycle;
    const guards = resolveCycleGuardPhase(context, effects, select, {
        profile: task.profile, reviews, classified, scopeUnchanged: workspace.strict.ready, lostReviewTypes: scope.lostReviewTypes,
        compilePassed: isGatePassed(summary, 'compile-gate') && !classified.compilePassBeforePreflight,
        reviewerLaneRequest, navigatorCommand, fullSuiteCommand: settings.config.command, missingArtifacts, presentArtifacts,
        buildLostReviewEvidenceRoute
    });
    if (guards.route) return { route: guards.route, warnings: guards.warnings, overrides: guards.runningReviewType
        ? { review: { ...reviewSummary, next_review_type: guards.runningReviewType, blocked_review_dependencies: [] } } : undefined };

    select('optional-skill-activation', 'normal', null);
    const validation = resolveValidationCheckpoints(context, select, {
        task, audit, cycle, classified, guards, workspace: workspace.ready, auditedNoOp, navigatorCommand
    });
    const warnings = [...guards.warnings, ...validation.warnings];
    if (validation.route) {
        return { route: validation.route, warnings, overrides: validation.fixNowReviewType
            ? { review: withFixNowReview(reviewSummary, validation.fixNowReviewType) } : undefined };
    }

    const { taskTests } = validation;
    const { next_review_type: nextReviewType } = reviews.launchPlan;
    if (!nextReviewType) {
        if (select('active-review', 'normal', null)) {
            throw new Error('Completed review phase must not produce an active-review route.');
        }
        return { route: null, warnings, taskTests };
    }
    const requiredValidation = resolveRequiredTaskValidationStep(context, state);
    if (requiredValidation) return { ...requiredValidation, warnings };
    const review = resolveReviewPhase(context, select, {
        cycle, nextReviewType, returnedSibling: guards.returnedSibling, reviewerLaneRequest, contextRecovery,
        taskIntent: task.restartTaskIntent, navigatorCommand, integrityStatus: summary.integrity_status, workspaceSnapshotRequest,
        recoveryRoutes
    });
    if (!review) return { route: null, warnings, taskTests };
    return { route: review.route, warnings, overrides: review.lane ? { review: { ...reviewSummary,
        next_review_type: review.lane.reviewType, blocked_review_dependencies: review.lane.dependencies } } : undefined };
}

/** The approved plan's validation that must pass before a review starts or the completion gate runs. */
export function resolveRequiredTaskValidationStep(
    context: NextStepResolutionContext,
    { cycle, reviewSummary }: Pick<NavigationState, 'cycle' | 'reviewSummary'>
): PhaseStep | null {
    const route = resolveRequiredTaskValidationRoute(context, cycle.taskTests.readiness);
    return route && { route, overrides: { review: { ...reviewSummary, launchable_review_types: [], next_review_type: null } } };
}

/** Routes a cycle whose guards, validation and reviews named no step; closing the task always has one. */
export function resolveTaskCloseoutRoute(
    context: NextStepResolutionContext,
    select: RouteSelector,
    { task, audit: { summary }, cycle: { reviews, projectMemory } }: Pick<NavigationState, 'task' | 'audit' | 'cycle'>,
    { taskTests, acceptedDocsOnlyDeltaFiles }: { taskTests: TaskTestState; acceptedDocsOnlyDeltaFiles: string[] }
): NextStepDecisionRoutePayload {
    const closeoutRoute = select('post-review', 'normal', resolveCloseoutPhaseRoute(
        context, { ...reviews.lanes, reviewGateAlreadyPassed: reviews.gatePassed }, {
            taskTests,
            docImpactGatePassed: isGatePassed(summary, 'doc-impact-gate'),
            completionGatePassed: isGatePassed(summary, 'completion-gate'),
            acceptedDocsOnlyDeltaFiles,
            projectMemory,
            timelineSnapshot: task.timeline
        }));
    if (!closeoutRoute) {
        throw new Error('Post-review lifecycle decision route is required.');
    }
    return closeoutRoute;
}
