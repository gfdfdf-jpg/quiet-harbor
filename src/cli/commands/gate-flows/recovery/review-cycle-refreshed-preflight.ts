import * as path from 'node:path';
import { resolveCompiledReviewDependencyGraphFromPreflight } from '../../../../core/review-dependency-graph';
import { getReviewExecutionPreparationBatches, resolveReviewExecutionPolicyModeFromPreflight } from '../../../../core/review-execution-policy';
import { readTaskWorkspaceSnapshot } from '../../../../gates/workspace/task-workspace-scope';
import { getPreflightContext } from '../../../../gates/compile/compile-gate';
import { readPostPreflightRulePackReadiness } from '../../../../gates/next-step/next-step-preflight-recovery';
import { collectUnpassedRestartInvalidatedReviewTypes } from '../../../../gates/review-remediation/review-evidence-only-restart-scope';
import {
    resolveAuthoritativeReviewRemediationDecision,
    type ResolveAuthoritativeReviewRemediationDecisionOptions
} from '../../../../gates/review-remediation/review-remediation-recovery-routing';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import { runClassifyChangeCommand } from '../compile/compile-flow';
import { bindAuthoritativeRemediationDecisionToPreflight } from '../review-context/review-context-flow';
import { runLoadRulePackCommand } from '../task-mode/task-mode-flow';
import type { RecoveryFlowPreflightPipelineOutput } from './recovery-flow-preflight-pipeline';
import { classifyReviewRemediationFix, resolveReviewRemediationClassifyChangedFiles } from './recovery-flow-remediation';
import { getEffectiveDepthFromPreflight, normalizeRuleFileList } from './recovery-flow-replay-scope';
import { ensureRestartStepPassed, requireRestartArtifactSha256 } from './recovery-flow-restart-evidence';
import { requireReadyAuthoritativeDecision, resolveRuntimeDecisionInputs, type RuntimeDecisionOptions } from './recovery-flow-runtime-decision';
import { normalizeChangedFiles } from './recovery-flow-shared';
import type { ResolvedReplayScope, ReviewRemediationFixClassification } from './recovery-flow-types';
import { getTestRefactorOptions, type ConfirmedRemediationScope, type DetectedRemediationScope } from './review-cycle-remediation-scope';

/** The review the fix is measured from and the task inputs both measurements of one restart share. */
export type RestartFixMeasurement = Pick<RuntimeDecisionOptions, 'repoRoot' | 'taskId' | 'remediationReviewType'
    | 'profilePolicySnapshot' | 'authenticatedTaskCriteria' | 'currentTaskCriteria' | 'currentTaskIntent'>
    & Pick<DetectedRemediationScope, 'reviewTriggerPolicy'>;

/** A preflight with the review plan it binds. */
export interface RestartPreflight {
    path: string;
    context: ReturnType<typeof getPreflightContext>;
    requiredReviews: Record<string, boolean>;
    effectiveDepth: number;
    reviewExecutionPolicyMode: ReturnType<typeof resolveReviewExecutionPolicyModeFromPreflight>;
    reviewDependencyGraph: ReturnType<typeof resolveCompiledReviewDependencyGraphFromPreflight>;
}

export interface ReviewRestartDecision {
    requiredReviewBatches: string[][];
    fixClassification: ReviewRemediationFixClassification;
    /** Everything the final decision needs except the reuse receipts that lane preparation collects. */
    decisionOptions: ResolveAuthoritativeReviewRemediationDecisionOptions;
    preliminaryDecision: ReturnType<typeof bindAuthoritativeRemediationDecisionToPreflight>;
    preflightSha256: string;
    fullReviewScope: string[];
}

/** Classifies the fixed workspace, requiring the previous reviews and those the fix since the origin review needs in FULL. */
export function classifyRestartPreflight(input: {
    cycle: RecoveryFlowPreflightPipelineOutput;
    measurement: RestartFixMeasurement;
    previousRequiredReviewTypes: readonly string[];
    remediation: ConfirmedRemediationScope;
    replayScope: ResolvedReplayScope;
    outputPath: string;
    taskIntent: string;
    /** False after a review gate pass: that restart reopens the cycle and binds no origin review. */
    mayBindOriginReview: boolean;
    emitMetrics: unknown;
}): ReturnType<typeof runClassifyChangeCommand> {
    const { cycle, measurement, previousRequiredReviewTypes, remediation, replayScope } = input;
    const { classification } = resolveRuntimeDecisionInputs({
        ...measurement,
        requiredReviewTypes: previousRequiredReviewTypes,
        remediationFixClassification: remediation.fixClassification,
        currentChangedFiles: remediation.scopeBoundary.currentChangedFiles,
        allowAuthenticatedDelta: true,
        preflightPayload: cycle.previousPreflight.preflight,
        preflightPath: cycle.resolvedPreflightPath
    });
    const originReviewType = measurement.remediationReviewType;
    const fullReviewTypes = classification.source === 'delta'
        ? classification.delta.mode_policy_assessment?.full_review_types ?? [] : [];
    return runClassifyChangeCommand({
        repoRoot: cycle.repoRoot,
        taskId: cycle.resolvedTaskId,
        taskModePath: cycle.resolvedTaskModePath || undefined,
        outputPath: input.outputPath,
        taskIntent: input.taskIntent,
        remediationRequiredReviewTypes: [...new Set([...previousRequiredReviewTypes, ...fullReviewTypes])],
        reviewRestartOrigin: input.mayBindOriginReview && originReviewType && classification.source === 'delta'
            ? { reviewType: originReviewType, taskModeSha256: requireRestartArtifactSha256(cycle.resolvedTaskModePath, 'task-mode') }
            : undefined,
        changedFiles: resolveReviewRemediationClassifyChangedFiles(
            replayScope,
            remediation.scopeBoundary,
            remediation.ignoredTargets.allowedBoundaryFiles
        ),
        useStaged: replayScope.useStaged,
        includeUntracked: replayScope.includeUntracked,
        emitMetrics: input.emitMetrics
    });
}

export function resolveRestartPreflight(
    preflightPath: string,
    context: RestartPreflight['context'],
    taskMode: RecoveryFlowPreflightPipelineOutput['previousTaskMode']
): RestartPreflight {
    const reviewExecutionPolicyMode = resolveReviewExecutionPolicyModeFromPreflight(context.preflight);
    return {
        path: preflightPath,
        context,
        requiredReviews: context.preflight.required_reviews as Record<string, boolean>,
        effectiveDepth: getEffectiveDepthFromPreflight(taskMode, context),
        reviewExecutionPolicyMode,
        reviewDependencyGraph: resolveCompiledReviewDependencyGraphFromPreflight(context.preflight, reviewExecutionPolicyMode)
    };
}

/** Returns whether the rules bound to the refreshed preflight were already current; otherwise loads them. */
export function ensureRestartPostPreflightRules(
    cycle: RecoveryFlowPreflightPipelineOutput,
    refreshed: RestartPreflight,
    boundRulePack: boolean | undefined,
    emitMetrics: unknown
): boolean {
    const rules = readPostPreflightRulePackReadiness(cycle.repoRoot, cycle.resolvedTaskId, refreshed.path,
        '', cycle.resolvedTaskModePath || '');
    if (!rules.ready) {
        if (boundRulePack) throw new Error(rules.reason);
        ensureRestartStepPassed('load-rule-pack (POST_PREFLIGHT)', runLoadRulePackCommand({
            repoRoot: cycle.repoRoot,
            taskId: cycle.resolvedTaskId,
            taskModePath: cycle.resolvedTaskModePath || undefined,
            stage: 'POST_PREFLIGHT',
            preflightPath: refreshed.path,
            loadedRuleFiles: normalizeRuleFileList(refreshed.requiredReviews, refreshed.effectiveDepth),
            emitMetrics
        }));
    }
    return rules.ready;
}

/** Measures the compiled fix on the refreshed preflight and decides each required review before any reuse is proven. */
export function decideReviewRestart(
    measurement: RestartFixMeasurement,
    remediation: ConfirmedRemediationScope,
    replayScope: ResolvedReplayScope,
    refreshed: RestartPreflight
): ReviewRestartDecision {
    const { repoRoot, taskId, reviewTriggerPolicy } = measurement;
    const { context, requiredReviews, reviewExecutionPolicyMode, reviewDependencyGraph } = refreshed;
    const workspaceSnapshot = readTaskWorkspaceSnapshot(
        repoRoot, taskId,
        String(context.detection_source || replayScope.detectionSource),
        replayScope.includeUntracked ?? !replayScope.useStaged,
        normalizeChangedFiles(context.changed_files as unknown[])
    ) as Record<string, unknown>;
    const requiredReviewBatches = getReviewExecutionPreparationBatches(
        requiredReviews,
        reviewExecutionPolicyMode,
        reviewDependencyGraph
    );
    const requiredReviewTypes = requiredReviewBatches.flat();
    // This restart measures only its own fix; a review an earlier restart reopened stays owed until it passes.
    const carriedInvalidatedReviewTypes = collectUnpassedRestartInvalidatedReviewTypes({
        reviewsRoot: path.dirname(resolveDefaultReviewsPath(repoRoot, `${taskId}-compile-gate.json`)),
        taskId,
        requiredReviewTypes
    });
    const fixClassification = classifyReviewRemediationFix(
        remediation.scopeBoundary,
        requiredReviewTypes,
        reviewTriggerPolicy.test_path_regexes,
        context.preflight,
        {
            ...getTestRefactorOptions(reviewTriggerPolicy),
            changedFileStats: workspaceSnapshot.changed_file_stats,
            reviewDependencyGraph
        }
    );
    const fullReviewScope = normalizeChangedFiles(context.changed_files as unknown[]);
    const decisionOptions: ResolveAuthoritativeReviewRemediationDecisionOptions = {
        ...resolveRuntimeDecisionInputs({
            ...measurement,
            requiredReviewTypes,
            remediationFixClassification: fixClassification,
            currentChangedFiles: fullReviewScope,
            allowAuthenticatedDelta: true,
            preflightPayload: context.preflight,
            preflightPath: refreshed.path,
            carriedInvalidatedReviewTypes
        }),
        taskId,
        requiredReviews,
        reviewExecutionPolicyMode,
        reviewDependencyGraph,
        carriedInvalidatedReviewTypes
    };
    const unboundDecision = requireReadyAuthoritativeDecision(resolveAuthoritativeReviewRemediationDecision(decisionOptions));
    const preflightSha256 = requireRestartArtifactSha256(refreshed.path, 'refreshed-preflight');
    return {
        requiredReviewBatches,
        fixClassification,
        decisionOptions,
        preliminaryDecision: bindAuthoritativeRemediationDecisionToPreflight(unboundDecision, preflightSha256),
        preflightSha256,
        fullReviewScope
    };
}
