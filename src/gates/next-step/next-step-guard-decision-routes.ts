import type { ScopeBudgetGuardEvaluation } from '../../core/scope-budget-guard';
import type { ReviewCycleContinuationAssessment } from '../review-cycle/review-cycle-continuation';
import { buildCommand, formatNextStepInlineList, formatNextStepInlineValue } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepReviewCycleBlock, ReviewCycleGuardEvaluation } from './next-step-review-cycle-guard';
import type { SplitRequiredLatchResult } from './next-step-split-required-latch';
import { TASK_QUEUE_WRITE_RECOVERY } from './next-step-task-queue';

export interface NextStepGuardDecision {
    route: NextStepDecisionRoutePayload | null;
    warnings: string[];
}

type FormatArtifactPath = (artifactPath: string) => string;

function isLatchStatusSynced(latch: SplitRequiredLatchResult): boolean {
    return latch.status_sync.outcome === 'updated' || latch.status_sync.outcome === 'already_synced';
}

function describeFailedLatchSync(guardReason: string, latch: SplitRequiredLatchResult, formatArtifactPath: FormatArtifactPath): string {
    return `${guardReason}. The split-required latch artifact was materialized at ${formatNextStepInlineValue(formatArtifactPath(latch.artifact_path))}, ` +
        `but TASK.md status sync failed with outcome ${formatNextStepInlineValue(latch.status_sync.outcome)}. ` +
        `${latch.status_sync.error_message ? `${latch.status_sync.error_message} ` : ''}` +
        'Do not continue parent compile, review, task test validation, completion, or final closeout gates until TASK.md shows the split. ' +
        TASK_QUEUE_WRITE_RECOVERY;
}

export function resolveScopeBudgetGuardDecisionRoute(options: {
    evaluation: ScopeBudgetGuardEvaluation | null;
    guardReason: string | null;
    readSplitWait?: () => NextStepDecisionRoutePayload | null;
    materializeLatch: () => SplitRequiredLatchResult;
    formatArtifactPath: FormatArtifactPath;
    presentArtifacts: NextStepDecisionRoutePayload['presentArtifacts'];
}): NextStepGuardDecision {
    const evaluation = options.evaluation;
    if (!evaluation) {
        return { route: null, warnings: [] };
    }
    const warnings = evaluation.should_warn
        ? [
            `${evaluation.summary_line}. Continuation allowed until a blocking scope-budget threshold is exceeded.`
        ]
        : [];
    if (!evaluation.should_block) {
        return { route: null, warnings };
    }

    const guardReason = options.guardReason || evaluation.summary_line;
    const wait = options.readSplitWait?.();
    if (wait) return { warnings, route: wait };
    const latchResult = options.materializeLatch();
    if (!isLatchStatusSynced(latchResult)) {
        return {
            warnings,
            route: {
                status: 'BLOCKED',
                nextGate: 'task-status-sync',
                title: 'Split-required latch could not update TASK.md.',
                reason: describeFailedLatchSync(guardReason, latchResult, options.formatArtifactPath),
                commands: [],
                finalReport: null
            }
        };
    }

    return {
        warnings,
        route: {
            status: 'SPLIT_REQUIRED',
            nextGate: 'split-required-latch',
            title: 'Split-required latch is active.',
            reason:
                `${guardReason}. The gate moved this parent task to SPLIT_REQUIRED and materialized latch evidence at ` +
                `${formatNextStepInlineValue(options.formatArtifactPath(latchResult.artifact_path))}. ` +
                'Create and link child tasks before continuing; do not shrink or reshape the diff merely to bypass the guard. ' +
                'Ordinary classify, compile, review, task test validation, completion, and final closeout gates are suppressed for the parent while the latch is active.',
            commands: [],
            missingArtifacts: [],
            presentArtifacts: options.presentArtifacts,
            finalReport: null
        }
    };
}

export interface ReviewCycleGuardRouteOptions {
    evaluation: ReviewCycleGuardEvaluation | null;
    getPendingRequiredReviewTypes: () => string[];
    assessContinuation: (
        pendingRequiredReviewTypes: string[]
    ) => ReviewCycleContinuationAssessment;
    buildOperatorBlock: () => NextStepReviewCycleBlock;
    readSplitWait?: () => NextStepDecisionRoutePayload | null;
    materializeLatch: () => SplitRequiredLatchResult;
    materializeAutoSplitPrompt: (
        latchResult: SplitRequiredLatchResult
    ) => NextStepReviewCycleBlock['auto_split_prompt'];
    buildContinuationCommand: () => string;
    buildSplitDecisionCommand: () => string;
    formatArtifactPath: (artifactPath: string) => string;
    presentArtifacts: NextStepDecisionRoutePayload['presentArtifacts'];
    defaultMissingArtifacts: NextStepDecisionRoutePayload['missingArtifacts'];
    /** Side-effect-free preview of the operator reset that is the executable way out of damaged review history. */
    taskResetPreviewCommand?: string;
}

export function resolveReviewCycleGuardDecisionRoute(options: ReviewCycleGuardRouteOptions): NextStepGuardDecision {
    const evaluation = options.evaluation;
    if (!evaluation) {
        return { route: null, warnings: [] };
    }
    if (!evaluation.should_block) {
        const warnings = evaluation.active && evaluation.action === 'WARN_ONLY' && evaluation.violations.length > 0
            ? [`${evaluation.summary_line}. ${formatReviewCycleCounts(evaluation)}`]
            : [];
        return { route: null, warnings };
    }
    if (evaluation.violations.some(violation => violation.metric === 'timeline_integrity')) {
        return { warnings: [], route: buildDamagedReviewHistoryRoute(options, evaluation.summary_line) };
    }

    const continuation = options.assessContinuation(options.getPendingRequiredReviewTypes());
    if (continuation.status === 'ACTIVE') {
        return {
            route: null,
            warnings: [
                `${describeContinuation(continuation, options.formatArtifactPath)} ` +
                'This approval is task-scoped runtime evidence only and does not mutate workflow-config.json; raise_limits remains a permanent repo-local workflow-config change through workflow set.'
            ]
        };
    }
    const continuationAlreadyRecorded = continuation.status !== 'MISSING';
    const warnings = continuationAlreadyRecorded ? [describeContinuation(continuation, options.formatArtifactPath)] : [];
    const reviewCycleBlock = options.buildOperatorBlock();
    if (continuationAlreadyRecorded) withdrawContinuationChoice(reviewCycleBlock);

    const wait = reviewCycleBlock.auto_split_enabled && options.readSplitWait?.();
    if (wait) return { warnings, route: wait };
    const splitRequiredLatch = reviewCycleBlock.auto_split_enabled ? options.materializeLatch() : null;
    if (splitRequiredLatch) {
        // Complete the inspected effect plan even if status publication failed. The native callback
        // records the second effect as a no-op in that case; it must not publish a split prompt.
        const autoSplitPrompt = options.materializeAutoSplitPrompt(splitRequiredLatch);
        if (!isLatchStatusSynced(splitRequiredLatch)) {
            return {
                warnings,
                route: {
                    status: 'BLOCKED',
                    nextGate: 'task-status-sync',
                    title: 'Split-required latch could not update TASK.md.',
                    reason: describeFailedLatchSync(reviewCycleBlock.reason, splitRequiredLatch, options.formatArtifactPath),
                    commands: [],
                    reviewCycleBlock,
                    finalReport: null
                }
            };
        }
        reviewCycleBlock.auto_split_prompt = autoSplitPrompt;
    }

    return {
        warnings,
        route: {
            status: splitRequiredLatch ? 'SPLIT_REQUIRED' : 'BLOCKED',
            nextGate: splitRequiredLatch ? 'split-required-latch' : 'review-cycle-attempt-guard',
            title: splitRequiredLatch ? 'Split-required latch is active.' : 'Review cycle limit exceeded.',
            reason:
                `${reviewCycleBlock.reason}. ${formatReviewCycleCounts(evaluation)} ` +
                (splitRequiredLatch
                    ? `The gate moved this parent task to SPLIT_REQUIRED and materialized latch evidence at ${formatNextStepInlineValue(options.formatArtifactPath(splitRequiredLatch.artifact_path))}. Follow the auto-split prompt artifact and create linked child tasks before continuing child work.`
                    : continuationAlreadyRecorded
                        ? CONTINUATION_ALREADY_RECORDED
                        : 'The configured workflow guard blocks additional compile, review, or task test continuation until operator decision. allow_one_more_cycle records task-scoped one-shot runtime evidence only; raise_limits is a permanent repo-local workflow-config change through workflow set.'),
            commands: splitRequiredLatch ? [] : buildOperatorDecisionCommands(options, continuationAlreadyRecorded),
            reviewCycleBlock,
            missingArtifacts: splitRequiredLatch ? [] : options.defaultMissingArtifacts,
            presentArtifacts: options.presentArtifacts,
            finalReport: null
        }
    };
}

function formatReviewCycleCounts(evaluation: ReviewCycleGuardEvaluation): string {
    return `Counts: total_non_test_reviews=${evaluation.total_non_test_review_count}, ` +
        `failed_non_test_reviews=${evaluation.failed_non_test_review_count}, ` +
        `excluded_review_types=${formatNextStepInlineList(evaluation.excluded_review_types)}.`;
}

function describeContinuation(continuation: ReviewCycleContinuationAssessment, formatArtifactPath: FormatArtifactPath): string {
    return `Review cycle one-shot continuation ${continuation.status.toLowerCase()}: ${continuation.reason}. ` +
        `Artifact: ${formatNextStepInlineValue(formatArtifactPath(continuation.artifact_path))}.`;
}

/** Only the operator can restore the authenticated history or reset the task, so no split or continuation is offered. */
function buildDamagedReviewHistoryRoute(
    options: Pick<ReviewCycleGuardRouteOptions, 'buildOperatorBlock' | 'taskResetPreviewCommand' | 'defaultMissingArtifacts' | 'presentArtifacts'>,
    summary: string
): NextStepDecisionRoutePayload {
    const reviewCycleBlock = options.buildOperatorBlock();
    return {
        status: 'BLOCKED',
        nextGate: 'review-cycle-attempt-guard',
        title: 'Ask the operator to repair authenticated review history.',
        reason: summary,
        commands: options.taskResetPreviewCommand
            ? [buildCommand('Preview task reset after preserving evidence', options.taskResetPreviewCommand)] : [],
        reviewCycleBlock: { ...reviewCycleBlock, reason: summary, auto_split_enabled: false,
            operator_decision_required: true, wait_for_operator: true,
            choices: ['restore_authenticated_history', 'task_reset'],
            operator_choice_guidance: [summary] },
        missingArtifacts: options.defaultMissingArtifacts,
        presentArtifacts: options.presentArtifacts,
        finalReport: null
    };
}

const CONTINUATION_ALREADY_RECORDED = 'A one-shot continuation was already recorded for this task attempt; do not offer or accept another one. Continue by splitting/decomposing the task or choosing an explicit terminal/operator decision.';

function withdrawContinuationChoice(reviewCycleBlock: NextStepReviewCycleBlock): void {
    reviewCycleBlock.choices = reviewCycleBlock.choices.filter(
        (choice) => choice !== 'allow_one_more_cycle'
    );
    reviewCycleBlock.operator_choice_guidance = reviewCycleBlock.operator_choice_guidance
        .filter((guidance) => !guidance.startsWith('allow_one_more_cycle:'));
    reviewCycleBlock.operator_choice_guidance.push(`continuation_already_recorded: ${CONTINUATION_ALREADY_RECORDED}`);
}

function buildOperatorDecisionCommands(
    options: Pick<ReviewCycleGuardRouteOptions, 'buildContinuationCommand' | 'buildSplitDecisionCommand'>,
    continuationAlreadyRecorded: boolean
): NextStepDecisionRoutePayload['commands'] {
    return [
        ...(continuationAlreadyRecorded
            ? []
            : [buildCommand('Record one-shot review-cycle continuation', options.buildContinuationCommand())]),
        buildCommand('Record review-cycle split decision', options.buildSplitDecisionCommand())
    ];
}
