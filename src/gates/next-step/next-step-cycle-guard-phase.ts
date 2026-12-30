import type { NextStepArtifactState, NextStepProfileSummary } from './next-step';
import type { ClassifiedScope } from './next-step-classified-scope-phase';
import { resolveReviewCycleGuard, resolveScopeBudgetGuard } from './next-step-cycle-guards';
import type { createNextStepDecisionRouteCoordinator } from './next-step-decision-engine';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import { resolveUnchangedScopeFixNow } from './next-step-failed-review-recovery';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewCycleState } from './next-step-review-cycle-state';
import {
    buildEvidenceOnlyRestartOptions,
    finalizeReviewEvidenceOnlyRestartRoute,
    findReviewWithLostEvidence
} from './next-step-review-evidence-only-restart';
import { findReturnedSiblingReview } from './next-step-review-lane-selection';
import type { NextStepReviewerLaneRequest } from './next-step-review-launch-planner';
import { finishReviewBeforeRestart } from './next-step-review-phase';

interface CycleGuardInputs {
    profile: NextStepProfileSummary | null;
    reviews: ReviewCycleState;
    classified: Pick<ClassifiedScope, 'taskScope' | 'strictDecomposition'>;
    /** The workspace still matches the classified scope, without any failed-review or docs-only allowance. */
    scopeUnchanged: boolean;
    /** Reviews that completion would refuse, or has refused, because evidence of their recorded result is lost. */
    lostReviewTypes: readonly string[];
    /** The latest compile passed after the current preflight. */
    compilePassed: boolean;
    reviewerLaneRequest: NextStepReviewerLaneRequest | undefined;
    navigatorCommand: string;
    fullSuiteCommand: string;
    missingArtifacts: NextStepArtifactState[];
    presentArtifacts: NextStepArtifactState[];
    buildLostReviewEvidenceRoute: (reviewType: string) => NextStepDecisionRoutePayload;
}

export interface CycleGuardOutcome {
    route: NextStepDecisionRoutePayload | null;
    runningReviewType?: string;
    warnings: string[];
    /** The failed review whose fix the unchanged scope still waits for. */
    fixNow: ReturnType<typeof resolveUnchangedScopeFixNow>;
    /** Its sibling whose reviewer already returned a report; that report is recorded first. */
    returnedSibling: string | undefined;
}

/** Stops a cycle that outgrew its scope budget, its review limits or its decomposition decision. */
export function resolveCycleGuardPhase(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    select: ReturnType<typeof createNextStepDecisionRouteCoordinator>,
    inputs: CycleGuardInputs
): CycleGuardOutcome {
    const { reviews: { lanes, launchPlan }, classified: { taskScope, strictDecomposition }, navigatorCommand, missingArtifacts, presentArtifacts } = inputs;
    const scopeBudget = resolveScopeBudgetGuard(context, effects, {
        profileSummary: inputs.profile, requiredReviewTypes: lanes.requiredReviewTypes, presentArtifacts
    });
    const scopeBudgetDecision = select('scope-budget-guard', scopeBudget.kind, scopeBudget.route);
    if (scopeBudgetDecision) {
        return { route: scopeBudgetDecision, warnings: scopeBudget.warnings, fixNow: null, returnedSibling: undefined };
    }
    const fixNow = inputs.scopeUnchanged
        ? resolveUnchangedScopeFixNow(context, lanes, {
            nextReviewType: launchPlan.next_review_type, remediationOwner: taskScope.remediationOwner, navigatorCommand
        }) : null;
    const returnedSibling = fixNow
        ? findReturnedSiblingReview(context, lanes, fixNow.reviewType, {
            launchPlan, laneRequest: inputs.reviewerLaneRequest, workspaceSnapshotRequest: taskScope.workspaceSnapshotRequest,
            compilePassed: inputs.compilePassed
        }) : undefined;
    const reviewCycle = resolveReviewCycleGuard(context, effects, lanes, {
        returnedSibling, fullSuiteCommand: inputs.fullSuiteCommand, presentArtifacts, missingArtifacts
    });
    const { guardRead } = reviewCycle;
    const guarded = select('review-cycle-guard', reviewCycle.kind, reviewCycle.route);
    const lost = guarded ? null : resolveLostReviewEvidenceRoute(context, inputs,
        [...guardRead?.lostCurrentResultReviewTypes ?? [], ...inputs.lostReviewTypes]);
    // A re-decision waits for the already-started lane's report like the review-cycle guard above.
    const route = guarded ?? lost?.route
        ?? select('strict-decomposition', 'split', returnedSibling ? null : strictDecomposition.resolveRoute(guardRead));
    const warnings = [...scopeBudget.warnings, ...reviewCycle.warnings];
    return { route, runningReviewType: lost?.runningReviewType, warnings, fixNow, returnedSibling };
}

/** Repeats only the review whose current recorded result lost its evidence. */
function resolveLostReviewEvidenceRoute(
    context: NextStepResolutionContext,
    { reviews: { lanes }, classified: { taskScope }, buildLostReviewEvidenceRoute }: CycleGuardInputs,
    lostCurrentResultReviewTypes: readonly string[]
): Pick<CycleGuardOutcome, 'route' | 'runningReviewType'> | null {
    const reviewType = findReviewWithLostEvidence(context, lanes, lostCurrentResultReviewTypes);
    if (!reviewType || !context.preflight) return null;
    const route = finalizeReviewEvidenceOnlyRestartRoute(
        buildLostReviewEvidenceRoute(reviewType),
        () => buildEvidenceOnlyRestartOptions(context, lanes, taskScope, reviewType)
    );
    return finishReviewBeforeRestart(context, lanes, reviewType, route) ?? { route };
}
