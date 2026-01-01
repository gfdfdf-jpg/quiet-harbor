import { isTaskQueueActiveStatus, isTaskQueueDoneStatus, isTaskQueueSplitRequiredStatus } from '../../core/active-task-state';
import type { NextStepFullSuiteSummary } from './next-step';
import type { NextStepEffectController } from './next-step-effects';
import {
    buildNextStepFullSuiteSummary,
    readFullSuiteReadiness,
    readFullSuiteSettings,
    resolveFullSuiteScopeExemption,
    type FullSuiteReadiness,
    type FullSuiteScopeExemption,
    type FullSuiteSettings
} from './next-step-full-suite-readiness';
import { readFullSuiteRecovery, type FullSuiteRecovery } from './next-step-full-suite-recovery';
import type { NavigatedTask } from './next-step-navigated-task';
import { isGatePassed, type NavigationAudit } from './next-step-navigation-audit';
import { createNextStepProjectMemoryReader, type NextStepProjectMemoryReader } from './next-step-project-memory-closeout';
import { readQualityChecklistReadiness, type NextStepQualityChecklistReadiness } from './next-step-quality-checklist-readiness';
import { resolveNextStepRequiredReviewTypes } from './next-step-required-review-lanes';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { buildTaskQueueFollowUpFingerprintIndex, readReviewArtifactState } from './next-step-review-artifact-readers';
import { readReviewCycleState, type ReviewCycleState } from './next-step-review-cycle-state';
import { resolveNextStepReviewPolicy, type ReviewExecutionPolicySource } from './next-step-review-policy';
import { readPendingStartupDiagnostic, type PendingStartupDiagnostic } from './next-step-startup-diagnostics';
import { hasAuthenticatedStrictSplitDecision } from './next-step-strict-decomposition-routing';
import { isDecomposedParentTask } from './next-step-task-queue';

/** What the current cycle has recorded, read once in this order before any decision. It selects no route. */
export interface NavigatedCycle {
    /** Set while the entered task still lacks a startup diagnostic; workspace facts were then not read. */
    pendingDiagnostic: PendingStartupDiagnostic | null;
    checklist: NextStepQualityChecklistReadiness | null;
    taskTests: {
        settings: FullSuiteSettings;
        exemption: FullSuiteScopeExemption;
        readiness: FullSuiteReadiness;
        recovery: FullSuiteRecovery;
    };
    taskTestSummary: Extract<NextStepFullSuiteSummary, { enabled: boolean }>;
    projectMemory: NextStepProjectMemoryReader;
    reviews: ReviewCycleState;
    reviewPolicySource: ReviewExecutionPolicySource;
}

export function readNavigatedCycle(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    { taskEntries, taskEntry, profile, timeline }: NavigatedTask,
    audit: NavigationAudit
): NavigatedCycle {
    const { repoRoot, reviewsRoot, taskId, preflight, preflightPath, preflightSha256 } = context;
    const { summary, workspaceSnapshotRequest } = audit;
    const queueStatus = taskEntry?.status ?? null;
    const { reviewPolicy, reviewDependencyGraph } = resolveNextStepReviewPolicy(context, audit.workflowReviewPolicy);
    const inspection = isTaskQueueDoneStatus(queueStatus) ? 'retained_completed' : 'active';
    const isParentSuspended = () => isTaskQueueSplitRequiredStatus(queueStatus) || isDecomposedParentTask(taskEntry)
        || (profile?.task_decomposition_enabled === true && hasAuthenticatedStrictSplitDecision(repoRoot, taskId));
    const pendingDiagnostic = isTaskQueueActiveStatus(queueStatus) && !isGatePassed(summary, 'review-phase')
        ? readPendingStartupDiagnostic(context) : null;
    const checklist = !pendingDiagnostic && preflight && !isParentSuspended()
        ? readQualityChecklistReadiness({
            repoRoot, reviewsRoot, taskId, preflight, preflightPath, preflightSha256,
            workflowConfig: audit.workflowConfig, inspection, effects, inspectionRetry: context.inspectionRetry
        }) : null;
    // A pending effect is an unconditional read barrier below. Selection freshness cannot
    // affect that plan; inspect it on the following invocation after the effect has run.
    const settings = readFullSuiteSettings(context, {
        deferSelection: !!(effects.pendingPlan() || pendingDiagnostic),
        dependencyGraph: reviewDependencyGraph,
        workspaceSnapshotRequest
    });
    const requiredReviewTypes = resolveNextStepRequiredReviewTypes(preflight);
    const exemption = resolveFullSuiteScopeExemption(preflight, requiredReviewTypes);
    const readiness = readFullSuiteReadiness(context, { settings, exemption, summary });
    const taskTestSummary = buildNextStepFullSuiteSummary(repoRoot, settings, exemption);
    const projectMemory = createNextStepProjectMemoryReader(context);
    const followUpFingerprintIndex = buildTaskQueueFollowUpFingerprintIndex(taskEntries, taskId);
    const reviewStates = requiredReviewTypes.map((reviewType) => readReviewArtifactState(
        reviewsRoot, taskId, reviewType, preflightPath, preflightSha256, preflight, repoRoot, followUpFingerprintIndex, inspection
    ));
    const recovery = readFullSuiteRecovery(context, { settings, exemption, readiness, summary, taskEntries });
    const taskTests = { settings, exemption, readiness, recovery };
    const reviews = readReviewCycleState(context, {
        requiredReviewTypes, requiredReviews: summary.required_reviews, reviewPolicyMode: reviewPolicy.mode,
        dependencyGraph: reviewDependencyGraph, reviewStates
    }, { gatePassed: isGatePassed(summary, 'required-reviews-check'), taskTests, timeline });
    return {
        pendingDiagnostic, checklist, taskTests, taskTestSummary, projectMemory, reviews,
        reviewPolicySource: reviewPolicy.source
    };
}
