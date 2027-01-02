import type { ReviewRemediationScopeBoundary } from '../../../../gates/review-remediation/review-remediation-scope-boundary';
export type { ReviewRemediationScopeBoundary } from '../../../../gates/review-remediation/review-remediation-scope-boundary';

export interface RestartCoherentCycleCommandOptions {
    canLaunchSubagents?: string;
    resumePendingScope?: string;
    allowPlanDrift?: unknown;
    allowPlanDriftReason?: string;
    repoRoot?: string;
    taskId?: unknown;
    taskModePath?: string;
    preflightPath?: string;
    preflightOutputPath?: string;
    changedFiles?: unknown;
    plannedChangedFiles?: string[];
    includeUntracked?: unknown;
    useStaged?: boolean;
    taskIntent?: unknown;
    commandsPath?: string;
    outputFiltersPath?: string;
    failTailLines?: unknown;
    emitMetrics?: unknown;
    operatorConfirmed?: unknown;
    operatorConfirmedAtUtc?: unknown;
    /** The user's approval of a new review cycle after a write past REVIEW_GATE_PASSED. Never forwarded to task-mode entry. */
    reviewRestartApproved?: unknown;
    reviewRestartApprovedAtUtc?: unknown;
}

export interface RestartReviewCycleCommandOptions {
    canLaunchSubagents?: string;
    allowPlanDrift?: unknown;
    allowPlanDriftReason?: string;
    repoRoot?: string;
    taskId?: unknown;
    taskModePath?: string;
    preflightPath?: string;
    preflightOutputPath?: string;
    changedFiles?: unknown;
    includeUntracked?: unknown;
    useStaged?: boolean;
    taskIntent?: unknown;
    reviewType?: unknown;
    tryFollowUpDelta?: boolean;
    reviewEvidenceOnly?: unknown;
    /** The user's approval of a new review cycle after a write past REVIEW_GATE_PASSED. */
    reviewRestartApproved?: unknown;
    reviewRestartApprovedAtUtc?: unknown;
    commandsPath?: string;
    outputFiltersPath?: string;
    failTailLines?: unknown;
    emitMetrics?: unknown;
}

export interface ResolvedReplayScope {
    explicitStagedReplay?: boolean;
    plannedChangedFiles: string[];
    changedFiles?: string[];
    useStaged?: boolean;
    includeUntracked?: boolean;
    detectionSource: string;
}

export type ReviewRemediationSemanticCategory =
    | 'review_evidence_only'
    | 'test_coverage_only'
    | 'runtime_behavior'
    | 'unknown';

export type ReviewRemediationScopeCategory =
    | 'previous_scope_only'
    | 'test_only_expansion'
    | 'expanded_non_test_blocked';

export interface ReviewRemediationFixClassification {
    status: 'CLASSIFIED';
    category: ReviewRemediationSemanticCategory;
    scope_category: ReviewRemediationScopeCategory;
    rationale: string;
    reason: string;
    affected_file_groups: Record<string, string[]>;
    evidence: {
        scope_boundary_status: ReviewRemediationScopeBoundary['status'];
        matched_signals: string[];
        semantic_changed_files: string[];
        semantic_scope_source: 'expanded_files' | 'current_changed_files';
        test_refactor_trigger_reason: string | null;
        test_refactor_trigger_files: string[];
        test_refactor_changed_lines_threshold: number;
        test_refactor_changed_lines_total: number | null;
    };
    review_reuse_decision_order: 'classification_before_reuse';
    non_test_review_reuse_candidate: boolean;
    test_review_reuse_candidate: boolean;
    blocked_before_reuse: boolean;
    invalidated_review_types: string[];
    preserved_review_types: string[];
}
