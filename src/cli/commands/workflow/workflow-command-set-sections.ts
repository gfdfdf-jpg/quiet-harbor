import { BASELINE_CHECKS_CONFIG_KEY, parseBaselineCheckCommands } from '../../../core/baseline-check-config';
import { normalizeReviewCycleGuardConfig, type ReviewCycleGuardConfig } from '../../../core/review-cycle-guard';
import { normalizeReviewExecutionPolicyMode } from '../../../core/review-execution-policy';
import { normalizeScopeBudgetGuardConfig, type ScopeBudgetGuardConfig } from '../../../core/scope-budget-guard';
import { parseValidationReportFiles } from '../../../core/validation-report-contract';
import {
    buildDefaultWorkflowConfig,
    FULL_SUITE_TIMEOUT_RETRY_COUNT_MAX,
    normalizeAutoBackupConfig,
    normalizeCompileGateConfig,
    normalizeReviewDelegationConfig,
    type AutoBackupConfig,
    type FullSuiteValidationConfig,
    type ProjectMemoryMaintenanceConfig
} from '../../../core/workflow-config';
import {
    parseBooleanText,
    parseFullSuitePlacement,
    parseIntegerText,
    parseOutOfScopeFailurePolicy,
    parseProfileList,
    parseProjectMemoryMaintenanceMode,
    parseProjectMemoryReadStrategy,
    parseReviewCycleAction,
    parseReviewTypeList,
    parseScopeBudgetAction,
    resolveBooleanSettingOption,
    validateWorkflowCompileGateCommand
} from './workflow-command-parsing';
import { isConfiguredCompileGateCommand } from './workflow-command-rendering';
import {
    cloneAutoBackupConfig,
    cloneProjectMemoryMaintenanceConfig,
    cloneReviewDelegationConfig,
    cloneTaskResetConfig
} from './workflow-command-state';
import type {
    ParsedOptionsRecord,
    ResolvedWorkflowBooleanSetting,
    WorkflowFileConfigData
} from './workflow-command-types';

type BooleanSetting = ResolvedWorkflowBooleanSetting | null;

function resolveSwitch(
    options: ParsedOptionsRecord,
    canonicalKey: string,
    canonicalFlag: string,
    aliasKey: string,
    aliasFlag: string
): BooleanSetting {
    return resolveBooleanSettingOption({ parsedOptions: options, canonicalKey, aliasKey, canonicalFlag, aliasFlag });
}

/** Resolved together before any section is updated: a conflicting alias is refused ahead of every other invalid value. */
export function resolveSectionSwitches(options: ParsedOptionsRecord) {
    return {
        fullSuite: resolveSwitch(options, 'fullSuiteEnabled', '--task-test-enabled', 'fullSuiteAlias', '--task-tests'),
        scopeBudget: resolveSwitch(options, 'scopeBudgetEnabled', '--scope-budget-enabled', 'scopeBudgetAlias', '--scope-budget'),
        noDelegate: resolveSwitch(options, 'reviewDelegationNoDelegate', '--review-delegation-no-delegate', 'noDelegateAlias', '--no-delegate'),
        reviewCycle: resolveSwitch(options, 'reviewCycleEnabled', '--review-cycle-enabled', 'reviewCycleAlias', '--review-cycle'),
        reviewCycleAutoSplit: resolveSwitch(options, 'reviewCycleAutoSplitEnabled', '--review-cycle-auto-split-enabled', 'reviewCycleAutoSplitAlias', '--review-cycle-auto-split'),
        projectMemory: resolveSwitch(options, 'projectMemoryEnabled', '--project-memory-enabled', 'projectMemoryAlias', '--project-memory'),
        taskReset: resolveSwitch(options, 'taskResetEnabled', '--task-reset-enabled', 'taskResetAlias', '--task-reset'),
        autoBackup: resolveSwitch(options, 'autoBackupEnabled', '--auto-backup-enabled', 'autoBackupAlias', '--auto-backup'),
        optionalChecks: resolveSwitch(options, 'optionalChecksEnabled', '--optional-checks-enabled', 'optionalChecksAlias', '--optional-checks')
    };
}

function applyTaskTestCommandSettings(
    fullSuite: FullSuiteValidationConfig,
    options: ParsedOptionsRecord,
    enabledSetting: BooleanSetting,
    changedFields: string[]
): void {
    if (enabledSetting) {
        fullSuite.enabled = parseBooleanText(enabledSetting.value, enabledSetting.flagName);
        changedFields.push('full_suite_validation.enabled');
    }
    if (typeof options.fullSuiteCommand === 'string') {
        const command = options.fullSuiteCommand.trim();
        if (!command) {
            throw new Error('--task-test-command must not be empty.');
        }
        fullSuite.command = command;
        changedFields.push('full_suite_validation.command');
    }
    if (options.fullSuiteReportFiles !== undefined) {
        if (typeof options.fullSuiteReportFiles !== 'string' || Buffer.byteLength(options.fullSuiteReportFiles) > 1024 * 1024)
            throw new Error('--task-test-report-files requires a bounded JSON array; use [] to clear it.');
        fullSuite.report_files = parseValidationReportFiles(JSON.parse(options.fullSuiteReportFiles));
        changedFields.push('full_suite_validation.report_files');
    }
}

function applyTaskTestRunSettings(
    fullSuite: FullSuiteValidationConfig,
    options: ParsedOptionsRecord,
    changedFields: string[]
): void {
    if (typeof options.fullSuiteTimeoutMs === 'string') {
        fullSuite.timeout_ms = parseIntegerText(options.fullSuiteTimeoutMs, '--full-suite-timeout-ms', 1000);
        changedFields.push('full_suite_validation.timeout_ms');
    }
    if (typeof options.fullSuiteTimeoutBlocker === 'string') {
        fullSuite.timeout_blocker = parseBooleanText(options.fullSuiteTimeoutBlocker, '--full-suite-timeout-blocker');
        changedFields.push('full_suite_validation.timeout_blocker');
    }
    if (typeof options.fullSuiteTimeoutRetryCount === 'string') {
        fullSuite.timeout_retry_count = parseIntegerText(
            options.fullSuiteTimeoutRetryCount,
            '--full-suite-timeout-retry-count',
            0,
            FULL_SUITE_TIMEOUT_RETRY_COUNT_MAX
        );
        changedFields.push('full_suite_validation.timeout_retry_count');
    }
    if (typeof options.fullSuiteGreenSummaryMaxLines === 'string') {
        fullSuite.green_summary_max_lines = parseIntegerText(
            options.fullSuiteGreenSummaryMaxLines,
            '--full-suite-green-summary-max-lines',
            1
        );
        changedFields.push('full_suite_validation.green_summary_max_lines');
    }
    if (typeof options.fullSuiteRedFailureChunkLines === 'string') {
        fullSuite.red_failure_chunk_lines = parseIntegerText(
            options.fullSuiteRedFailureChunkLines,
            '--full-suite-red-failure-chunk-lines',
            10
        );
        changedFields.push('full_suite_validation.red_failure_chunk_lines');
    }
    if (typeof options.fullSuiteOutOfScopeFailurePolicy === 'string') {
        fullSuite.out_of_scope_failure_policy = parseOutOfScopeFailurePolicy(options.fullSuiteOutOfScopeFailurePolicy);
        changedFields.push('full_suite_validation.out_of_scope_failure_policy');
    }
    if (typeof options.fullSuitePlacement === 'string') {
        fullSuite.placement = parseFullSuitePlacement(options.fullSuitePlacement);
        changedFields.push('full_suite_validation.placement');
    }
}

/** The compile command is checked against the task-test command, so both commands are applied together. */
export function applyValidationCommandSettings(
    nextConfig: WorkflowFileConfigData,
    options: ParsedOptionsRecord,
    taskTestsSetting: BooleanSetting,
    changedFields: string[]
): void {
    const fullSuite = nextConfig.full_suite_validation;
    const compileGate = normalizeCompileGateConfig(nextConfig.compile_gate);
    applyTaskTestCommandSettings(fullSuite, options, taskTestsSetting, changedFields);
    if (typeof options.taskTestSelectionRequireOperatorConfirmation === 'string') {
        nextConfig.task_test_selection = {
            require_operator_confirmation: parseBooleanText(
                options.taskTestSelectionRequireOperatorConfirmation,
                '--task-test-selection-require-operator-confirmation'
            )
        };
        changedFields.push('task_test_selection.require_operator_confirmation');
    }
    if (typeof options.compileGateCommand === 'string') {
        const command = options.compileGateCommand.trim();
        if (!command) {
            throw new Error('--compile-gate-command must not be empty.');
        }
        validateWorkflowCompileGateCommand(command, fullSuite.command);
        compileGate.command = command;
        changedFields.push('compile_gate.command');
    }
    if (options.baselineChecks !== undefined) {
        if (typeof options.baselineChecks !== 'string' || Buffer.byteLength(options.baselineChecks) > 64 * 1024)
            throw new Error('--baseline-checks requires a bounded JSON array of literal commands; use [] to clear it.');
        let commands: unknown;
        try { commands = JSON.parse(options.baselineChecks); }
        catch { throw new Error('--baseline-checks requires a JSON array of literal commands; use [] to clear it.'); }
        nextConfig[BASELINE_CHECKS_CONFIG_KEY] = { commands: parseBaselineCheckCommands(commands, '--baseline-checks') };
        changedFields.push(`${BASELINE_CHECKS_CONFIG_KEY}.commands`);
    }
    applyTaskTestRunSettings(fullSuite, options, changedFields);
    if (isConfiguredCompileGateCommand(compileGate.command)) {
        validateWorkflowCompileGateCommand(compileGate.command, fullSuite.command);
    }
    nextConfig.compile_gate = compileGate;
}

export function applyReviewPolicySettings(
    nextConfig: WorkflowFileConfigData,
    options: ParsedOptionsRecord,
    noDelegateSetting: BooleanSetting,
    changedFields: string[]
): void {
    if (typeof options.reviewExecutionPolicy === 'string') {
        nextConfig.review_execution_policy = {
            mode: normalizeReviewExecutionPolicyMode(options.reviewExecutionPolicy, '--review-execution-policy')
        };
        changedFields.push('review_execution_policy.mode');
    }
    const reviewDelegation = cloneReviewDelegationConfig(
        normalizeReviewDelegationConfig(nextConfig.review_delegation ?? buildDefaultWorkflowConfig().review_delegation)
    );
    if (noDelegateSetting) {
        reviewDelegation.no_delegate = parseBooleanText(noDelegateSetting.value, noDelegateSetting.flagName);
        changedFields.push('review_delegation.no_delegate');
    }
    nextConfig.review_delegation = reviewDelegation;
}

const SCOPE_BUDGET_LIMITS = [
    {
        legacy: { key: 'max_files', option: 'scopeBudgetMaxFiles', flag: '--scope-budget-max-files' },
        warning: { key: 'warn_files', option: 'scopeBudgetWarnFiles', flag: '--scope-budget-warn-files' },
        blocking: { key: 'block_files', option: 'scopeBudgetBlockFiles', flag: '--scope-budget-block-files' }
    },
    {
        legacy: { key: 'max_changed_lines', option: 'scopeBudgetMaxChangedLines', flag: '--scope-budget-max-changed-lines' },
        warning: { key: 'warn_changed_lines', option: 'scopeBudgetWarnChangedLines', flag: '--scope-budget-warn-changed-lines' },
        blocking: { key: 'block_changed_lines', option: 'scopeBudgetBlockChangedLines', flag: '--scope-budget-block-changed-lines' }
    },
    {
        legacy: { key: 'max_required_reviews', option: 'scopeBudgetMaxRequiredReviews', flag: '--scope-budget-max-required-reviews' },
        warning: { key: 'warn_required_reviews', option: 'scopeBudgetWarnRequiredReviews', flag: '--scope-budget-warn-required-reviews' },
        blocking: { key: 'block_required_reviews', option: 'scopeBudgetBlockRequiredReviews', flag: '--scope-budget-block-required-reviews' }
    },
    {
        legacy: { key: 'max_review_tokens', option: 'scopeBudgetMaxReviewTokens', flag: '--scope-budget-max-review-tokens' },
        warning: { key: 'warn_review_tokens', option: 'scopeBudgetWarnReviewTokens', flag: '--scope-budget-warn-review-tokens' },
        blocking: { key: 'block_review_tokens', option: 'scopeBudgetBlockReviewTokens', flag: '--scope-budget-block-review-tokens' }
    }
] as const;
type ScopeBudgetLimit = typeof SCOPE_BUDGET_LIMITS[number];

function applyLegacyScopeBudgetLimit(guard: ScopeBudgetGuardConfig, limit: ScopeBudgetLimit, value: number): void {
    guard[limit.legacy.key] = value;
    if (guard.action === 'BLOCK_FOR_SPLIT') {
        guard[limit.blocking.key] = value;
        if (guard[limit.warning.key] >= value && value > 1) {
            guard[limit.warning.key] = value - 1;
        }
        return;
    }
    guard[limit.warning.key] = value;
    if (guard[limit.blocking.key] <= value) {
        guard[limit.blocking.key] = value + 1;
    }
}

export function buildNextScopeBudgetGuard(
    configured: ScopeBudgetGuardConfig | undefined,
    options: ParsedOptionsRecord,
    enabledSetting: BooleanSetting,
    changedFields: string[]
): ScopeBudgetGuardConfig {
    const guard = normalizeScopeBudgetGuardConfig(configured);
    if (enabledSetting) {
        guard.enabled = parseBooleanText(enabledSetting.value, enabledSetting.flagName);
        changedFields.push('scope_budget_guard.enabled');
    }
    if (typeof options.scopeBudgetAction === 'string') {
        guard.action = parseScopeBudgetAction(options.scopeBudgetAction);
        changedFields.push('scope_budget_guard.action');
    }
    if (typeof options.scopeBudgetProfiles === 'string') {
        guard.profiles = parseProfileList(options.scopeBudgetProfiles);
        changedFields.push('scope_budget_guard.profiles');
    }
    // Every legacy maximum comes first, so an explicit warning or blocking threshold overrides what it implies.
    for (const limit of SCOPE_BUDGET_LIMITS) {
        const value = options[limit.legacy.option];
        if (typeof value !== 'string') continue;
        applyLegacyScopeBudgetLimit(guard, limit, parseIntegerText(value, limit.legacy.flag, 1));
        changedFields.push(`scope_budget_guard.${limit.legacy.key}`);
    }
    for (const { legacy, warning, blocking } of SCOPE_BUDGET_LIMITS) {
        const warningValue = options[warning.option];
        if (typeof warningValue === 'string') {
            guard[warning.key] = parseIntegerText(warningValue, warning.flag, 1);
            guard[legacy.key] = guard[warning.key];
            changedFields.push(`scope_budget_guard.${warning.key}`);
        }
        const blockingValue = options[blocking.option];
        if (typeof blockingValue === 'string') {
            guard[blocking.key] = parseIntegerText(blockingValue, blocking.flag, 1);
            changedFields.push(`scope_budget_guard.${blocking.key}`);
        }
    }
    return guard;
}

export function buildNextReviewCycleGuard(
    configured: ReviewCycleGuardConfig | undefined,
    options: ParsedOptionsRecord,
    enabledSetting: BooleanSetting,
    autoSplitSetting: BooleanSetting,
    changedFields: string[]
): ReviewCycleGuardConfig {
    const guard = normalizeReviewCycleGuardConfig(configured);
    if (enabledSetting) {
        guard.enabled = parseBooleanText(enabledSetting.value, enabledSetting.flagName);
        changedFields.push('review_cycle_guard.enabled');
    }
    if (typeof options.reviewCycleAction === 'string') {
        guard.action = parseReviewCycleAction(options.reviewCycleAction);
        changedFields.push('review_cycle_guard.action');
    }
    if (typeof options.reviewCycleMaxFailedNonTestReviews === 'string') {
        guard.max_failed_non_test_reviews = parseIntegerText(
            options.reviewCycleMaxFailedNonTestReviews,
            '--review-cycle-max-failed-non-test-reviews',
            1
        );
        changedFields.push('review_cycle_guard.max_failed_non_test_reviews');
    }
    if (typeof options.reviewCycleMaxTotalNonTestReviews === 'string') {
        guard.max_total_non_test_reviews = parseIntegerText(
            options.reviewCycleMaxTotalNonTestReviews,
            '--review-cycle-max-total-non-test-reviews',
            1
        );
        changedFields.push('review_cycle_guard.max_total_non_test_reviews');
    }
    if (typeof options.reviewCycleExcludedReviewTypes === 'string') {
        guard.excluded_review_types = parseReviewTypeList(
            options.reviewCycleExcludedReviewTypes,
            '--review-cycle-excluded-review-types'
        );
        changedFields.push('review_cycle_guard.excluded_review_types');
    }
    if (autoSplitSetting) {
        guard.auto_split_enabled = parseBooleanText(autoSplitSetting.value, autoSplitSetting.flagName);
        changedFields.push('review_cycle_guard.auto_split_enabled');
    }
    return guard;
}

export function buildNextProjectMemoryMaintenance(
    configured: ProjectMemoryMaintenanceConfig | undefined,
    options: ParsedOptionsRecord,
    enabledSetting: BooleanSetting,
    changedFields: string[]
): ProjectMemoryMaintenanceConfig {
    const maintenance = cloneProjectMemoryMaintenanceConfig(
        configured ?? buildDefaultWorkflowConfig().project_memory_maintenance
    );
    if (enabledSetting) {
        maintenance.enabled = parseBooleanText(enabledSetting.value, enabledSetting.flagName);
        changedFields.push('project_memory_maintenance.enabled');
    }
    if (typeof options.projectMemoryMode === 'string') {
        maintenance.mode = parseProjectMemoryMaintenanceMode(options.projectMemoryMode);
        changedFields.push('project_memory_maintenance.mode');
    }
    if (typeof options.projectMemoryRunBeforeFinalCloseout === 'string') {
        maintenance.run_before_final_closeout = parseBooleanText(
            options.projectMemoryRunBeforeFinalCloseout,
            '--project-memory-run-before-final-closeout'
        );
        changedFields.push('project_memory_maintenance.run_before_final_closeout');
    }
    if (typeof options.projectMemoryRequireUserApprovalForWrites === 'string') {
        maintenance.require_user_approval_for_writes = parseBooleanText(
            options.projectMemoryRequireUserApprovalForWrites,
            '--project-memory-require-user-approval-for-writes'
        );
        changedFields.push('project_memory_maintenance.require_user_approval_for_writes');
    }
    if (typeof options.projectMemoryMaxCompactSummaryChars === 'string') {
        maintenance.max_compact_summary_chars = parseIntegerText(
            options.projectMemoryMaxCompactSummaryChars,
            '--project-memory-max-compact-summary-chars',
            2000
        );
        changedFields.push('project_memory_maintenance.max_compact_summary_chars');
    }
    if (typeof options.projectMemoryReadStrategy === 'string') {
        maintenance.read_strategy = parseProjectMemoryReadStrategy(options.projectMemoryReadStrategy);
        changedFields.push('project_memory_maintenance.read_strategy');
    }
    if (typeof options.projectMemoryImpactArtifactRetentionDays === 'string') {
        maintenance.impact_artifact_retention_days = parseIntegerText(
            options.projectMemoryImpactArtifactRetentionDays,
            '--project-memory-impact-artifact-retention-days',
            1
        );
        changedFields.push('project_memory_maintenance.impact_artifact_retention_days');
    }
    return maintenance;
}

export function applyTaskPermissionSettings(
    nextConfig: WorkflowFileConfigData,
    options: ParsedOptionsRecord,
    taskResetSetting: BooleanSetting,
    changedFields: string[]
): void {
    const taskReset = cloneTaskResetConfig(nextConfig.task_reset ?? buildDefaultWorkflowConfig().task_reset);
    if (taskResetSetting) {
        taskReset.enabled = parseBooleanText(taskResetSetting.value, taskResetSetting.flagName);
        changedFields.push('task_reset.enabled');
    }
    nextConfig.task_reset = taskReset;
    const localCommitSetting = resolveSwitch(
        options, 'localCommitEnabled', '--local-commit-enabled', 'localCommitAlias', '--local-commit'
    );
    if (localCommitSetting) {
        nextConfig.local_commit = { enabled: parseBooleanText(localCommitSetting.value, localCommitSetting.flagName) };
        changedFields.push('local_commit.enabled');
    }
}

export function buildNextAutoBackup(
    configured: AutoBackupConfig | undefined,
    options: ParsedOptionsRecord,
    enabledSetting: BooleanSetting,
    changedFields: string[]
): AutoBackupConfig {
    const autoBackup = cloneAutoBackupConfig(
        normalizeAutoBackupConfig(configured ?? buildDefaultWorkflowConfig().auto_backup)
    );
    if (enabledSetting) {
        autoBackup.enabled = parseBooleanText(enabledSetting.value, enabledSetting.flagName);
        changedFields.push('auto_backup.enabled');
    }
    if (typeof options.autoBackupIntervalDays === 'string') {
        autoBackup.interval_days = parseIntegerText(options.autoBackupIntervalDays, '--auto-backup-interval-days', 1);
        changedFields.push('auto_backup.interval_days');
    }
    if (typeof options.autoBackupKeepLatest === 'string') {
        autoBackup.keep_latest = parseIntegerText(options.autoBackupKeepLatest, '--auto-backup-keep-latest', 1);
        changedFields.push('auto_backup.keep_latest');
    }
    return autoBackup;
}
