import {
    REVIEW_EXECUTION_POLICY_MODES,
    type EffectiveReviewExecutionPolicyMode,
    type ReviewExecutionPolicyMode
} from '../../../core/review-execution-policy';
import { COMPACT_CLI_OPTIONS } from '../../../core/compact/setting-definitions';
import { OUT_OF_SCOPE_FAILURE_POLICIES } from '../../../core/full-suite-validation-config';
import {
    FULL_SUITE_VALIDATION_PLACEMENTS,
    PROJECT_MEMORY_MAINTENANCE_MODES,
    PROJECT_MEMORY_READ_STRATEGIES,
    type CompileGateConfig,
    type ProjectMemoryMaintenanceConfig,
    type OrchestratorWorkPolicyConfig,
    type OptionalQualityChecksConfig,
    type TaskResetConfig,
    type AutoBackupConfig,
    type WorkflowConfigData
} from '../../../core/workflow-config';
import { SCOPE_BUDGET_GUARD_ACTIONS, type ScopeBudgetGuardConfig } from '../../../core/scope-budget-guard';
import { REVIEW_CYCLE_GUARD_ACTIONS, type ReviewCycleGuardConfig } from '../../../core/review-cycle-guard';
import {
    CANONICAL_OPTIONAL_SKILL_SELECTION_POLICY_MODES,
    type CanonicalOptionalSkillSelectionPolicyMode,
    type OptionalSkillSelectionPolicyMode
} from '../../../runtime/optional-skill-selection';

export type ParsedOptionsRecord = Record<string, string | boolean | string[] | undefined>;

export type WorkflowFileConfigData = {
    parent_audit?: WorkflowConfigData['parent_audit'];
    compile_gate?: WorkflowConfigData['compile_gate'];
    full_suite_validation: WorkflowConfigData['full_suite_validation'];
    review_execution_policy?: WorkflowConfigData['review_execution_policy'];
    review_delegation?: WorkflowConfigData['review_delegation'];
    scope_budget_guard?: WorkflowConfigData['scope_budget_guard'];
    review_cycle_guard?: WorkflowConfigData['review_cycle_guard'];
    project_memory_maintenance?: WorkflowConfigData['project_memory_maintenance'];
    task_reset?: WorkflowConfigData['task_reset'];
    task_test_selection?: WorkflowConfigData['task_test_selection'];
    local_commit?: WorkflowConfigData['local_commit'];
    auto_backup?: WorkflowConfigData['auto_backup'];
    optional_quality_checks?: WorkflowConfigData['optional_quality_checks'];
    orchestrator_work_policy?: WorkflowConfigData['orchestrator_work_policy'];
    [key: string]: unknown;
};

export type WorkflowReviewExecutionPolicyView = {
    mode: EffectiveReviewExecutionPolicyMode;
    configured: boolean;
    allowed_modes: readonly ReviewExecutionPolicyMode[];
    description: string;
    visible_summary_line: string;
};

export interface WorkflowCommandRoots {
    targetRoot: string;
    bundleRoot: string;
    configPath: string;
    optionalSkillSelectionPolicyPath: string;
}

export interface ResolvedWorkflowBooleanSetting {
    value: string;
    flagName: string;
}

export type WorkflowConfigMutationSource = 'cli' | 'local-ui' | 'manual';

export interface WorkflowConfigState {
    rawConfig: WorkflowFileConfigData | null;
    /** The config file exactly as parsed, before validation or normalization; null when absent. */
    parsedConfig?: Record<string, unknown> | null;
    config: WorkflowFileConfigData;
    exists: boolean;
    missingReviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode | null;
}

export interface WorkflowCommandResultBase {
    parent_audit: WorkflowConfigData['parent_audit'];
    compact?: unknown;
    scope: 'repo-local';
    target_root: string;
    bundle_root: string;
    config_path: string;
    config_exists: boolean;
    compile_gate: CompileGateConfig;
    full_suite_validation: WorkflowConfigData['full_suite_validation'];
    review_execution_policy: WorkflowReviewExecutionPolicyView;
    review_delegation: WorkflowConfigData['review_delegation'];
    scope_budget_guard: ScopeBudgetGuardConfig;
    review_cycle_guard: ReviewCycleGuardConfig;
    project_memory_maintenance: ProjectMemoryMaintenanceConfig;
    task_reset: TaskResetConfig;
    task_test_selection: WorkflowConfigData['task_test_selection'];
    local_commit: WorkflowConfigData['local_commit'];
    auto_backup: AutoBackupConfig;
    optional_quality_checks: OptionalQualityChecksConfig;
    optional_skill_selection_policy: {
        config_path: string;
        config_exists: boolean;
        status: 'present' | 'missing' | 'invalid';
        mode: OptionalSkillSelectionPolicyMode;
        effective_mode: CanonicalOptionalSkillSelectionPolicyMode;
        invalid_reason: string | null;
    };
    orchestrator_work_policy: OrchestratorWorkPolicyConfig;
    visible_summary_line: string;
    compile_gate_summary_line: string;
    review_execution_policy_summary_line: string;
    review_delegation_summary_line: string;
    scope_budget_guard_summary_line: string;
    review_cycle_guard_summary_line: string;
    project_memory_maintenance_summary_line: string;
    task_reset_summary_line: string;
    auto_backup_summary_line: string;
    optional_quality_checks_summary_line: string;
    optional_skill_selection_policy_summary_line: string;
    orchestrator_work_policy_summary_line: string;
}

export interface WorkflowShowResult extends WorkflowCommandResultBase {
    action: 'show';
}

export interface WorkflowSetResult extends WorkflowCommandResultBase {
    action: 'set';
    status: 'CHANGED' | 'NO_CHANGE';
    changed: boolean;
    /** The fields the operator's flags set. */
    requested_fields: string[];
    changed_fields: string[];
    noop_fields: string[];
    /** Fields Garda's own baseline migration changed in this write (also in changed_fields), never operator-requested. */
    automatic_fields: string[];
    audit_path: string | null;
    /** Set only by a recorded task test selection, together with the test files it names. */
    task_test_selection_command?: string;
    task_test_selection_files?: string[];
    protected_manifest_path: string | null;
}

export interface WorkflowValidateResult extends WorkflowCommandResultBase {
    action: 'validate';
    status: 'PASS';
}

export interface WorkflowExplainResult extends WorkflowCommandResultBase {
    action: 'explain';
    topic: 'workflow-guards';
    explanation: string[];
}

/** Boolean spellings `workflow set` accepts, as [true, false] pairs. Help shows true|false, or on|off for short aliases. */
export const WORKFLOW_BOOLEAN_SPELLINGS = Object.freeze([['true', 'false'], ['yes', 'no'], ['1', '0'], ['on', 'off']] as const);
const TRUE_FALSE = WORKFLOW_BOOLEAN_SPELLINGS[0];
const ON_OFF = WORKFLOW_BOOLEAN_SPELLINGS[3];

export const WORKFLOW_SHARED_DEFINITIONS = {
    '--target-root': { key: 'targetRoot', type: 'string' },
    '--bundle-root': { key: 'bundleRoot', type: 'string' },
    '--json': { key: 'json', type: 'boolean' }
};

export const WORKFLOW_SET_DEFINITIONS = {
    '--parent-audit-enabled': { key: 'parentAuditEnabled', type: 'string', values: TRUE_FALSE },
    ...COMPACT_CLI_OPTIONS,
    ...WORKFLOW_SHARED_DEFINITIONS,
    '--full-suite': { key: 'fullSuiteAlias', type: 'string', values: ON_OFF },
    '--compile-gate-command': { key: 'compileGateCommand', type: 'string' },
    '--baseline-checks': { key: 'baselineChecks', type: 'string' },
    '--full-suite-enabled': { key: 'fullSuiteEnabled', type: 'string', values: TRUE_FALSE },
    '--full-suite-command': { key: 'fullSuiteCommand', type: 'string' },
    '--full-suite-report-files': { key: 'fullSuiteReportFiles', type: 'string' },
    '--task-test-selection-require-operator-confirmation': { key: 'taskTestSelectionRequireOperatorConfirmation', type: 'string', values: TRUE_FALSE },
    '--task-id': { key: 'taskId', type: 'string' },
    '--reason': { key: 'taskTestSelectionReason', type: 'string' },
    '--focused-required-test-path': { key: 'focusedRequiredTestPath', type: 'string[]' },
    '--task-test-plan': { key: 'taskTestPlan', type: 'string' },
    '--full-suite-timeout-ms': { key: 'fullSuiteTimeoutMs', type: 'string' },
    '--full-suite-timeout-blocker': { key: 'fullSuiteTimeoutBlocker', type: 'string', values: TRUE_FALSE },
    '--full-suite-timeout-retry-count': { key: 'fullSuiteTimeoutRetryCount', type: 'string' },
    '--full-suite-green-summary-max-lines': { key: 'fullSuiteGreenSummaryMaxLines', type: 'string' },
    '--full-suite-red-failure-chunk-lines': { key: 'fullSuiteRedFailureChunkLines', type: 'string' },
    '--full-suite-out-of-scope-failure-policy': { key: 'fullSuiteOutOfScopeFailurePolicy', type: 'string', values: OUT_OF_SCOPE_FAILURE_POLICIES },
    '--full-suite-placement': { key: 'fullSuitePlacement', type: 'string', values: FULL_SUITE_VALIDATION_PLACEMENTS },
    '--task-tests': { key: 'fullSuiteAlias', type: 'string', values: ON_OFF },
    '--task-test-enabled': { key: 'fullSuiteEnabled', type: 'string', values: TRUE_FALSE },
    '--task-test-command': { key: 'fullSuiteCommand', type: 'string' },
    '--task-test-report-files': { key: 'fullSuiteReportFiles', type: 'string' },
    '--task-test-timeout-ms': { key: 'fullSuiteTimeoutMs', type: 'string' },
    '--task-test-timeout-blocker': { key: 'fullSuiteTimeoutBlocker', type: 'string', values: TRUE_FALSE },
    '--task-test-timeout-retry-count': { key: 'fullSuiteTimeoutRetryCount', type: 'string' },
    '--task-test-green-summary-max-lines': { key: 'fullSuiteGreenSummaryMaxLines', type: 'string' },
    '--task-test-red-failure-chunk-lines': { key: 'fullSuiteRedFailureChunkLines', type: 'string' },
    '--task-test-out-of-scope-failure-policy': { key: 'fullSuiteOutOfScopeFailurePolicy', type: 'string', values: OUT_OF_SCOPE_FAILURE_POLICIES },
    '--task-test-placement': { key: 'fullSuitePlacement', type: 'string', values: FULL_SUITE_VALIDATION_PLACEMENTS },
    '--review-execution-policy': { key: 'reviewExecutionPolicy', type: 'string', values: REVIEW_EXECUTION_POLICY_MODES },
    '--no-delegate': { key: 'noDelegateAlias', type: 'string', values: TRUE_FALSE },
    '--review-delegation-no-delegate': { key: 'reviewDelegationNoDelegate', type: 'string', values: TRUE_FALSE },
    '--scope-budget': { key: 'scopeBudgetAlias', type: 'string', values: ON_OFF },
    '--scope-budget-enabled': { key: 'scopeBudgetEnabled', type: 'string', values: TRUE_FALSE },
    '--scope-budget-action': { key: 'scopeBudgetAction', type: 'string', values: SCOPE_BUDGET_GUARD_ACTIONS },
    '--scope-budget-profiles': { key: 'scopeBudgetProfiles', type: 'string' },
    '--scope-budget-max-files': { key: 'scopeBudgetMaxFiles', type: 'string' },
    '--scope-budget-max-changed-lines': { key: 'scopeBudgetMaxChangedLines', type: 'string' },
    '--scope-budget-max-required-reviews': { key: 'scopeBudgetMaxRequiredReviews', type: 'string' },
    '--scope-budget-max-review-tokens': { key: 'scopeBudgetMaxReviewTokens', type: 'string' },
    '--scope-budget-warn-files': { key: 'scopeBudgetWarnFiles', type: 'string' },
    '--scope-budget-block-files': { key: 'scopeBudgetBlockFiles', type: 'string' },
    '--scope-budget-warn-changed-lines': { key: 'scopeBudgetWarnChangedLines', type: 'string' },
    '--scope-budget-block-changed-lines': { key: 'scopeBudgetBlockChangedLines', type: 'string' },
    '--scope-budget-warn-required-reviews': { key: 'scopeBudgetWarnRequiredReviews', type: 'string' },
    '--scope-budget-block-required-reviews': { key: 'scopeBudgetBlockRequiredReviews', type: 'string' },
    '--scope-budget-warn-review-tokens': { key: 'scopeBudgetWarnReviewTokens', type: 'string' },
    '--scope-budget-block-review-tokens': { key: 'scopeBudgetBlockReviewTokens', type: 'string' },
    '--review-cycle-enabled': { key: 'reviewCycleEnabled', type: 'string', values: TRUE_FALSE },
    '--review-cycle-action': { key: 'reviewCycleAction', type: 'string', values: REVIEW_CYCLE_GUARD_ACTIONS },
    '--review-cycle-max-failed-non-test-reviews': { key: 'reviewCycleMaxFailedNonTestReviews', type: 'string' },
    '--review-cycle-max-total-non-test-reviews': { key: 'reviewCycleMaxTotalNonTestReviews', type: 'string' },
    '--review-cycle-excluded-review-types': { key: 'reviewCycleExcludedReviewTypes', type: 'string' },
    '--review-cycle': { key: 'reviewCycleAlias', type: 'string', values: ON_OFF },
    '--review-cycle-auto-split': { key: 'reviewCycleAutoSplitAlias', type: 'string', values: ON_OFF },
    '--review-cycle-auto-split-enabled': { key: 'reviewCycleAutoSplitEnabled', type: 'string', values: TRUE_FALSE },
    '--project-memory': { key: 'projectMemoryAlias', type: 'string', values: ON_OFF },
    '--project-memory-enabled': { key: 'projectMemoryEnabled', type: 'string', values: TRUE_FALSE },
    '--project-memory-mode': { key: 'projectMemoryMode', type: 'string', values: PROJECT_MEMORY_MAINTENANCE_MODES },
    '--project-memory-run-before-final-closeout': { key: 'projectMemoryRunBeforeFinalCloseout', type: 'string', values: TRUE_FALSE },
    '--project-memory-require-user-approval-for-writes': { key: 'projectMemoryRequireUserApprovalForWrites', type: 'string', values: TRUE_FALSE },
    '--project-memory-max-compact-summary-chars': { key: 'projectMemoryMaxCompactSummaryChars', type: 'string' },
    '--project-memory-read-strategy': { key: 'projectMemoryReadStrategy', type: 'string', values: PROJECT_MEMORY_READ_STRATEGIES },
    '--project-memory-impact-artifact-retention-days': { key: 'projectMemoryImpactArtifactRetentionDays', type: 'string' },
    '--task-reset': { key: 'taskResetAlias', type: 'string', values: ON_OFF },
    '--task-reset-enabled': { key: 'taskResetEnabled', type: 'string', values: TRUE_FALSE },
    '--local-commit': { key: 'localCommitAlias', type: 'string', values: ON_OFF },
    '--local-commit-enabled': { key: 'localCommitEnabled', type: 'string', values: TRUE_FALSE },
    '--auto-backup': { key: 'autoBackupAlias', type: 'string', values: ON_OFF },
    '--auto-backup-enabled': { key: 'autoBackupEnabled', type: 'string', values: TRUE_FALSE },
    '--auto-backup-interval-days': { key: 'autoBackupIntervalDays', type: 'string' },
    '--auto-backup-keep-latest': { key: 'autoBackupKeepLatest', type: 'string' },
    '--optional-checks': { key: 'optionalChecksAlias', type: 'string', values: ON_OFF },
    '--optional-checks-enabled': { key: 'optionalChecksEnabled', type: 'string', values: TRUE_FALSE },
    '--optional-checks-review-failure-cadence-interval': { key: 'optionalChecksReviewFailureCadenceInterval', type: 'string' },
    '--optional-check-rule-id': { key: 'optionalCheckRuleId', type: 'string' },
    '--optional-check-rule-title': { key: 'optionalCheckRuleTitle', type: 'string' },
    '--optional-check-rule-prompt': { key: 'optionalCheckRulePrompt', type: 'string' },
    '--optional-check-rule-enabled': { key: 'optionalCheckRuleEnabled', type: 'string', values: TRUE_FALSE },
    '--optional-check-rule-exclude-test-only': { key: 'optionalCheckRuleExcludeTestOnly', type: 'string', values: TRUE_FALSE },
    '--optional-check-rule-delete': { key: 'optionalCheckRuleDelete', type: 'string' },
    // Help lists the canonical modes; the parser still accepts the legacy advisory/required/strict aliases.
    '--optional-skill-selection-mode': { key: 'optionalSkillSelectionMode', type: 'string', values: CANONICAL_OPTIONAL_SKILL_SELECTION_POLICY_MODES },
    '--garda-self-guard': { key: 'gardaSelfGuard', type: 'string', values: ON_OFF },
    '--project-validation-contract': { key: 'projectValidationContract', type: 'string' },
    '--mutation-source': { key: 'mutationSource', type: 'string' },
    '--operator-confirmed': { key: 'operatorConfirmed', type: 'string' },
    '--operator-confirmed-at-utc': { key: 'operatorConfirmedAtUtc', type: 'string' }
};
