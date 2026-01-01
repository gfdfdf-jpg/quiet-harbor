import type { ReviewCycleGuardEvaluation } from '../../core/review-cycle-guard';
import {
    assessReviewCycleContinuationEvidence,
    type ReviewCycleContinuationAssessment
} from '../review-cycle/review-cycle-continuation';
import type { NextStepArtifactState, NextStepProfileSummary } from './next-step';
import { quoteCommandValue, toRepoDisplayPath } from './next-step-command-formatters';
import {
    resolveNextStepGuardDecisionWithWorkflowConfigBoundary,
    type NextStepDecisionKind
} from './next-step-decision-engine';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import { buildPendingNextStepEffectRoute } from './next-step-pending-effect-route';
import type { RequiredReviewLanes } from './next-step-required-review-lanes';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import {
    buildReviewCycleContinuationCommand,
    buildReviewCycleOperatorBlock,
    buildReviewCycleSplitDecisionCommand,
    readReviewCycleGuardEvaluation,
    type ReviewCycleGuardReadEvaluationResult
} from './next-step-review-cycle-guard';
import {
    runReviewCycleAutoSplitPromptEffect,
    runReviewCycleSplitLatchEffect,
    runScopeBudgetSplitLatchEffect
} from './next-step-split-effects';
import { readSplitWorkspaceWait } from './next-step-split-workspace';
import { readSplitRequiredLatchEvidence, sanitizeScopeBudgetGuardSummary } from './next-step-split-required-latch';
import { resolveReviewCycleGuardDecisionRoute, resolveScopeBudgetGuardDecisionRoute } from './next-step-validation-routes';
import { buildWorkflowConfigValidationRoute, readScopeBudgetGuardEvaluation } from './next-step-workflow-guard-config';

/** A guard's own route, or the execution of the split effects it planned. */
interface CycleGuardDecision {
    kind: NextStepDecisionKind;
    route: NextStepDecisionRoutePayload | null;
    warnings: string[];
}

/** Stops a task whose classified scope exceeds its budget. */
export function resolveScopeBudgetGuard(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    { profileSummary, requiredReviewTypes, presentArtifacts }: {
        profileSummary: NextStepProfileSummary | null;
        requiredReviewTypes: string[];
        presentArtifacts: NextStepArtifactState[];
    }
): CycleGuardDecision {
    const { repoRoot, cliPrefix, preflight } = context;
    const resolution = resolveNextStepGuardDecisionWithWorkflowConfigBoundary({
        readEvaluation: () => readScopeBudgetGuardEvaluation(repoRoot, preflight, profileSummary, requiredReviewTypes),
        resolveDecisionRoute: (evaluation) => resolveScopeBudgetGuardDecisionRoute({
            evaluation,
            guardReason: evaluation?.should_block
                ? sanitizeScopeBudgetGuardSummary(evaluation)
                : null,
            readSplitWait: () => readSplitWorkspaceWait(context),
            materializeLatch: () => runScopeBudgetSplitLatchEffect(effects, context, evaluation!),
            formatArtifactPath: (artifactPath) => toRepoDisplayPath(repoRoot, artifactPath),
            presentArtifacts
        }),
        buildWorkflowConfigValidationRoute: (error) => buildWorkflowConfigValidationRoute(repoRoot, cliPrefix, error)
    });
    return { ...resolution, route: buildPendingNextStepEffectRoute(context, effects) ?? resolution.route };
}

/** Stops a task that repeats its reviews beyond the configured limits. Also returns the guard read for later decisions. */
export function resolveReviewCycleGuard(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    reviews: RequiredReviewLanes,
    options: {
        returnedSibling: string | undefined;
        fullSuiteCommand: string;
        presentArtifacts: NextStepArtifactState[];
        missingArtifacts: NextStepArtifactState[];
    }
): CycleGuardDecision & { guardRead: ReviewCycleGuardReadEvaluationResult | null } {
    const { repoRoot, eventsRoot, cliPrefix, taskId, preflightPath } = context;
    let guardRead: ReviewCycleGuardReadEvaluationResult | null = null;
    const resolution = resolveNextStepGuardDecisionWithWorkflowConfigBoundary({
        readEvaluation: () => guardRead = readReviewCycleGuardEvaluation(repoRoot, eventsRoot, taskId),
        // The report of an already-started lane on the unchanged, compiled scope is recorded in its own cycle first;
        // the guard is evaluated again on the next navigation, before the failed lane's fix. Damaged history still stops.
        resolveDecisionRoute: ({ evaluation, latestFailedReview }) => options.returnedSibling
            && !evaluation.violations.some(violation => violation.metric === 'timeline_integrity')
            ? { route: null, warnings: [] } : resolveReviewCycleGuardDecisionRoute({
            evaluation,
            taskResetPreviewCommand: `${cliPrefix} gate task-reset --task-id ${quoteCommandValue(taskId)} --reopen --dry-run --repo-root "."`,
            getPendingRequiredReviewTypes: () => listPendingRequiredReviewTypes(reviews),
            assessContinuation: (pendingReviewTypes) => assessContinuation(context, reviews, evaluation, pendingReviewTypes),
            buildOperatorBlock: () => buildReviewCycleOperatorBlock(evaluation, latestFailedReview, context),
            readSplitWait: () => readSplitWorkspaceWait(context),
            materializeLatch: () => runReviewCycleSplitLatchEffect(effects, context, evaluation, latestFailedReview),
            materializeAutoSplitPrompt: (latchResult) => runReviewCycleAutoSplitPromptEffect(effects, context, {
                evaluation, latestFailedReview, latchResult, fullSuiteCommand: options.fullSuiteCommand
            }),
            buildContinuationCommand: () => buildReviewCycleContinuationCommand(cliPrefix, taskId, evaluation),
            buildSplitDecisionCommand: () => buildReviewCycleSplitDecisionCommand(
                repoRoot, cliPrefix, taskId, evaluation, preflightPath
            ),
            formatArtifactPath: (artifactPath) => toRepoDisplayPath(repoRoot, artifactPath),
            presentArtifacts: options.presentArtifacts,
            defaultMissingArtifacts: options.missingArtifacts
        }),
        buildWorkflowConfigValidationRoute: (error) => buildWorkflowConfigValidationRoute(repoRoot, cliPrefix, error)
    });
    return { ...resolution, route: buildPendingNextStepEffectRoute(context, effects) ?? resolution.route, guardRead };
}

/** The operator's recorded continuation of a task its review-cycle latch suspended; null when it cannot be assessed. */
export function readSuspendedReviewCycleContinuation(
    context: NextStepResolutionContext,
    reviews: RequiredReviewLanes
): ReviewCycleContinuationAssessment | null {
    const { repoRoot, reviewsRoot, eventsRoot, taskId } = context;
    const latch = readSplitRequiredLatchEvidence({ reviewsRoot, eventsRoot, taskId });
    if (!latch.valid || latch.guard_kind !== 'review_cycle') {
        return null;
    }
    try {
        const { evaluation } = readReviewCycleGuardEvaluation(repoRoot, eventsRoot, taskId);
        return assessContinuation(context, reviews, evaluation, listPendingRequiredReviewTypes(reviews));
    } catch {
        return null;
    }
}

function listPendingRequiredReviewTypes({ requiredReviewTypes, reviewStates, isReviewSatisfied }: RequiredReviewLanes): string[] {
    return requiredReviewTypes.filter((reviewType) => {
        const state = reviewStates.find((candidate) => candidate.reviewType === reviewType);
        return !state || !isReviewSatisfied(state);
    });
}

function assessContinuation(
    { repoRoot, reviewsRoot, eventsRoot, taskId }: NextStepResolutionContext,
    { requiredReviewTypes }: RequiredReviewLanes,
    evaluation: ReviewCycleGuardEvaluation,
    pendingReviewTypes: string[]
): ReviewCycleContinuationAssessment {
    return assessReviewCycleContinuationEvidence({
        repoRoot,
        reviewsRoot,
        eventsRoot,
        taskId,
        evaluation,
        reviewPhase: {
            required_review_types: requiredReviewTypes,
            pending_required_review_types: pendingReviewTypes
        }
    });
}
