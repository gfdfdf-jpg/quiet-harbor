import * as path from 'node:path';
import { readReviewEvidenceOnlyRestartReadiness } from '../../../../gates/next-step/next-step-review-evidence-only-restart';
import { captureLostReviewHistorySnapshots } from '../../../../gates/review-attempts/review-history-integrity';
import {
    collectUnpassedRestartInvalidatedReviewTypes,
    describeReviewEvidenceOnlyRestartRepeats
} from '../../../../gates/review-remediation/review-evidence-only-restart-scope';
import { resolveAuthoritativeReviewRemediationDecision } from '../../../../gates/review-remediation/review-remediation-recovery-routing';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import { runCompileGateCommand, type CompileGateCommandOptions } from '../compile/compile-flow';
import { bindAuthoritativeRemediationDecisionToPreflight } from '../review-context/review-context-flow';
import type { RecoveryFlowPreflightPipelineOutput } from './recovery-flow-preflight-pipeline';
import { classifyReviewRemediationFix } from './recovery-flow-remediation';
import {
    collectRequiredRestartReviewTypes,
    ensureRestartStepPassed,
    requireRestartArtifactSha256
} from './recovery-flow-restart-evidence';
import { requireReadyAuthoritativeDecision, resolveRuntimeDecisionInputs } from './recovery-flow-runtime-decision';
import type { RestartReviewCycleCommandOptions } from './recovery-flow-types';
import { resolveRestartPreflight, type RestartPreflight } from './review-cycle-refreshed-preflight';
import {
    getTestRefactorOptions,
    type ConfirmedRemediationScope,
    type DetectedRemediationScope
} from './review-cycle-remediation-scope';
import { publishReviewCycleRestart } from './review-cycle-restart-publication';

export function buildReviewEvidenceOnlyRestartPlan(
    invalidatedReviewTypes: readonly string[],
    remediationReviewType: string,
    carriedReviewTypes: readonly string[] = []
): {
    launchRequiredReviewTypes: string[];
    pendingReviewTypes: string[];
    pendingReason: string;
    nextStep: string;
} {
    const normalizedInvalidatedReviewTypes = [...new Set(invalidatedReviewTypes
        .map((reviewType) => String(reviewType || '').trim().toLowerCase())
        .filter(Boolean))];
    const restartReviewTypes = normalizedInvalidatedReviewTypes.length > 0
        ? normalizedInvalidatedReviewTypes
        : [String(remediationReviewType || '').trim().toLowerCase()].filter(Boolean);
    const reviewLaneSummary = restartReviewTypes.join(', ');
    const affectedReviewType = String(remediationReviewType || '').trim().toLowerCase() || restartReviewTypes[0] || '';
    const carried = restartReviewTypes.filter((reviewType) => reviewType !== affectedReviewType
        && carriedReviewTypes.includes(reviewType));
    const repeats = describeReviewEvidenceOnlyRestartRepeats(affectedReviewType, {
        carriedReviewTypes: carried,
        dependentReviewTypes: restartReviewTypes.filter((reviewType) => reviewType !== affectedReviewType
            && !carried.includes(reviewType))
    });
    return {
        launchRequiredReviewTypes: [...restartReviewTypes],
        pendingReviewTypes: [...restartReviewTypes],
        pendingReason: `failed delegated reviewer evidence repeats ${repeats}`,
        nextStep: restartReviewTypes.length === 1
            ? `Rerun next-step to materialize preserved review evidence and prepare one fresh '${reviewLaneSummary}' reviewer launch.`
            : `Rerun next-step to materialize preserved review evidence and prepare fresh reviewer launches for invalidated lanes: ${reviewLaneSummary}.`
    };
}

interface ReviewEvidenceOnlyRestartInput {
    cycle: RecoveryFlowPreflightPipelineOutput;
    reviewType: string;
    reviewTriggerPolicy: DetectedRemediationScope['reviewTriggerPolicy'];
    remediation: ConfirmedRemediationScope;
    compileOptions: Pick<RestartReviewCycleCommandOptions, 'commandsPath' | 'outputFiltersPath' | 'failTailLines' | 'emitMetrics'>;
    /** Present when a lost review context reopens a passed review gate; repeats that check on current evidence. */
    reverifyClosedContextRecovery: (() => boolean) | null;
    startedAt: number;
}

/** Repeats the named review and what depends on it; no source changed, so no DELTA is measured. */
function decideReviewEvidenceOnlyRestart(
    { cycle, reviewType, reviewTriggerPolicy, remediation }: ReviewEvidenceOnlyRestartInput,
    preflight: RestartPreflight,
    requiredReviewTypes: readonly string[],
    carriedReviewTypes: readonly string[],
    preflightSha256: string
) {
    const { requiredReviews, reviewExecutionPolicyMode, reviewDependencyGraph } = preflight;
    const fixClassification = classifyReviewRemediationFix(
        remediation.scopeBoundary,
        requiredReviewTypes,
        reviewTriggerPolicy.test_path_regexes,
        preflight.context.preflight,
        {
            ...getTestRefactorOptions(reviewTriggerPolicy),
            reviewEvidenceOnly: true,
            remediationReviewType: reviewType,
            carriedInvalidatedReviewTypes: carriedReviewTypes,
            reviewDependencyGraph
        }
    );
    const decisionInputs = resolveRuntimeDecisionInputs({
        repoRoot: cycle.repoRoot,
        taskId: cycle.resolvedTaskId,
        remediationReviewType: reviewType,
        requiredReviewTypes,
        remediationFixClassification: fixClassification,
        profilePolicySnapshot: cycle.previousTaskMode.profile_policy_snapshot,
        currentChangedFiles: [],
        reviewTriggerPolicy,
        allowAuthenticatedDelta: false
    });
    const authoritativeDecision = bindAuthoritativeRemediationDecisionToPreflight(
        requireReadyAuthoritativeDecision(resolveAuthoritativeReviewRemediationDecision({
            ...decisionInputs,
            taskId: cycle.resolvedTaskId,
            requiredReviews,
            reviewExecutionPolicyMode,
            reviewDependencyGraph,
            carriedInvalidatedReviewTypes: carriedReviewTypes
        })),
        preflightSha256
    );
    return { fixClassification, classification: decisionInputs.classification, authoritativeDecision };
}

/** Repeats failed or lost reviewer evidence on the current preflight, without a source or preflight replay. */
export async function runReviewEvidenceOnlyRestart(
    input: ReviewEvidenceOnlyRestartInput
): Promise<{ outputLines: string[]; exitCode: number }> {
    const { cycle, reviewType, remediation, compileOptions } = input;
    const { repoRoot, resolvedTaskId: taskId, resolvedPreflightPath: preflightPath, previousTaskMode } = cycle;
    if (!reviewType) {
        throw new Error('review-evidence-only restart requires --review-type.');
    }
    const preflight = resolveRestartPreflight(preflightPath, cycle.previousPreflight, previousTaskMode);
    const requiredReviewTypes = collectRequiredRestartReviewTypes(preflight.requiredReviews);
    if (!requiredReviewTypes.includes(reviewType)) {
        throw new Error(
            `review-evidence-only restart review type '${reviewType}' is not required by the current preflight.`
        );
    }
    const compileEvidencePath = resolveDefaultReviewsPath(repoRoot, `${taskId}-compile-gate.json`);
    const reviewsRoot = path.dirname(compileEvidencePath);
    const restartReadiness = readReviewEvidenceOnlyRestartReadiness({
        repoRoot,
        reviewsRoot,
        eventsRoot: gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events')),
        taskId,
        reviewType,
        preflight: preflight.context.preflight,
        preflightPath,
        taskMode: previousTaskMode as unknown as Record<string, unknown>
    });
    if (!restartReadiness.ready) {
        throw new Error(`review-evidence-only restart is blocked: ${restartReadiness.reason}`);
    }
    // A passed review gate still protects against late review writes. For a verified lost context,
    // refresh compile under the existing rules before the narrow restart opens the review stage again.
    if (input.reverifyClosedContextRecovery) {
        if (!input.reverifyClosedContextRecovery()) throw new Error('The lost review-context recovery evidence changed. Rerun next-step.');
        const compile = await runCompileGateCommand({ repoRoot, taskId,
            taskModePath: cycle.resolvedTaskModePath || undefined, preflightPath,
            commandsPath: compileOptions.commandsPath, outputFiltersPath: compileOptions.outputFiltersPath,
            failTailLines: compileOptions.failTailLines, emitMetrics: compileOptions.emitMetrics } as CompileGateCommandOptions);
        ensureRestartStepPassed('compile-gate', compile);
    }
    const preflightSha256 = requireRestartArtifactSha256(preflightPath, 'preflight');
    const carriedReviewTypes = collectUnpassedRestartInvalidatedReviewTypes({ reviewsRoot, taskId, requiredReviewTypes });
    const { fixClassification, classification, authoritativeDecision } = decideReviewEvidenceOnlyRestart(
        input, preflight, requiredReviewTypes, carriedReviewTypes, preflightSha256);
    const { nextStep, ...lanePlan } = buildReviewEvidenceOnlyRestartPlan(
        authoritativeDecision.invalidated_review_types,
        reviewType,
        carriedReviewTypes
    );
    return publishReviewCycleRestart({
        cycle,
        preflight,
        previousPreflightSha256: preflightSha256,
        currentPreflightSha256: preflightSha256,
        detectionSource: 'review_evidence_only',
        scopeBoundary: { ...remediation.scopeBoundary, currentChangedFiles: [], expandedFiles: [],
            expandedNonTestFiles: [], allowedTestOnlyExpansionFiles: [] },
        fixClassification,
        classification,
        lanes: { ...lanePlan, authoritativeDecision, preparedResults: [], contextsRefreshStatus: 'deferred_to_navigator' },
        refreshPoints: {
            preflight: 'reused_current',
            postPreflightRulePack: 'reused_current',
            compile: input.reverifyClosedContextRecovery ? 'rerun_after_review_gate' : 'reused_current'
        },
        message: 'Delegated reviewer evidence-only cycle restarted without source or compile replay.',
        restartReason: 'failed_delegated_reviewer_evidence_only',
        nextStep,
        startedAt: input.startedAt,
        compileEvidencePath,
        lostReviewHistorySnapshots: captureLostReviewHistorySnapshots({ reviewsRoot, taskId, reviewType })
    });
}
