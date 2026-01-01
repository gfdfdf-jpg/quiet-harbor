import { isPlainRecord } from '../../core/records';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { getStrictDecompositionDecisionEvidence } from '../task-mode/strict-decomposition-decision';
import type { NextStepArtifactState } from './next-step';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import { buildClassifyChangeInvocation, getTaskModePlannedChangedFiles } from './next-step-lifecycle-command-builders';
import { buildPendingNextStepEffectRoute } from './next-step-pending-effect-route';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import {
    resolveStrictDecompositionContinuationRoute,
    toStrictDecompositionFailedReviewState,
    type StrictDecompositionDecisionRequirement
} from './next-step-strict-decomposition-routing';
import type { CurrentGitWorkspaceSnapshot } from './next-step-workspace-scope';

interface StrictDecompositionInputs {
    requirement: StrictDecompositionDecisionRequirement;
    requiredReviewTypes: string[];
    taskEntries: Map<string, TaskQueueEntry>;
    taskIntent: string;
    /** The classified preflight while it is current, and while its unchanged scope may also propose an atomic decision. */
    currentPreflight: Record<string, unknown> | null;
    currentCandidatePreflight: Record<string, unknown> | null;
    readWorkspaceSnapshot: () => CurrentGitWorkspaceSnapshot | null;
    missingArtifacts: NextStepArtifactState[];
    presentArtifacts: NextStepArtifactState[];
}

/**
 * Native WIP suspension necessarily makes the old parent scope stale. An authenticated split decision owns
 * continuation, including any refresh needed for its capture.
 */
export function isStrictSplitRetained(
    { repoRoot, taskId }: NextStepResolutionContext,
    { taskSummary, taskProfile, splitTaskSummary }: StrictDecompositionDecisionRequirement
): boolean {
    const evidence = getStrictDecompositionDecisionEvidence(repoRoot, taskId, '', taskSummary, taskProfile, splitTaskSummary);
    return evidence.evidence_status === 'PASS' && evidence.decision === 'split-required';
}

/** The decision, split or effect this task's decomposition needs next. The review-cycle guard read is null until it ran. */
export function resolveStrictDecompositionRoute(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    inputs: StrictDecompositionInputs,
    guardRead: Parameters<typeof toStrictDecompositionFailedReviewState>[0]
): NextStepDecisionRoutePayload | null {
    const { repoRoot, eventsRoot, taskId, cliPrefix, taskMode, taskModePath, preflightPath } = context;
    const { missingArtifacts, presentArtifacts } = inputs;
    const plan = isPlainRecord(taskMode?.plan) ? taskMode.plan : null;
    const route = resolveStrictDecompositionContinuationRoute({
        repoRoot,
        eventsRoot,
        taskEntries: inputs.taskEntries,
        taskId,
        cliPrefix,
        requirement: inputs.requirement,
        requiredReviewTypes: inputs.requiredReviewTypes,
        baseMissingArtifacts: missingArtifacts,
        basePresentArtifacts: presentArtifacts,
        effects,
        preflight: inputs.currentPreflight,
        preflightPath,
        currentCandidatePreflight: inputs.currentCandidatePreflight,
        plannedFiles: [...getTaskModePlannedChangedFiles(taskMode),
            ...(Array.isArray(plan?.scope_files) ? plan.scope_files.map(String) : [])],
        readFailedReviews: () => toStrictDecompositionFailedReviewState(guardRead),
        buildWipPreflightRefresh: (outputPath) => buildClassifyChangeInvocation({
            repoRoot, cliPrefix, taskId, taskMode, taskModePath, taskIntent: inputs.taskIntent,
            preflightCommandPath: outputPath, includePlannedScope: false,
            changedFiles: inputs.readWorkspaceSnapshot()?.changed_files
        })
    });
    const effectRoute = buildPendingNextStepEffectRoute(context, effects);
    if (effectRoute) {
        return effectRoute;
    }
    return route && {
        status: route.status,
        nextGate: route.nextGate,
        title: route.title,
        reason: route.reason,
        commands: route.commands,
        missingArtifacts: route.missingArtifacts ?? missingArtifacts,
        presentArtifacts: route.presentArtifacts ?? presentArtifacts,
        finalReport: route.finalReport
    };
}
