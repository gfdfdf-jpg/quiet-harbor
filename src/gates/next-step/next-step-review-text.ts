import { countNextStepWork } from '../../core/next-step-measurement';
import type {
    NextStepResult,
    NextStepReviewCycleBlock,
    NextStepReviewSummary
} from './';
import { formatNextStepInlineList, formatNextStepInlineValue } from './next-step-command-parts';

/** One per-review-type table of the review-cycle block: its heading and a line per type, or `none`. */
function formatReviewTypeTable<T>(
    heading: string,
    valuesByReviewType: Record<string, T>,
    visitName: string,
    describe: (value: T, reviewType: string) => string
): string[] {
    const entries = Object.entries(valuesByReviewType);
    if (entries.length === 0) return [heading, '  none'];
    return [heading, ...entries.map(([reviewType, value]) => {
        countNextStepWork(visitName);
        return `  ${formatNextStepInlineValue(reviewType)}: ${describe(value, reviewType)}`;
    })];
}

function describeReviewCounts(counts: NextStepReviewCycleBlock['counts_by_review_type'][string]): string {
    return `total=${counts.total}; passed=${counts.passed}; failed=${counts.failed}; pending=${counts.pending}`;
}

function formatReviewCycleTypeTables(block: NextStepReviewCycleBlock): string[] {
    return [
        ...formatReviewTypeTable('ReviewCycleCountsByType:', block.counts_by_review_type,
            'visit:next-step-command-formatters:event:212', describeReviewCounts),
        ...formatReviewTypeTable('ReviewCycleCurrentScopeCountsByType:', block.current_scope_counts_by_review_type,
            'visit:next-step-command-formatters:event:221', describeReviewCounts),
        ...formatReviewTypeTable('ReviewCycleFreshReuseByType:', block.fresh_reused_by_review_type,
            'visit:next-step-command-formatters:event:230', (counts) => `fresh=${counts.fresh}; reused=${counts.reused}`),
        ...formatReviewTypeTable('ReviewCycleTopScopeHashesByType:', block.top_scope_hashes_by_review_type,
            'visit:next-step-command-formatters:event:239', (scopeHashes, reviewType) => {
                const uniqueCount = block.scope_hash_count_by_review_type[reviewType] ?? scopeHashes.length;
                const topScopeHashes = scopeHashes
                    .map((entry) =>
                        `${entry.scope_hash}:total=${entry.total};failed=${entry.failed};passed=${entry.passed};pending=${entry.pending};fresh=${entry.fresh};reused=${entry.reused};current_scope=${entry.current_scope}`
                    )
                    .join(', ');
                return `unique=${uniqueCount}; top=${topScopeHashes || 'none'}`;
            })
    ];
}

/**
 * The operator-decision block of a review-cycle stop. The compact answer keeps every decision line; the
 * per-type counters and cumulative counts are printed only in the full text.
 */
export function formatReviewCycleBlockLines(block: NextStepReviewCycleBlock, detailed: boolean): string[] {
    const lines: string[] = [];
    lines.push(`OperatorDecisionRequired: ${block.operator_decision_required}`);
    lines.push(`ReviewCycleBlock: reason=${formatNextStepInlineValue(block.reason)}; auto_split_enabled=${block.auto_split_enabled}; wait_for_operator=${block.wait_for_operator}`);
    lines.push(
        `ReviewCycleCounts: total_non_test_reviews=${block.total_non_test_review_count}; ` +
        `failed_non_test_reviews=${block.failed_non_test_review_count}; ` +
        `excluded_review_types=${formatNextStepInlineList(block.excluded_review_types)}`
    );
    if (detailed) {
        lines.push(
            `ReviewCycleCumulativeCounts: total_non_test_reviews=${block.cumulative_total_non_test_review_count}; ` +
            `failed_non_test_reviews=${block.cumulative_failed_non_test_review_count}; ` +
            `fresh_non_test_reviews=${block.fresh_non_test_review_count}; ` +
            `reused_non_test_reviews=${block.reused_non_test_review_count}`
        );
        lines.push(
            `ReviewCycleCurrentScopeCounts: total_non_test_reviews=${block.current_scope_total_non_test_review_count}; ` +
            `failed_non_test_reviews=${block.current_scope_failed_non_test_review_count}`
        );
    }
    lines.push(
        `ReviewCycleLimits: max_total_non_test_reviews=${block.max_total_non_test_reviews}; ` +
        `max_failed_non_test_reviews=${block.max_failed_non_test_reviews}`
    );
    if (detailed) lines.push(...formatReviewCycleTypeTables(block));
    if (block.latest_failed_review) {
        const latest = block.latest_failed_review;
        const summary = latest.summary ? `; summary=${formatNextStepInlineValue(latest.summary)}` : '';
        const artifactPath = latest.review_artifact_path ? `; artifact=${formatNextStepInlineValue(latest.review_artifact_path)}` : '';
        lines.push(
            `LatestFailedReview: review_type=${formatNextStepInlineValue(latest.review_type)}; event=${formatNextStepInlineValue(latest.event_type)}; ` +
            `outcome=${formatNextStepInlineValue(latest.outcome || 'unknown')}; sequence=${latest.sequence}${artifactPath}${summary}`
        );
    } else {
        lines.push('LatestFailedReview: none');
    }
    if (detailed) {
        lines.push(`TestReviewExcluded: ${block.excluded_review_types.includes('test')}`);
    }
    lines.push(`OperatorChoices: ${block.choices.join(', ')}`);
    if (block.operator_choice_guidance.length > 0) {
        lines.push('OperatorChoiceGuidance:');
        for (const guidance of block.operator_choice_guidance) {
            lines.push(`  - ${guidance}`);
        }
    }
    if (block.auto_split_prompt) {
        lines.push(
            `AutoSplitPromptArtifact: path=${formatNextStepInlineValue(block.auto_split_prompt.artifact_path)}; ` +
            `sha256=${block.auto_split_prompt.artifact_sha256}; next_action=${block.auto_split_prompt.next_action}`
        );
        lines.push(`AutoSplitInstructions: ${block.auto_split_prompt.instructions.join(', ')}`);
        lines.push(`AutoSplitConstraints: ${block.auto_split_prompt.constraints.join(', ')}`);
    }
    return lines;
}

/** The compact operator-decision lines of a review-cycle stop; empty when no operator decision is pending. */
export function formatNextStepOperatorDecisionLines(result: Pick<NextStepResult, 'review_cycle_block'>): string[] {
    return result.review_cycle_block ? formatReviewCycleBlockLines(result.review_cycle_block, false) : [];
}

/** RequiredReviews and the launch batch, blocked lanes and failed or next review the agent acts on. */
export function formatReviewNavigationLines(review: NextStepReviewSummary, includeDocReviewSkips: boolean): string[] {
    const lines: string[] = [];
    if (review.required_reviews.length > 0) {
        lines.push(`RequiredReviews: ${review.required_reviews.join(', ')}`);
    } else {
        lines.push('RequiredReviews: none');
    }
    if (review.launchable_review_types.length > 0) {
        lines.push(`ReviewLaunchableBatch: ${review.launchable_review_types.join(', ')}`);
    }
    if (review.blocked_review_lanes.length > 0) {
        const blockedLanes = review.blocked_review_lanes
            .map((lane) => `${lane.review_type} blocked by ${lane.blocked_by.join(', ') || 'unknown'}`)
            .join('; ');
        lines.push(`BlockedReviewLanes: ${blockedLanes}`);
    }
    if (review.failed_review_type) {
        lines.push(`ReviewFailedCurrent: ${review.failed_review_type}`);
    }
    if (includeDocReviewSkips && review.ordinary_doc_review_skips.length > 0 && review.required_reviews.length === 0) {
        const skipped = review.ordinary_doc_review_skips
            .map((entry) => `${entry.path} (matched ${entry.pattern})`)
            .join('; ');
        lines.push(`OrdinaryDocReviewSkips: ${skipped}`);
    }
    if (review.next_review_type) {
        lines.push(`NextReview: ${review.next_review_type}`);
    }
    if (review.blocked_review_dependencies.length > 0) {
        lines.push(`ReviewBlockedBy: ${review.blocked_review_dependencies.join(', ')}`);
        lines.push(`BlockedReviewerLaunches: do not prepare or launch '${review.next_review_type}' until current-cycle ${review.blocked_review_dependencies.join(', ')} review artifacts and receipts pass.`);
    }
    return lines;
}

/** The configured launch order and the finding policy behind the review verdicts. */
export function formatReviewPolicyLines(review: NextStepReviewSummary): string[] {
    const findingPolicyActions = review.review_finding_policy_actions;
    return [
        `ReviewExecutionOrder: ${review.review_execution_policy_mode} (${review.review_execution_policy_source})`,
        `FindingPolicy: ${review.review_finding_policy_id} (${review.review_finding_policy_source}); `
            + `critical=${findingPolicyActions.critical}; high=${findingPolicyActions.high}; `
            + `medium=${findingPolicyActions.medium}; low=${findingPolicyActions.low}; `
            + `residual_risk=${findingPolicyActions.residual_risk}`
            + (findingPolicyActions.fix_all_on_blocking ? '; fix_all_on_blocking=true' : '')
            + (findingPolicyActions.try_follow_up_delta ? '; try_follow_up_delta=true' : '')
    ];
}
