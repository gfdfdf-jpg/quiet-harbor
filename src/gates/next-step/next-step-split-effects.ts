import * as path from 'node:path';
import type { ScopeBudgetGuardEvaluation } from '../../core/scope-budget-guard';
import { normalizePath } from '../shared/helpers';
import type { NextStepEffectController } from './next-step-effects';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import {
    buildReviewCycleOperatorBlock, materializeReviewCycleAutoSplitPrompt,
    type NextStepReviewCycleAutoSplitPrompt, type NextStepReviewCycleLatestFailedReview, type ReviewCycleGuardEvaluation
} from './next-step-review-cycle-guard';
import {
    materializeSplitRequiredLatch, resolveSplitRequiredArtifactPath, sanitizeScopeBudgetGuardSummary,
    type SplitRequiredGuardKind, type SplitRequiredLatchResult
} from './next-step-split-required-latch';

/** Plans or executes a split latch. The guard reason is built only when the effect executes. */
function runSplitRequiredLatchEffect(
    effects: NextStepEffectController,
    context: NextStepResolutionContext,
    definition: {
        kind: string;
        summary: string;
        guardKind: SplitRequiredGuardKind;
        rawGuardSummary: string;
        guardDetails: Record<string, unknown>;
        buildGuardReason: () => string;
    }
): SplitRequiredLatchResult {
    const { repoRoot, eventsRoot, reviewsRoot, taskId, preflightPath, preflightSha256 } = context;
    const { guardKind, rawGuardSummary, guardDetails } = definition;
    return effects.run({
        kind: definition.kind,
        summary: definition.summary,
        input: {
            task_id: taskId,
            preflight_sha256: preflightSha256,
            guard_details: guardDetails
        },
        preview: () => ({
            artifact_path: resolveSplitRequiredArtifactPath(reviewsRoot, taskId),
            artifact_sha256: '<planned>',
            status_sync: { outcome: 'updated', error_message: null },
            status_event_recorded: true,
            latch_event_recorded: true,
            wip_capture: null
        } as SplitRequiredLatchResult),
        execute: () => materializeSplitRequiredLatch({
            repoRoot,
            eventsRoot,
            reviewsRoot,
            taskId,
            guardKind,
            guardReason: definition.buildGuardReason(),
            rawGuardSummary,
            preflightPath,
            guardDetails
        })
    });
}

export function runScopeBudgetSplitLatchEffect(
    effects: NextStepEffectController,
    context: NextStepResolutionContext,
    evaluation: ScopeBudgetGuardEvaluation
): SplitRequiredLatchResult {
    return runSplitRequiredLatchEffect(effects, context, {
        kind: 'materialize-scope-budget-split-latch',
        summary: `Materialize the scope-budget split latch for ${context.taskId}`,
        guardKind: 'scope_budget',
        rawGuardSummary: evaluation.summary_line,
        guardDetails: {
            action: evaluation.action,
            profile_name: evaluation.profile_name,
            violations: evaluation.violations.map((violation) => ({
                metric: violation.metric,
                actual: violation.actual,
                limit: violation.limit,
                warning_limit: violation.warning_limit,
                blocking_limit: violation.blocking_limit,
                severity: violation.severity
            }))
        },
        buildGuardReason: () => sanitizeScopeBudgetGuardSummary(evaluation)
    });
}

/** Plans or executes the review-cycle latch. The operator reason is built only on execution. */
export function runReviewCycleSplitLatchEffect(
    effects: NextStepEffectController,
    context: NextStepResolutionContext,
    evaluation: ReviewCycleGuardEvaluation,
    latestFailedReview: NextStepReviewCycleLatestFailedReview | null
): SplitRequiredLatchResult {
    const diagnostics = evaluation.attempt_diagnostics;
    return runSplitRequiredLatchEffect(effects, context, {
        kind: 'materialize-review-cycle-split-latch',
        summary: `Materialize the review-cycle split latch for ${context.taskId}`,
        guardKind: 'review_cycle',
        rawGuardSummary: evaluation.summary_line,
        guardDetails: {
            action: evaluation.action,
            total_non_test_review_count: evaluation.total_non_test_review_count,
            failed_non_test_review_count: evaluation.failed_non_test_review_count,
            cumulative_total_non_test_review_count: diagnostics.cumulative_total_non_test_review_count,
            cumulative_failed_non_test_review_count: diagnostics.cumulative_failed_non_test_review_count,
            current_scope_total_non_test_review_count: evaluation.current_scope_total_non_test_review_count,
            current_scope_failed_non_test_review_count: evaluation.current_scope_failed_non_test_review_count,
            current_scope_counts_by_review_type: evaluation.current_scope_counts_by_review_type,
            fresh_non_test_review_count: diagnostics.fresh_non_test_review_count,
            reused_non_test_review_count: diagnostics.reused_non_test_review_count,
            fresh_reused_by_review_type: diagnostics.fresh_reused_by_review_type,
            scope_hash_count_by_review_type: diagnostics.scope_hash_count_by_review_type,
            top_scope_hashes_by_review_type: diagnostics.top_scope_hashes_by_review_type,
            excluded_review_types: evaluation.excluded_review_types,
            violations: evaluation.violations.map(({ metric, actual, limit }) => ({ metric, actual, limit }))
        },
        buildGuardReason: () => buildReviewCycleOperatorBlock(evaluation, latestFailedReview, context).reason
    });
}

/** Plans or executes the auto-split prompt. A failed latch status sync publishes no prompt. */
export function runReviewCycleAutoSplitPromptEffect(
    effects: NextStepEffectController,
    context: NextStepResolutionContext,
    options: {
        evaluation: ReviewCycleGuardEvaluation;
        latestFailedReview: NextStepReviewCycleLatestFailedReview | null;
        latchResult: SplitRequiredLatchResult;
        fullSuiteCommand: string;
    }
): NextStepReviewCycleAutoSplitPrompt | null {
    const { repoRoot, reviewsRoot, taskId, cliPrefix } = context;
    return effects.run<NextStepReviewCycleAutoSplitPrompt | null>({
        kind: 'materialize-review-cycle-auto-split-prompt',
        summary: `Materialize the review-cycle auto-split prompt for ${taskId}`,
        input: {
            task_id: taskId,
            preflight_sha256: context.preflightSha256,
            evaluation_summary: options.evaluation.summary_line,
            latest_failed_review: options.latestFailedReview,
            cli_prefix: cliPrefix,
            full_suite_command: options.fullSuiteCommand
        },
        preview: () => ({
            kind: 'review_cycle_auto_split_prompt',
            artifact_path: normalizePath(path.join('garda-agent-orchestrator', 'runtime', 'reviews',
                `${taskId}-review-cycle-auto-split-prompt.md`)),
            artifact_sha256: '<planned>'
        } as NextStepReviewCycleAutoSplitPrompt),
        execute: () => ['updated', 'already_synced'].includes(options.latchResult.status_sync.outcome)
            ? materializeReviewCycleAutoSplitPrompt({ ...options, repoRoot, reviewsRoot, taskId, cliPrefix })
            : null
    });
}
