import { compactSettingsToConfig } from './compact/setting-definitions';
import {
    UNCONFIGURED_COMPILE_GATE_COMMAND,
    UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND
} from './constants';
import { cloneJsonValue, isPlainObject } from './config-merge';
import { buildDefaultOptionalQualityChecksConfig, type OptionalQualityChecksConfig } from './optional-quality-checks';
import {
    DEFAULT_ORCHESTRATOR_WORK_POLICY_CONFIG,
    type OrchestratorWorkPolicyConfig
} from './orchestrator-work-policy';
import { DEFAULT_REVIEW_CYCLE_GUARD_CONFIG, type ReviewCycleGuardConfig } from './review-cycle-guard';
import {
    DEFAULT_REVIEW_DELEGATION_CONFIG,
    type ReviewDelegationConfig
} from './review-delegation-policy';
import {
    buildDefaultReviewExecutionPolicyConfig,
    type ReviewExecutionPolicyConfig
} from './review-execution-policy';
import { DEFAULT_SCOPE_BUDGET_GUARD_CONFIG, type ScopeBudgetGuardConfig } from './scope-budget-guard';

export interface FullSuiteValidationConfig {
    enabled: boolean;
    command: string;
    report_files?: import('./validation-report-contract').ValidationReportFile[];
    timeout_ms: number;
    timeout_blocker: boolean;
    timeout_retry_count: number;
    green_summary_max_lines: number;
    red_failure_chunk_lines: number;
    out_of_scope_failure_policy: string;
    placement: FullSuiteValidationPlacement;
    [key: string]: unknown;
}

export interface CompileGateConfig {
    command: string;
    [key: string]: unknown;
}

export const FULL_SUITE_VALIDATION_PLACEMENTS = Object.freeze([
    'after_compile_before_reviews',
    'before_test_review',
    'before_completion'
] as const);
export type FullSuiteValidationPlacement = typeof FULL_SUITE_VALIDATION_PLACEMENTS[number];
export const FULL_SUITE_TIMEOUT_RETRY_COUNT_MAX = 3;

export interface NormalizeFullSuiteValidationPlacementOptions {
    rejectInvalidExplicit?: boolean;
    errorPath?: string;
}

export function normalizeFullSuiteValidationPlacement(
    value: unknown,
    options: NormalizeFullSuiteValidationPlacementOptions = {}
): FullSuiteValidationPlacement {
    if (value === undefined) {
        return 'after_compile_before_reviews';
    }
    const normalized = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (FULL_SUITE_VALIDATION_PLACEMENTS.includes(normalized as FullSuiteValidationPlacement)) {
        return normalized as FullSuiteValidationPlacement;
    }
    if (options.rejectInvalidExplicit === true) {
        const pathLabel = options.errorPath || 'full_suite_validation.placement';
        throw new Error(
            `${pathLabel} must be one of: ${[...FULL_SUITE_VALIDATION_PLACEMENTS].join(', ')}.`
        );
    }
    return 'after_compile_before_reviews';
}

export const PROJECT_MEMORY_MAINTENANCE_MODES = Object.freeze(['off', 'check', 'update', 'strict'] as const);
export type ProjectMemoryMaintenanceMode = typeof PROJECT_MEMORY_MAINTENANCE_MODES[number];

export const PROJECT_MEMORY_READ_STRATEGIES = Object.freeze(['index_first'] as const);
export type ProjectMemoryReadStrategy = typeof PROJECT_MEMORY_READ_STRATEGIES[number];

export interface ProjectMemoryMaintenanceConfig {
    enabled: boolean;
    mode: ProjectMemoryMaintenanceMode;
    run_before_final_closeout: boolean;
    require_user_approval_for_writes: boolean;
    max_compact_summary_chars: number;
    read_strategy: ProjectMemoryReadStrategy;
    impact_artifact_retention_days: number;
    [key: string]: unknown;
}

export interface TaskResetConfig {
    enabled: boolean;
    [key: string]: unknown;
}

export interface TaskTestSelectionConfig {
    require_operator_confirmation: boolean;
}

export interface AutoBackupConfig {
    enabled: boolean;
    interval_days: number;
    keep_latest: number;
    [key: string]: unknown;
}

export interface WorkflowConfigData {
    parent_audit: { enabled: boolean };
    compile_gate: CompileGateConfig;
    full_suite_validation: FullSuiteValidationConfig;
    review_execution_policy: ReviewExecutionPolicyConfig;
    review_delegation: ReviewDelegationConfig;
    scope_budget_guard: ScopeBudgetGuardConfig;
    review_cycle_guard: ReviewCycleGuardConfig;
    project_memory_maintenance: ProjectMemoryMaintenanceConfig;
    task_reset: TaskResetConfig;
    local_commit: { enabled: boolean };
    task_test_selection: TaskTestSelectionConfig;
    auto_backup: AutoBackupConfig;
    optional_quality_checks: OptionalQualityChecksConfig;
    orchestrator_work_policy: OrchestratorWorkPolicyConfig;
    [key: string]: unknown;
}

const DEFAULT_WORKFLOW_CONFIG: WorkflowConfigData = Object.freeze({
    parent_audit: Object.freeze({ enabled: false }),
    compact: compactSettingsToConfig(),
    compile_gate: Object.freeze({
        command: UNCONFIGURED_COMPILE_GATE_COMMAND
    }),
    full_suite_validation: Object.freeze({
        enabled: true,
        command: UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND,
        timeout_ms: 900_000,
        timeout_blocker: true,
        timeout_retry_count: 1,
        green_summary_max_lines: 5,
        red_failure_chunk_lines: 50,
        out_of_scope_failure_policy: 'AUDIT_AND_BLOCK',
        placement: 'after_compile_before_reviews'
    }),
    review_execution_policy: Object.freeze(buildDefaultReviewExecutionPolicyConfig()),
    review_delegation: DEFAULT_REVIEW_DELEGATION_CONFIG,
    scope_budget_guard: DEFAULT_SCOPE_BUDGET_GUARD_CONFIG,
    review_cycle_guard: DEFAULT_REVIEW_CYCLE_GUARD_CONFIG,
    project_memory_maintenance: Object.freeze({
        enabled: true,
        mode: 'update',
        run_before_final_closeout: true,
        require_user_approval_for_writes: false,
        max_compact_summary_chars: 12000,
        read_strategy: 'index_first',
        impact_artifact_retention_days: 30
    }),
    task_reset: Object.freeze({
        enabled: false
    }),
    local_commit: Object.freeze({
        enabled: false
    }),
    task_test_selection: Object.freeze({
        require_operator_confirmation: false
    }),
    auto_backup: Object.freeze({
        enabled: false,
        interval_days: 1,
        keep_latest: 10
    }),
    optional_quality_checks: Object.freeze(buildDefaultOptionalQualityChecksConfig()),
    orchestrator_work_policy: DEFAULT_ORCHESTRATOR_WORK_POLICY_CONFIG
});

export function buildDefaultWorkflowConfig(): WorkflowConfigData {
    return cloneJsonValue(DEFAULT_WORKFLOW_CONFIG);
}

export function isConfiguredCompileGateCommand(command: unknown): command is string {
    const value = typeof command === 'string' ? command.trim() : '';
    return Boolean(value) && value !== UNCONFIGURED_COMPILE_GATE_COMMAND;
}

export function normalizeCompileGateConfig(input: unknown): CompileGateConfig {
    if (!isPlainObject(input)) {
        return cloneJsonValue(DEFAULT_WORKFLOW_CONFIG.compile_gate);
    }
    const command = typeof input.command === 'string'
        ? input.command.trim()
        : DEFAULT_WORKFLOW_CONFIG.compile_gate.command;
    return {
        ...cloneJsonValue(input),
        command: command || DEFAULT_WORKFLOW_CONFIG.compile_gate.command
    };
}

export function normalizeAutoBackupConfig(input: unknown): AutoBackupConfig {
    if (!isPlainObject(input)) {
        return cloneJsonValue(DEFAULT_WORKFLOW_CONFIG.auto_backup);
    }
    const intervalDays = typeof input.interval_days === 'number' && Number.isInteger(input.interval_days) && input.interval_days >= 1
        ? input.interval_days
        : DEFAULT_WORKFLOW_CONFIG.auto_backup.interval_days;
    const keepLatest = typeof input.keep_latest === 'number' && Number.isInteger(input.keep_latest) && input.keep_latest >= 1
        ? input.keep_latest
        : DEFAULT_WORKFLOW_CONFIG.auto_backup.keep_latest;
    return {
        ...cloneJsonValue(input),
        enabled: input.enabled === true,
        interval_days: intervalDays,
        keep_latest: keepLatest
    };
}
