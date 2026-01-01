import * as gateHelpers from '../../../../gates/shared/helpers';
import { buildOperatorNextActionBlock } from '../../../../gates/shared/operator-action-output';
import { describePendingReason } from './review-cycle-dependency-block';

interface PreparedReviewContextSummary {
    reviewType: string;
    outputPath: string;
    ruleContextArtifactPath: string;
}

export function formatReviewTypeList(reviewTypes: readonly string[]): string {
    return reviewTypes.length > 0 ? reviewTypes.join(', ') : 'none';
}

function formatPreflightSummaryValue(value: unknown): string {
    const text = String(value || '').trim();
    return text.length > 0 ? text : 'unknown';
}

function buildPreflightSummaryLine(input: {
    mode: unknown;
    scopeCategory: unknown;
    changedFilesCount: number;
    requiredReviewTypes: readonly string[];
}): string {
    return (
        `PreflightSummary: mode=${formatPreflightSummaryValue(input.mode)}; `
        + `scope_category=${formatPreflightSummaryValue(input.scopeCategory)}; `
        + `changed_files=${input.changedFilesCount}; `
        + `required_reviews=${formatReviewTypeList(input.requiredReviewTypes)} `
        + '(full detail: see PreflightPath)'
    );
}

export function buildCoherentCycleRestartedOutput(input: {
    taskId: string;
    navigatorCommand: string;
    taskModePath: string;
    preflightPath: string;
    restartArtifactPath: string;
    /** Files added to the task before they exist; the restart then ran no compile. */
    awaitedFiles: readonly string[];
    detectionSource: string;
    plannedChangedFilesCount: number;
    changedFilesCount: unknown;
    preflightMode: unknown;
    preflightScopeCategory: unknown;
    preflightChangedFilesCount: number;
    preflightRequiredReviewTypes: readonly string[];
}): string[] {
    const awaited = input.awaitedFiles.join(', ');
    return [
        ...buildOperatorNextActionBlock({
            status: 'PASSED',
            gate: 'next-step',
            action: awaited ? 'Create the added files and finish the change, then run the navigator.'
                : 'Rerun the navigator for the refreshed coherent cycle.',
            reason: awaited ? 'The added files belong to the task now. They do not exist yet, so nothing was compiled.'
                : 'Coherent cycle restarted and compile evidence refreshed.',
            command: input.navigatorCommand,
            detailsPath: input.restartArtifactPath
        }),
        '',
        'COHERENT_CYCLE_RESTARTED',
        `TaskId: ${input.taskId}`,
        `TaskModePath: ${gateHelpers.normalizePath(input.taskModePath)}`,
        `PreflightPath: ${gateHelpers.normalizePath(input.preflightPath)}`,
        `DetectionSource: ${input.detectionSource}`,
        `PlannedChangedFilesCount: ${input.plannedChangedFilesCount}`,
        `ChangedFilesCount: ${input.changedFilesCount}`,
        awaited ? `NextStep: create ${awaited}. The compile gate runs once after that.`
            : 'NextStep: materialize review artifacts for the new compile cycle, then rerun required-reviews-check, doc-impact-gate, and completion-gate.',
        buildPreflightSummaryLine({
            mode: input.preflightMode,
            scopeCategory: input.preflightScopeCategory,
            changedFilesCount: input.preflightChangedFilesCount,
            requiredReviewTypes: input.preflightRequiredReviewTypes
        })
    ];
}

export function buildReviewCycleRestartedOutput(input: {
    taskId: string;
    navigatorCommand: string;
    preflightPath: string;
    remediationArtifactPath: string;
    restartArtifactPath: string;
    detectionSource: string;
    remediationCategory: string;
    invalidatedReviewTypes: readonly string[];
    preservedReviewTypes: readonly string[];
    notRunYetReviewTypes?: readonly string[];
    scopeBoundaryStatus: string;
    previousFilesCount: number;
    currentFilesCount: number;
    expandedNonTestFiles: readonly string[];
    reviewContextsRefreshStatus: string;
    effectiveDepth: number;
    reviewExecutionPolicyMode: string;
    preparedResults: readonly PreparedReviewContextSummary[];
    launchRequiredReviewTypes: readonly string[];
    reusedReviewTypes: readonly string[];
    pendingReviewTypes: readonly string[];
    pendingReason: string | null;
    nextStep: string;
    preflightMode: unknown;
    preflightScopeCategory: unknown;
    preflightChangedFilesCount: number;
    preflightRequiredReviewTypes: readonly string[];
    refreshPoints?: {
        preflight: string;
        postPreflightRulePack: string;
        compile: string;
    };
}): string[] {
    const refreshPoints = input.refreshPoints || {
        preflight: 'refreshed',
        postPreflightRulePack: 'reloaded',
        compile: 'rerun'
    };
    return [
        ...buildOperatorNextActionBlock({
            status: 'PASSED',
            gate: 'next-step',
            action: input.nextStep,
            reason: `Review remediation cycle restarted; launch/reuse plan: ${formatReviewTypeList(input.launchRequiredReviewTypes)} required, ${formatReviewTypeList(input.reusedReviewTypes)} reused.`,
            command: input.navigatorCommand,
            detailsPath: input.restartArtifactPath
        }),
        '',
        'REVIEW_CYCLE_RESTARTED',
        `TaskId: ${input.taskId}`,
        `PreflightPath: ${gateHelpers.normalizePath(input.preflightPath)}`,
        `ReviewRemediationCycleArtifact: ${gateHelpers.normalizePath(input.remediationArtifactPath)}`,
        `DetectionSource: ${input.detectionSource}`,
        `RemediationFixClassification: ${input.remediationCategory}; invalidated_review_types=${formatReviewTypeList(input.invalidatedReviewTypes)}; preserved_review_types=${formatReviewTypeList(input.preservedReviewTypes)}${input.notRunYetReviewTypes?.length
            ? `; not_run_yet_review_types=${formatReviewTypeList(input.notRunYetReviewTypes)}` : ''}`,
        `ScopeBoundary: ${input.scopeBoundaryStatus}; previous=${input.previousFilesCount}; current=${input.currentFilesCount}; expanded_non_test=${formatReviewTypeList(input.expandedNonTestFiles)}`,
        `RefreshPoints: preflight=${refreshPoints.preflight}; post_preflight_rule_pack=${refreshPoints.postPreflightRulePack}; compile=${refreshPoints.compile}; review_contexts=${input.reviewContextsRefreshStatus}`,
        `ReuseBoundaries: non_test_changes_must_stay_within_previous_preflight_scope; test_only_expansion_allowed; expanded_non_test_files_block_reuse`,
        `EffectiveDepth: ${input.effectiveDepth}`,
        `ReviewExecutionPolicy: ${input.reviewExecutionPolicyMode}`,
        `PreparedReviewTypes: ${formatReviewTypeList(input.preparedResults.map((result) => result.reviewType))}`,
        `LaunchRequiredReviewTypes: ${formatReviewTypeList(input.launchRequiredReviewTypes)}`,
        `ReusedReviewTypes: ${formatReviewTypeList(input.reusedReviewTypes)}`,
        ...input.preparedResults.flatMap((result) => ([
            `PreparedReviewContext[${result.reviewType}]: ${gateHelpers.normalizePath(result.outputPath)}`,
            `RuleContextArtifact[${result.reviewType}]: ${gateHelpers.normalizePath(result.ruleContextArtifactPath)}`
        ])),
        ...(input.pendingReviewTypes.length > 0
            ? [
                `PendingReviewTypes: ${formatReviewTypeList(input.pendingReviewTypes)}`,
                `PendingReason: ${describePendingReason(input.pendingReason)}`
            ]
            : []),
        `NextStep: ${input.nextStep}`,
        buildPreflightSummaryLine({
            mode: input.preflightMode,
            scopeCategory: input.preflightScopeCategory,
            changedFilesCount: input.preflightChangedFilesCount,
            requiredReviewTypes: input.preflightRequiredReviewTypes
        })
    ];
}
