import {
    cloneUnknownProperties,
    ensurePlainObject,
    normalizeBooleanLike,
    normalizeInteger,
    normalizeNonEmptyString
} from './shared';
import { normalizeTaskValidationConfigNames } from '../core/task-validation-names';
import { compactSettingsFromConfig, compactSettingsToConfig } from '../core/compact/setting-definitions';
import { normalizeReviewExecutionPolicyMode } from '../core/review-execution-policy';
import { parseApprovedValidationContract } from '../core/project-validation-identity';
import { parseValidationReportFiles } from '../core/validation-report-contract';
import { parseBaselineChecksSection } from '../core/baseline-check-config';
import {
    ORCHESTRATOR_WORK_POLICY_MODES,
    PROJECT_MEMORY_MAINTENANCE_MODES,
    PROJECT_MEMORY_READ_STRATEGIES,
    FULL_SUITE_TIMEOUT_RETRY_COUNT_MAX,
    buildDefaultWorkflowConfig,
    normalizeFullSuiteValidationPlacement,
    normalizeReviewDelegationConfig,
    type OrchestratorWorkPolicyMode
} from '../core/workflow-config';
import {
    assertNoCaseMismatchedKnownKeys,
    assertNoLikelyTypoKeys,
    assertNoUnknownKeys
} from './config-artifacts-shared';
import { validateReviewCycleGuardSection, validateScopeBudgetGuardSection } from './config-artifacts-workflow-guards';
import { validateOptionalQualityChecksSection } from './config-artifacts-workflow-optional-quality';

const VALID_WORKFLOW_FULL_SUITE_FAILURE_POLICIES = new Set(['AUDIT_AND_BLOCK', 'AUDIT_AND_WARN']);


export function validateWorkflowConfig(input: unknown): Record<string, unknown> {
    const raw = normalizeTaskValidationConfigNames(ensurePlainObject(input, 'workflow-config'));
    const knownKeyList = ['compact', 'compile_gate', 'full_suite_validation', 'task_test_validation', 'review_execution_policy', 'review_delegation', 'scope_budget_guard', 'review_cycle_guard', 'project_memory_maintenance', 'task_reset', 'local_commit', 'task_test_selection', 'auto_backup', 'optional_quality_checks', 'orchestrator_work_policy', 'project_validation', 'parent_audit', 'baseline_checks'] as const;
    const knownKeys = new Set(knownKeyList);
    assertNoCaseMismatchedKnownKeys(
        raw,
        knownKeyList,
        'workflow-config'
    );
    assertNoLikelyTypoKeys(raw, knownKeyList, 'workflow-config');
    const normalized = cloneUnknownProperties(raw, knownKeys);
    if (raw.parent_audit !== undefined) {
        const parentAudit = ensurePlainObject(raw.parent_audit, 'workflow-config.parent_audit');
        assertNoUnknownKeys(parentAudit, ['enabled'], 'workflow-config.parent_audit');
        normalized.parent_audit = { enabled: normalizeBooleanLike(parentAudit.enabled, 'workflow-config.parent_audit.enabled') };
    }
    if (raw.project_validation !== undefined) normalized.project_validation = parseApprovedValidationContract(raw.project_validation);
    if (raw.baseline_checks !== undefined) normalized.baseline_checks = parseBaselineChecksSection(raw.baseline_checks);
    if (raw.local_commit !== undefined) normalized.local_commit = validateLocalCommitSection(raw.local_commit);
    if (raw.task_test_selection !== undefined) {
        normalized.task_test_selection = validateTaskTestSelectionSection(raw.task_test_selection);
    }
    if (raw.compact !== undefined) normalized.compact = compactSettingsToConfig(compactSettingsFromConfig(raw.compact));

    normalized.full_suite_validation = validateFullSuiteValidationSection(raw.full_suite_validation);
    if (raw.compile_gate !== undefined) {
        normalized.compile_gate = validateCompileGateSection(raw.compile_gate);
    }
    if (raw.review_execution_policy !== undefined) {
        normalized.review_execution_policy = validateReviewExecutionPolicySection(raw.review_execution_policy);
    }
    if (raw.scope_budget_guard !== undefined) {
        normalized.scope_budget_guard = validateScopeBudgetGuardSection(raw.scope_budget_guard);
    }
    if (raw.review_cycle_guard !== undefined) {
        normalized.review_cycle_guard = validateReviewCycleGuardSection(raw.review_cycle_guard);
    }
    if (raw.review_delegation !== undefined) {
        normalized.review_delegation = validateReviewDelegationSection(raw.review_delegation);
    }
    if (raw.project_memory_maintenance !== undefined) {
        normalized.project_memory_maintenance = validateProjectMemoryMaintenanceSection(raw.project_memory_maintenance);
    }
    if (raw.task_reset !== undefined) {
        normalized.task_reset = validateTaskResetSection(raw.task_reset);
    }
    if (raw.auto_backup !== undefined) {
        normalized.auto_backup = validateAutoBackupSection(raw.auto_backup);
    }
    if (raw.optional_quality_checks !== undefined) {
        normalized.optional_quality_checks = validateOptionalQualityChecksSection(raw.optional_quality_checks);
    }
    if (raw.orchestrator_work_policy !== undefined) {
        normalized.orchestrator_work_policy = validateOrchestratorWorkPolicySection(raw.orchestrator_work_policy);
    }
    return normalized;
}

function validateFullSuiteValidationSection(input: unknown): Record<string, unknown> {
    const section = ensurePlainObject(input, 'workflow-config.full_suite_validation');
    const knownKeys = [
        'enabled',
        'command',
        'report_files',
        'timeout_ms',
        'timeout_blocker',
        'timeout_retry_count',
        'green_summary_max_lines',
        'red_failure_chunk_lines',
        'out_of_scope_failure_policy',
        'placement'
    ];
    assertNoCaseMismatchedKnownKeys(section, knownKeys, 'workflow-config.full_suite_validation');
    const normalizedSection = cloneUnknownProperties(section, new Set(knownKeys));
    if (section.report_files !== undefined) normalizedSection.report_files = parseValidationReportFiles(section.report_files);

    normalizedSection.enabled = normalizeBooleanLike(
        section.enabled,
        'workflow-config.full_suite_validation.enabled'
    );
    normalizedSection.command = normalizeNonEmptyString(
        section.command,
        'workflow-config.full_suite_validation.command'
    );
    normalizedSection.timeout_ms = normalizeInteger(
        section.timeout_ms,
        'workflow-config.full_suite_validation.timeout_ms',
        { minimum: 1000 }
    );
    normalizedSection.timeout_blocker = normalizeBooleanLike(
        section.timeout_blocker ?? buildDefaultWorkflowConfig().full_suite_validation.timeout_blocker,
        'workflow-config.full_suite_validation.timeout_blocker'
    );
    normalizedSection.timeout_retry_count = normalizeInteger(
        section.timeout_retry_count ?? buildDefaultWorkflowConfig().full_suite_validation.timeout_retry_count,
        'workflow-config.full_suite_validation.timeout_retry_count',
        { minimum: 0, maximum: FULL_SUITE_TIMEOUT_RETRY_COUNT_MAX }
    );
    normalizedSection.green_summary_max_lines = normalizeInteger(
        section.green_summary_max_lines,
        'workflow-config.full_suite_validation.green_summary_max_lines',
        { minimum: 1 }
    );
    normalizedSection.red_failure_chunk_lines = normalizeInteger(
        section.red_failure_chunk_lines,
        'workflow-config.full_suite_validation.red_failure_chunk_lines',
        { minimum: 10 }
    );
    const policy = normalizeNonEmptyString(
        section.out_of_scope_failure_policy,
        'workflow-config.full_suite_validation.out_of_scope_failure_policy'
    ).toUpperCase();
    if (!VALID_WORKFLOW_FULL_SUITE_FAILURE_POLICIES.has(policy)) {
        throw new Error(
            'workflow-config.full_suite_validation.out_of_scope_failure_policy must be one of: '
            + `${[...VALID_WORKFLOW_FULL_SUITE_FAILURE_POLICIES].join(', ')}.`
        );
    }
    normalizedSection.out_of_scope_failure_policy = policy;
    normalizedSection.placement = normalizeFullSuiteValidationPlacement(section.placement, {
        rejectInvalidExplicit: true,
        errorPath: 'workflow-config.full_suite_validation.placement'
    });

    return normalizedSection;
}

function validateReviewExecutionPolicySection(input: unknown): Record<string, unknown> {
    const reviewExecutionPolicy = ensurePlainObject(
        input,
        'workflow-config.review_execution_policy'
    );
    assertNoCaseMismatchedKnownKeys(
        reviewExecutionPolicy,
        ['mode'],
        'workflow-config.review_execution_policy'
    );
    assertNoUnknownKeys(
        reviewExecutionPolicy,
        ['mode'],
        'workflow-config.review_execution_policy'
    );
    return {
        mode: normalizeReviewExecutionPolicyMode(
            reviewExecutionPolicy.mode,
            'workflow-config.review_execution_policy.mode'
        )
    };
}

function validateReviewDelegationSection(input: unknown): Record<string, unknown> {
    const section = ensurePlainObject(input, 'workflow-config.review_delegation');
    const sectionKnownKeys = ['no_delegate'];
    assertNoCaseMismatchedKnownKeys(
        section,
        sectionKnownKeys,
        'workflow-config.review_delegation'
    );
    assertNoUnknownKeys(
        section,
        sectionKnownKeys,
        'workflow-config.review_delegation'
    );

    const defaults = buildDefaultWorkflowConfig().review_delegation as unknown as Record<string, unknown>;
    return normalizeReviewDelegationConfig({
        ...defaults,
        ...section,
        no_delegate: normalizeBooleanLike(
            section.no_delegate ?? defaults.no_delegate,
            'workflow-config.review_delegation.no_delegate'
        )
    }) as unknown as Record<string, unknown>;
}

function validateCompileGateSection(input: unknown): Record<string, unknown> {
    const section = ensurePlainObject(input, 'workflow-config.compile_gate');
    assertNoCaseMismatchedKnownKeys(
        section,
        ['command'],
        'workflow-config.compile_gate'
    );
    assertNoUnknownKeys(
        section,
        ['command'],
        'workflow-config.compile_gate'
    );
    return {
        command: normalizeNonEmptyString(section.command, 'workflow-config.compile_gate.command')
    };
}

function validateOrchestratorWorkPolicySection(input: unknown): Record<string, unknown> {
    const section = ensurePlainObject(input, 'workflow-config.orchestrator_work_policy');
    assertNoCaseMismatchedKnownKeys(
        section,
        ['mode'],
        'workflow-config.orchestrator_work_policy'
    );
    assertNoUnknownKeys(
        section,
        ['mode'],
        'workflow-config.orchestrator_work_policy'
    );
    const defaults = buildDefaultWorkflowConfig().orchestrator_work_policy as unknown as Record<string, unknown>;
    const normalizedInput = {
        ...defaults,
        ...section
    };
    const mode = normalizeNonEmptyString(
        normalizedInput.mode,
        'workflow-config.orchestrator_work_policy.mode'
    ).toLowerCase();
    if (!ORCHESTRATOR_WORK_POLICY_MODES.includes(mode as OrchestratorWorkPolicyMode)) {
        throw new Error(
            `workflow-config.orchestrator_work_policy.mode must be one of: ${ORCHESTRATOR_WORK_POLICY_MODES.join(', ')}.`
        );
    }
    return {
        ...normalizedInput,
        mode
    };
}

function validateLocalCommitSection(input: unknown): Record<string, unknown> {
    const section = ensurePlainObject(input, 'workflow-config.local_commit');
    assertNoCaseMismatchedKnownKeys(section, ['enabled'], 'workflow-config.local_commit');
    assertNoUnknownKeys(section, ['enabled'], 'workflow-config.local_commit');
    return { enabled: normalizeBooleanLike(section.enabled ?? false, 'workflow-config.local_commit.enabled') };
}

function validateTaskTestSelectionSection(input: unknown): Record<string, unknown> {
    const subject = 'workflow-config.task_test_selection';
    const section = ensurePlainObject(input, subject);
    const field = 'require_operator_confirmation';
    assertNoCaseMismatchedKnownKeys(section, [field], subject);
    assertNoUnknownKeys(section, [field], subject);
    const requireOperatorConfirmation = Object.hasOwn(section, field)
        ? section[field]
        : buildDefaultWorkflowConfig().task_test_selection.require_operator_confirmation;
    if (typeof requireOperatorConfirmation !== 'boolean') {
        throw new Error(`${subject}.${field} must be a boolean.`);
    }
    return { require_operator_confirmation: requireOperatorConfirmation };
}

function validateTaskResetSection(input: unknown): Record<string, unknown> {
    const section = ensurePlainObject(input, 'workflow-config.task_reset');
    assertNoCaseMismatchedKnownKeys(
        section,
        ['enabled'],
        'workflow-config.task_reset'
    );
    assertNoUnknownKeys(
        section,
        ['enabled'],
        'workflow-config.task_reset'
    );

    const defaults = buildDefaultWorkflowConfig().task_reset as unknown as Record<string, unknown>;
    const normalizedInput = {
        ...defaults,
        ...section
    };
    normalizedInput.enabled = normalizeBooleanLike(
        normalizedInput.enabled,
        'workflow-config.task_reset.enabled'
    );
    return normalizedInput;
}

function validateAutoBackupSection(input: unknown): Record<string, unknown> {
    const section = ensurePlainObject(input, 'workflow-config.auto_backup');
    const sectionKnownKeys = ['enabled', 'interval_days', 'keep_latest'];
    assertNoCaseMismatchedKnownKeys(
        section,
        sectionKnownKeys,
        'workflow-config.auto_backup'
    );
    assertNoUnknownKeys(
        section,
        sectionKnownKeys,
        'workflow-config.auto_backup'
    );

    const defaults = buildDefaultWorkflowConfig().auto_backup as unknown as Record<string, unknown>;
    const normalizedInput = {
        ...defaults,
        ...section
    };
    normalizedInput.enabled = normalizeBooleanLike(
        normalizedInput.enabled,
        'workflow-config.auto_backup.enabled'
    );
    normalizedInput.interval_days = normalizeInteger(
        normalizedInput.interval_days,
        'workflow-config.auto_backup.interval_days',
        { minimum: 1 }
    );
    normalizedInput.keep_latest = normalizeInteger(
        normalizedInput.keep_latest,
        'workflow-config.auto_backup.keep_latest',
        { minimum: 1 }
    );
    return normalizedInput;
}

function validateProjectMemoryMaintenanceSection(input: unknown): Record<string, unknown> {
    const section = ensurePlainObject(input, 'workflow-config.project_memory_maintenance');
    const sectionKnownKeys = [
        'enabled',
        'mode',
        'run_before_final_closeout',
        'require_user_approval_for_writes',
        'max_compact_summary_chars',
        'read_strategy',
        'impact_artifact_retention_days'
    ];
    assertNoCaseMismatchedKnownKeys(
        section,
        sectionKnownKeys,
        'workflow-config.project_memory_maintenance'
    );
    assertNoUnknownKeys(
        section,
        sectionKnownKeys,
        'workflow-config.project_memory_maintenance'
    );

    const defaults = buildDefaultWorkflowConfig().project_memory_maintenance as unknown as Record<string, unknown>;
    const normalizedInput = {
        ...defaults,
        ...section
    };

    normalizedInput.enabled = normalizeBooleanLike(
        normalizedInput.enabled,
        'workflow-config.project_memory_maintenance.enabled'
    );
    const mode = normalizeNonEmptyString(
        normalizedInput.mode,
        'workflow-config.project_memory_maintenance.mode'
    ).toLowerCase();
    if (!PROJECT_MEMORY_MAINTENANCE_MODES.includes(mode as typeof PROJECT_MEMORY_MAINTENANCE_MODES[number])) {
        throw new Error(
            'workflow-config.project_memory_maintenance.mode must be one of: '
            + `${PROJECT_MEMORY_MAINTENANCE_MODES.join(', ')}.`
        );
    }
    normalizedInput.mode = mode;
    normalizedInput.run_before_final_closeout = normalizeBooleanLike(
        normalizedInput.run_before_final_closeout,
        'workflow-config.project_memory_maintenance.run_before_final_closeout'
    );
    normalizedInput.require_user_approval_for_writes = normalizeBooleanLike(
        normalizedInput.require_user_approval_for_writes,
        'workflow-config.project_memory_maintenance.require_user_approval_for_writes'
    );
    normalizedInput.max_compact_summary_chars = normalizeInteger(
        normalizedInput.max_compact_summary_chars,
        'workflow-config.project_memory_maintenance.max_compact_summary_chars',
        { minimum: 2000 }
    );
    const readStrategy = normalizeNonEmptyString(
        normalizedInput.read_strategy,
        'workflow-config.project_memory_maintenance.read_strategy'
    ).toLowerCase();
    if (!PROJECT_MEMORY_READ_STRATEGIES.includes(readStrategy as typeof PROJECT_MEMORY_READ_STRATEGIES[number])) {
        throw new Error(
            'workflow-config.project_memory_maintenance.read_strategy must be one of: '
            + `${PROJECT_MEMORY_READ_STRATEGIES.join(', ')}.`
        );
    }
    normalizedInput.read_strategy = readStrategy;
    normalizedInput.impact_artifact_retention_days = normalizeInteger(
        normalizedInput.impact_artifact_retention_days,
        'workflow-config.project_memory_maintenance.impact_artifact_retention_days',
        { minimum: 1 }
    );

    return normalizedInput;
}
