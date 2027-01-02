import type { DeclaredTestRoleRefresh } from '../../core/declared-test-role-refresh';
import type { ReviewCapabilities } from '../../core/review-capabilities';
import type {
    BudgetForecast,
    DepthEscalationRecord,
    RiskAwareDepthResult
} from '../../gate-runtime/budget-preflight';
import type { EffectiveReviewSnapshot } from '../../policy/effective-review-snapshot';
import type { TaskProfilePolicySnapshotSummary } from '../../policy/task-profile-policy-snapshot';
import type { RecordedFailureRecheck } from '../full-suite/recorded-out-of-scope-follow-ups';
import type { ResolvedClassificationConfig } from './classify-change-config';
import type { UiI18nCompanionScope } from './classify-change-i18n-companion';
import type { SecurityReviewIntentReason } from './classify-change-intent';
import type { PathDetectionResult } from './classify-change-path-detection';
import type {
    ChangeChurn,
    PerformanceReviewDecision,
    RefactorReviewDecision,
    SecurityReviewDecision
} from './classify-change-review-decisions';
import type { ScopeCategory } from './classify-change-scope-category';
import type { TaskRequiredReviewDeclaration } from './classify-change-task-required-reviews';

export interface ClassifyChangeMetrics {
    classification_config_source: string;
    classification_config_path: string;
    changed_files_count: number;
    ignored_generated_runtime_files_count: number;
    ignored_build_output_files_count?: number;
    changed_lines_total: number;
    additions_total: number;
    deletions_total: number;
    rename_count: number;
    code_like_changed_count: number;
    runtime_code_like_changed_count: number;
    review_capabilities: Partial<ReviewCapabilities>;
    fast_path_max_files: number;
    fast_path_max_changed_lines: number;
    performance_heuristic_min_lines: number;
    review_trigger_effective_changed_files_count?: number;
    review_trigger_effective_changed_lines_total?: number | null;
    review_trigger_suppressed_files_count?: number;
    companion_scope_kind?: string;
    companion_scope_effective_changed_files_count?: number;
    companion_scope_effective_changed_lines_total?: number | null;
    companion_scope_exempted_files_count?: number;
    changed_files_sha256?: string | null;
    scope_content_sha256?: string | null;
    scope_sha256?: string | null;
    domain_scope_fingerprints?: unknown;
}

export interface ClassifyChangeTriggers {
    review_suggestions?: { lane: string; reason: string; file?: string }[];
    recorded_failure_recheck?: true;
    runtime_changed: boolean;
    runtime_code_changed: boolean;
    protected_control_plane_changed: boolean;
    protected_control_plane_docs_only: boolean;
    changed_protected_files: string[];
    db: boolean;
    db_strong_changed_files: string[];
    db_weak_signal_files: string[];
    db_ambient_signal_files: string[];
    db_project_evidence: string[];
    db_downgrade_reason: string | null;
    security: boolean;
    security_changed_files?: string[];
    api: boolean;
    api_intent: boolean;
    api_path_changed_files: string[];
    api_content_changed_files?: string[];
    api_test_only_suppressed_files: string[];
    test: boolean;
    performance: boolean;
    performance_intent: boolean;
    infra: boolean;
    dependency: boolean;
    security_intent: boolean;
    security_intent_reasons: SecurityReviewIntentReason[];
    refactor: boolean;
    refactor_path: boolean;
    refactor_path_changed_files: string[];
    refactor_intent: boolean;
    refactor_heuristic: boolean;
    refactor_heuristic_reasons: string[];
    ordinary_doc_path_matches: unknown[];
    ordinary_doc_path_matched_files: string[];
    ordinary_doc_path_patterns: string[];
    test_ordinary_doc_suppressed_files: string[];
    performance_path_changed_files: string[];
    performance_test_only_suppressed_files: string[];
    performance_test_only_suppressed_heuristic: boolean;
    performance_cache_candidate_files: string[];
    performance_cache_intent: boolean;
    performance_cache_suppressed_files: string[];
    performance_heuristic: boolean;
    fast_path_eligible: boolean;
    fast_path_sensitive_match: boolean;
    ui_i18n_companion_scope: boolean;
    ui_i18n_companion_reason: string;
    ui_i18n_companion_files: string[];
    ui_i18n_companion_driver_files: string[];
    ui_i18n_review_trigger_suppressed: boolean;
    ui_i18n_review_trigger_files: string[];
    ui_i18n_review_trigger_suppressed_files: string[];
    ignored_generated_runtime_files: string[];
    ignored_build_output_files?: string[];
    protected_control_plane_snapshot_sha256?: string;
    protected_control_plane_manifest_status?: string;
    protected_control_plane_manifest_path?: string | null;
    protected_control_plane_manifest_changed_files?: string[];
    protected_control_plane_manifest_assessment?: string | null;
    isolation_mode_enabled?: boolean;
    isolation_mode_enforcement?: string;
    isolation_mode_use_sandbox?: boolean;
    isolation_sandbox_active?: boolean;
    isolation_sandbox_resolved_root?: string;
    isolation_sandbox_reason?: string;
    isolation_mode_pre_task_warning?: string;
    changed_workflow_config_files?: string[];
    workflow_config_file_hashes?: Record<string, string | null>;
    workflow_config_audit_provenance?: unknown;
    workflow_config_workspace_scan_error?: string;
    dirty_workspace_baseline_changed_files?: string[];
    dirty_workspace_baseline_changed_files_sha256?: string | null;
    dirty_workspace_task_owned_files?: string[];
    dirty_workspace_task_owned_files_sha256?: string | null;
    dirty_workspace_untouched_baseline_files?: string[];
    dirty_workspace_staged_baseline_trust_status?: string;
    dirty_workspace_staged_baseline_trust_violations?: string[];
    dirty_workspace_staged_baseline_trust_input_sha256?: string | null;
    dirty_workspace_protected_files?: string[];
    dirty_workspace_protected_files_sha256?: string | null;
    dirty_workspace_protected_file_hashes?: Record<string, string | null>;
    dirty_workspace_protection_status?: string;
    dirty_workspace_protection_assessment?: string;
    dirty_workspace_protection_changed_files?: string[];
    /** Files modified before entry whose later change belongs to another task; they are no part of this one. */
    dirty_workspace_changes_of_other_tasks?: Record<string, { task_id: string; basis: string }>;
    protected_control_plane_manifest_baseline_allowance_status?: string;
}

export interface ClassifyChangeResult {
    /** Scope facts for criteria binding; excludes intent wording and review-lane policy. */
    scope_review_requirements?: Record<string, boolean>;
    recorded_failure_recheck?: RecordedFailureRecheck;
    declared_test_paths?: string[];
    /** Set when this classification only changed file roles, so earlier results for the same bytes stay valid. */
    declared_test_role_refresh?: DeclaredTestRoleRefresh;
    detection_source: string;
    review_coverage_contract_required: true;
    mode: string;
    scope_category: ScopeCategory;
    scope_category_reasons: string[];
    metrics: ClassifyChangeMetrics;
    triggers: ClassifyChangeTriggers;
    required_reviews: Record<string, boolean>;
    review_execution_policy?: {
        mode: string;
        visible_summary_line: string;
        dependency_graph?: EffectiveReviewSnapshot['review_dependency_graph'];
    };
    zero_diff_guard: {
        zero_diff_detected: boolean;
        status: 'BASELINE_ONLY' | 'DIFF_PRESENT';
        completion_requires_audited_no_op: boolean;
        no_op_artifact_suffix: string | null;
        rationale: string;
    };
    workspace_hygiene_warnings: string[];
    changed_files: string[];
    git_change_classification?: unknown;
    task_id?: string;
    isolation_mode_violation?: string;
    profile_selection?: unknown;
    profile_guardrails?: unknown;
    profile_policy_snapshot?: TaskProfilePolicySnapshotSummary;
    effective_review_snapshot?: EffectiveReviewSnapshot;
    budget_forecast?: BudgetForecast;
    depth_escalation?: DepthEscalationRecord;
    risk_aware_depth?: RiskAwareDepthResult;
    optional_skill_selection?: Record<string, unknown>;
    task_required_review_declaration?: TaskRequiredReviewDeclaration;
    split_checkpoint_scope?: {
        task_id: string;
        parent_task_id: string;
        base_commit: string;
        checkpoint_commit: string;
        changed_files: string[];
        detection_source: string;
    };
}

export interface ClassificationLimits {
    fastPathMaxFiles: number;
    fastPathMaxChangedLines: number;
    performanceHeuristicMinLines: number;
}

export function buildClassificationMetrics(input: {
    classificationConfig: ResolvedClassificationConfig;
    changedFilesCount: number;
    ignoredGeneratedRuntimeFilesCount: number;
    churn: ChangeChurn;
    limits: ClassificationLimits;
    pathTriggers: PathDetectionResult;
    companionScope: UiI18nCompanionScope;
    reviewCapabilities: Partial<ReviewCapabilities>;
}): ClassifyChangeMetrics {
    const { churn, limits, companionScope } = input;
    return {
        classification_config_source: input.classificationConfig.source,
        classification_config_path: input.classificationConfig.config_path,
        changed_files_count: input.changedFilesCount,
        ignored_generated_runtime_files_count: input.ignoredGeneratedRuntimeFilesCount,
        changed_lines_total: churn.changedLinesTotal,
        additions_total: churn.additionsTotal,
        deletions_total: churn.deletionsTotal,
        rename_count: churn.renameCount,
        code_like_changed_count: input.pathTriggers.codeLikeCount,
        runtime_code_like_changed_count: input.pathTriggers.runtimeCodeLikeCount,
        review_capabilities: input.reviewCapabilities,
        fast_path_max_files: limits.fastPathMaxFiles,
        fast_path_max_changed_lines: limits.fastPathMaxChangedLines,
        performance_heuristic_min_lines: limits.performanceHeuristicMinLines,
        ...(companionScope.reviewTriggerSuppressionEligible
            ? {
                review_trigger_effective_changed_files_count: companionScope.effectiveChangedFilesCount,
                review_trigger_effective_changed_lines_total: companionScope.effectiveChangedLinesTotal,
                review_trigger_suppressed_files_count: companionScope.i18nFiles.length,
                companion_scope_kind: 'ui-i18n',
                companion_scope_effective_changed_files_count: companionScope.effectiveChangedFilesCount,
                companion_scope_effective_changed_lines_total: companionScope.effectiveChangedLinesTotal,
                companion_scope_exempted_files_count: companionScope.i18nFiles.length
            }
            : {})
    };
}

export function buildClassificationTriggers(input: {
    pathTriggers: PathDetectionResult;
    ordinaryDocPathPatterns: string[];
    companionScope: UiI18nCompanionScope;
    reviewTriggerFiles: string[];
    ignoredGeneratedRuntimeFiles: string[];
    testOnlyScope: boolean;
    fastPathEligible: boolean;
    testTriggered: boolean;
    api: { triggered: boolean; intentTriggered: boolean };
    security: SecurityReviewDecision;
    performance: PerformanceReviewDecision;
    refactor: RefactorReviewDecision;
}): ClassifyChangeTriggers {
    const { pathTriggers, companionScope, testOnlyScope, api, security, performance, refactor } = input;
    return {
        runtime_changed: pathTriggers.runtimeChanged,
        runtime_code_changed: pathTriggers.runtimeCodeChanged,
        protected_control_plane_changed: pathTriggers.protectedControlPlaneChanged,
        protected_control_plane_docs_only: pathTriggers.protectedControlPlaneDocsOnly,
        changed_protected_files: pathTriggers.protectedControlPlaneFiles,
        db: pathTriggers.dbTriggered,
        db_strong_changed_files: pathTriggers.dbStrongChangedFiles,
        db_weak_signal_files: pathTriggers.dbWeakSignalFiles,
        db_ambient_signal_files: pathTriggers.dbAmbientSignalFiles,
        db_project_evidence: pathTriggers.dbProjectEvidence,
        db_downgrade_reason: pathTriggers.dbDowngradeReason,
        security: security.triggered,
        ...(pathTriggers.securityChangedFiles.length > 0 ? { security_changed_files: pathTriggers.securityChangedFiles } : {}),
        api: api.triggered,
        api_intent: api.intentTriggered,
        api_path_changed_files: pathTriggers.apiTriggeredFiles,
        ...(pathTriggers.apiContentFiles.length ? { api_content_changed_files: pathTriggers.apiContentFiles } : {}),
        api_test_only_suppressed_files: testOnlyScope ? pathTriggers.apiTriggeredFiles : pathTriggers.apiTestFiles,
        test: input.testTriggered,
        performance: performance.triggered,
        performance_intent: performance.intentTriggered,
        infra: pathTriggers.infraTriggered,
        dependency: pathTriggers.dependencyTriggered,
        security_intent: security.intentTriggered,
        security_intent_reasons: security.intentReasons,
        refactor: refactor.triggered,
        refactor_path: refactor.pathFiles.length > 0,
        refactor_path_changed_files: refactor.pathFiles,
        refactor_intent: refactor.intentTriggered,
        refactor_heuristic: refactor.heuristicReasons.length > 0,
        refactor_heuristic_reasons: refactor.heuristicReasons,
        ordinary_doc_path_matches: pathTriggers.ordinaryDocPathMatches,
        ordinary_doc_path_matched_files: pathTriggers.ordinaryDocPathMatchedFiles,
        ordinary_doc_path_patterns: input.ordinaryDocPathPatterns,
        test_ordinary_doc_suppressed_files: pathTriggers.testOrdinaryDocSuppressedFiles,
        performance_path_changed_files: pathTriggers.performancePathTriggeredFiles,
        performance_test_only_suppressed_files: testOnlyScope ? pathTriggers.performancePathTriggeredFiles : [],
        performance_test_only_suppressed_heuristic: testOnlyScope && performance.heuristicTriggered,
        performance_cache_candidate_files: pathTriggers.ordinaryCacheMaintenanceFiles,
        performance_cache_intent: pathTriggers.performanceCacheIntent,
        performance_cache_suppressed_files: pathTriggers.performanceCacheSuppressedFiles,
        performance_heuristic: performance.heuristicTriggered,
        fast_path_eligible: input.fastPathEligible,
        fast_path_sensitive_match: pathTriggers.hasFastSensitiveMatch,
        ui_i18n_companion_scope: companionScope.eligible,
        ui_i18n_companion_reason: companionScope.reason,
        ui_i18n_companion_files: companionScope.i18nFiles,
        ui_i18n_companion_driver_files: companionScope.driverFiles,
        ui_i18n_review_trigger_suppressed: companionScope.reviewTriggerSuppressionEligible,
        ui_i18n_review_trigger_files: input.reviewTriggerFiles,
        ui_i18n_review_trigger_suppressed_files: companionScope.reviewTriggerSuppressionEligible
            ? companionScope.i18nFiles
            : [],
        ignored_generated_runtime_files: input.ignoredGeneratedRuntimeFiles
    };
}

export function buildZeroDiffGuard(zeroDiffDetected: boolean): ClassifyChangeResult['zero_diff_guard'] {
    return {
        zero_diff_detected: zeroDiffDetected,
        status: zeroDiffDetected ? 'BASELINE_ONLY' : 'DIFF_PRESENT',
        completion_requires_audited_no_op: zeroDiffDetected,
        no_op_artifact_suffix: zeroDiffDetected ? '-no-op.json' : null,
        rationale: zeroDiffDetected
            ? 'Preflight on a clean workspace is baseline-only. Task completion requires a produced diff or an audited no-op artifact.'
            : 'Workspace diff detected.'
    };
}
