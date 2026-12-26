import { normalizeTaskValidationConfigNames } from '../../core/task-validation-names';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { UNCONFIGURED_COMPILE_GATE_COMMAND } from '../../core/constants';
import { compactSettingsFromConfig } from '../../core/compact/setting-definitions';
import {
    isExactLegacyProjectMemoryGeneratedDefault,
    normalizeFullSuiteValidationPlacement
} from '../../core/workflow-config';
import { isArchivedShippedOptionalQualityChecksDefault } from '../../core/optional-quality-checks';
import { toPlainRecord } from '../shared/helpers';
import {
    COMPATIBILITY_ALLOWED_TOP_LEVEL_KEY_SETS,
    COMPATIBILITY_AUTO_BACKUP_KEYS,
    COMPATIBILITY_COMPILE_GATE_KEYS,
    COMPATIBILITY_FULL_SUITE_VALIDATION_KEYS,
    COMPATIBILITY_FULL_SUITE_VALIDATION_OPTIONAL_KEYS,
    COMPATIBILITY_FULL_SUITE_VALIDATION_REQUIRED_KEYS,
    COMPATIBILITY_LOCAL_COMMIT_KEYS,
    COMPATIBILITY_OPTIONAL_QUALITY_CHECK_RULE_OPTIONAL_KEYS,
    COMPATIBILITY_OPTIONAL_QUALITY_CHECK_RULE_REQUIRED_KEYS,
    COMPATIBILITY_OPTIONAL_QUALITY_CHECKS_KEYS,
    COMPATIBILITY_ORCHESTRATOR_WORK_POLICY_KEYS,
    COMPATIBILITY_PROJECT_MEMORY_MAINTENANCE_KEYS,
    COMPATIBILITY_REVIEW_CYCLE_GUARD_KEYS,
    COMPATIBILITY_REVIEW_DELEGATION_KEYS,
    COMPATIBILITY_REVIEW_EXECUTION_POLICY_KEYS,
    COMPATIBILITY_SCOPE_BUDGET_GUARD_KEYS,
    COMPATIBILITY_TASK_RESET_KEYS,
    COMPATIBILITY_TASK_TEST_SELECTION_KEYS,
    COMPATIBILITY_TOP_LEVEL_KEYS,
    SAFE_FULL_SUITE_COMPATIBILITY_COMMANDS,
    SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE,
    hasCompatibleOptionalQualityRuleScopeFilters,
    hasExactOwnKeys,
    hasOwnKey,
    hasRequiredOwnKeysAndOnlyOptionalKeys,
    hasSupportedScopeBudgetGuardKeys,
    includesEvery,
    isSubsetOf,
    normalizeStringList,
    numberAtMost,
    numberEquals,
    scopeBudgetMaxRequiredReviewsAtMostCompatibilityLimit
} from './workflow-config-work-compatibility-primitives';

function isExactDefaultOptionalQualityChecksCompatibilityBaseline(input: unknown): boolean {
    return matchesOptionalQualityChecksDefault(input,
        SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE.optional_quality_checks as unknown as Record<string, unknown>)
        || isArchivedShippedOptionalQualityChecksDefault(input);
}

function matchesOptionalQualityChecksDefault(input: unknown, defaultOptionalQualityChecks: Record<string, unknown>): boolean {
    const optionalQualityChecks = toPlainRecord(input);
    const rules = optionalQualityChecks && Array.isArray(optionalQualityChecks.rules)
        ? optionalQualityChecks.rules
        : null;
    const defaultRules = Array.isArray(defaultOptionalQualityChecks.rules)
        ? defaultOptionalQualityChecks.rules
        : null;
    if (
        !optionalQualityChecks
        || !hasExactOwnKeys(defaultOptionalQualityChecks, COMPATIBILITY_OPTIONAL_QUALITY_CHECKS_KEYS)
        || !hasExactOwnKeys(optionalQualityChecks, COMPATIBILITY_OPTIONAL_QUALITY_CHECKS_KEYS)
        || optionalQualityChecks.enabled !== true
        || !rules
        || !defaultRules
        || optionalQualityChecks.baseline_version !== defaultOptionalQualityChecks.baseline_version
        || !numberEquals(
            optionalQualityChecks,
            'review_failure_cadence_interval',
            defaultOptionalQualityChecks.review_failure_cadence_interval
        )
        || rules.length !== defaultRules.length
    ) {
        return false;
    }
    return rules.every((rawRule, index) => {
        const rule = toPlainRecord(rawRule);
        const defaultRule = toPlainRecord(defaultRules[index]);
        return !!rule
            && !!defaultRule
            && hasRequiredOwnKeysAndOnlyOptionalKeys(
                defaultRule,
                COMPATIBILITY_OPTIONAL_QUALITY_CHECK_RULE_REQUIRED_KEYS,
                COMPATIBILITY_OPTIONAL_QUALITY_CHECK_RULE_OPTIONAL_KEYS
            )
            && hasRequiredOwnKeysAndOnlyOptionalKeys(
                rule,
                COMPATIBILITY_OPTIONAL_QUALITY_CHECK_RULE_REQUIRED_KEYS,
                COMPATIBILITY_OPTIONAL_QUALITY_CHECK_RULE_OPTIONAL_KEYS
            )
            && rule.enabled === defaultRule.enabled
            && rule.id === defaultRule.id
            && rule.title === defaultRule.title
            && rule.prompt === defaultRule.prompt
            && hasCompatibleOptionalQualityRuleScopeFilters(rule, defaultRule);
    });
}

type BaselineSectionKey = Extract<keyof typeof SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE, string>;

function baselineSection(key: BaselineSectionKey): Record<string, unknown> {
    return SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE[key] as unknown as Record<string, unknown>;
}

/** An absent optional section is compatible; a present one needs exactly the known keys and a compatible value. */
function isCompatibleOptionalSection(
    config: Record<string, unknown>,
    key: BaselineSectionKey,
    sectionKeys: readonly string[],
    hasCompatibleValue: (section: Record<string, unknown>, defaults: Record<string, unknown>) => boolean
): boolean {
    if (!hasOwnKey(config, key)) return true;
    const section = toPlainRecord(config[key]);
    const defaults = baselineSection(key);
    return !!section
        && hasExactOwnKeys(defaults, sectionKeys)
        && hasExactOwnKeys(section, sectionKeys)
        && hasCompatibleValue(section, defaults);
}

function isCompatibleFullSuiteValidation(input: unknown): boolean {
    const fullSuiteValidation = toPlainRecord(input);
    if (!fullSuiteValidation) {
        return false;
    }
    const outOfScopeFailurePolicy = String(
        fullSuiteValidation.out_of_scope_failure_policy || ''
    ).trim().toUpperCase();
    const command = String(fullSuiteValidation.command || '').trim();
    const defaultFullSuiteValidation = baselineSection('full_suite_validation');
    if (
        !hasExactOwnKeys(defaultFullSuiteValidation, COMPATIBILITY_FULL_SUITE_VALIDATION_KEYS)
        || !hasRequiredOwnKeysAndOnlyOptionalKeys(
            fullSuiteValidation,
            COMPATIBILITY_FULL_SUITE_VALIDATION_REQUIRED_KEYS,
            COMPATIBILITY_FULL_SUITE_VALIDATION_OPTIONAL_KEYS
        )
        || typeof fullSuiteValidation.enabled !== 'boolean'
        || outOfScopeFailurePolicy !== 'AUDIT_AND_BLOCK'
        || !numberEquals(fullSuiteValidation, 'timeout_ms', defaultFullSuiteValidation.timeout_ms)
        || !numberEquals(fullSuiteValidation, 'green_summary_max_lines', defaultFullSuiteValidation.green_summary_max_lines)
        || !numberEquals(fullSuiteValidation, 'red_failure_chunk_lines', defaultFullSuiteValidation.red_failure_chunk_lines)
    ) {
        return false;
    }
    if (!SAFE_FULL_SUITE_COMPATIBILITY_COMMANDS.has(command)) {
        return false;
    }
    if (hasOwnKey(fullSuiteValidation, 'placement')) {
        try {
            const placement = normalizeFullSuiteValidationPlacement(fullSuiteValidation.placement, {
                rejectInvalidExplicit: true
            });
            if (placement !== defaultFullSuiteValidation.placement) {
                return false;
            }
        } catch {
            return false;
        }
    }
    if (
        hasOwnKey(fullSuiteValidation, 'timeout_blocker')
        && fullSuiteValidation.timeout_blocker !== defaultFullSuiteValidation.timeout_blocker
    ) {
        return false;
    }
    if (
        hasOwnKey(fullSuiteValidation, 'timeout_retry_count')
        && !numberEquals(fullSuiteValidation, 'timeout_retry_count', defaultFullSuiteValidation.timeout_retry_count)
    ) {
        return false;
    }
    if (fullSuiteValidation.enabled === true && typeof fullSuiteValidation.command !== 'string') {
        return false;
    }
    return true;
}

function isCompatibleScopeBudgetGuard(input: unknown): boolean {
    const scopeBudgetGuard = toPlainRecord(input);
    const defaultScopeBudgetGuard = baselineSection('scope_budget_guard');
    const scopeBudgetGuardAction = String(scopeBudgetGuard?.action || '').trim().toUpperCase();
    if (
        !scopeBudgetGuard
        || !hasExactOwnKeys(defaultScopeBudgetGuard, COMPATIBILITY_SCOPE_BUDGET_GUARD_KEYS)
        || !hasSupportedScopeBudgetGuardKeys(scopeBudgetGuard)
        || scopeBudgetGuard.enabled !== true
        || !['WARN_ONLY', 'BLOCK_FOR_SPLIT'].includes(scopeBudgetGuardAction)
        || !includesEvery(
            normalizeStringList(scopeBudgetGuard.profiles),
            normalizeStringList(defaultScopeBudgetGuard.profiles)
        )
        || !numberAtMost(scopeBudgetGuard, 'max_files', defaultScopeBudgetGuard.max_files)
        || !numberAtMost(scopeBudgetGuard, 'max_changed_lines', defaultScopeBudgetGuard.max_changed_lines)
        || !scopeBudgetMaxRequiredReviewsAtMostCompatibilityLimit(scopeBudgetGuard)
        || !numberAtMost(scopeBudgetGuard, 'max_review_tokens', defaultScopeBudgetGuard.max_review_tokens)
    ) {
        return false;
    }
    if (hasExactOwnKeys(scopeBudgetGuard, COMPATIBILITY_SCOPE_BUDGET_GUARD_KEYS)) {
        if (
            !numberAtMost(scopeBudgetGuard, 'warn_files', defaultScopeBudgetGuard.warn_files)
            || !numberAtMost(scopeBudgetGuard, 'block_files', defaultScopeBudgetGuard.block_files)
            || !numberAtMost(scopeBudgetGuard, 'warn_changed_lines', defaultScopeBudgetGuard.warn_changed_lines)
            || !numberAtMost(scopeBudgetGuard, 'block_changed_lines', defaultScopeBudgetGuard.block_changed_lines)
            || !numberAtMost(scopeBudgetGuard, 'warn_required_reviews', defaultScopeBudgetGuard.warn_required_reviews)
            || !numberAtMost(scopeBudgetGuard, 'block_required_reviews', defaultScopeBudgetGuard.block_required_reviews)
            || !numberAtMost(scopeBudgetGuard, 'warn_review_tokens', defaultScopeBudgetGuard.warn_review_tokens)
            || !numberAtMost(scopeBudgetGuard, 'block_review_tokens', defaultScopeBudgetGuard.block_review_tokens)
        ) {
            return false;
        }
    }
    return true;
}

function isCompatibleReviewCycleGuard(input: unknown): boolean {
    const reviewCycleGuard = toPlainRecord(input);
    const defaultReviewCycleGuard = baselineSection('review_cycle_guard');
    if (
        !reviewCycleGuard
        || !hasExactOwnKeys(defaultReviewCycleGuard, COMPATIBILITY_REVIEW_CYCLE_GUARD_KEYS)
        || !hasExactOwnKeys(reviewCycleGuard, COMPATIBILITY_REVIEW_CYCLE_GUARD_KEYS)
        || reviewCycleGuard.enabled !== true
        || String(reviewCycleGuard.action || '').trim().toUpperCase() !== 'BLOCK_FOR_OPERATOR_DECISION'
        || !numberAtMost(reviewCycleGuard, 'max_failed_non_test_reviews', defaultReviewCycleGuard.max_failed_non_test_reviews)
        || !numberAtMost(reviewCycleGuard, 'max_total_non_test_reviews', defaultReviewCycleGuard.max_total_non_test_reviews)
        || !isSubsetOf(
            normalizeStringList(reviewCycleGuard.excluded_review_types),
            normalizeStringList(defaultReviewCycleGuard.excluded_review_types)
        )
        || typeof reviewCycleGuard.auto_split_enabled !== 'boolean'
    ) {
        return false;
    }
    return true;
}

function isCompatibleProjectMemoryMaintenance(input: unknown): boolean {
    const projectMemoryMaintenance = toPlainRecord(input);
    const defaultProjectMemoryMaintenance = baselineSection('project_memory_maintenance');
    const hasCurrentProjectMemoryMaintenance = !!projectMemoryMaintenance
        && projectMemoryMaintenance.enabled === true
        && String(projectMemoryMaintenance.mode || '').trim().toLowerCase() === 'update';
    const hasLegacyProjectMemoryMaintenance = isExactLegacyProjectMemoryGeneratedDefault(projectMemoryMaintenance);
    if (
        !projectMemoryMaintenance
        || !hasExactOwnKeys(defaultProjectMemoryMaintenance, COMPATIBILITY_PROJECT_MEMORY_MAINTENANCE_KEYS)
        || !hasExactOwnKeys(projectMemoryMaintenance, COMPATIBILITY_PROJECT_MEMORY_MAINTENANCE_KEYS)
        || (!hasCurrentProjectMemoryMaintenance && !hasLegacyProjectMemoryMaintenance)
        || projectMemoryMaintenance.run_before_final_closeout !== true
        || typeof projectMemoryMaintenance.require_user_approval_for_writes !== 'boolean'
        || !numberEquals(
            projectMemoryMaintenance,
            'max_compact_summary_chars',
            defaultProjectMemoryMaintenance.max_compact_summary_chars
        )
        || String(projectMemoryMaintenance.read_strategy || '').trim().toLowerCase()
            !== String(defaultProjectMemoryMaintenance.read_strategy || '').trim().toLowerCase()
        || !numberEquals(
            projectMemoryMaintenance,
            'impact_artifact_retention_days',
            defaultProjectMemoryMaintenance.impact_artifact_retention_days
        )
    ) {
        return false;
    }
    return true;
}

function isCompatibleTaskTestSelection(input: unknown): boolean {
    const taskTestSelection = toPlainRecord(input);
    const defaultTaskTestSelection = baselineSection('task_test_selection');
    return !!taskTestSelection
        && hasExactOwnKeys(defaultTaskTestSelection, COMPATIBILITY_TASK_TEST_SELECTION_KEYS)
        && defaultTaskTestSelection.require_operator_confirmation === false
        && hasRequiredOwnKeysAndOnlyOptionalKeys(taskTestSelection, [], COMPATIBILITY_TASK_TEST_SELECTION_KEYS)
        && (!hasOwnKey(taskTestSelection, 'require_operator_confirmation')
            || typeof taskTestSelection.require_operator_confirmation === 'boolean');
}

function isCompatibleParentAudit(input: unknown): boolean {
    const parentAudit = toPlainRecord(input);
    return !!parentAudit && hasExactOwnKeys(parentAudit, ['enabled']) && typeof parentAudit.enabled === 'boolean';
}

function isReadableCompactSection(input: unknown): boolean {
    try {
        compactSettingsFromConfig(input);
        return true;
    } catch {
        return false;
    }
}

function isSafeIgnoredWorkflowConfigCompatibilityBaseline(config: Record<string, unknown>): boolean {
    config = normalizeTaskValidationConfigNames(config);
    return hasExactOwnKeys(SAFE_WORKFLOW_CONFIG_COMPATIBILITY_BASELINE as unknown as Record<string, unknown>, COMPATIBILITY_TOP_LEVEL_KEYS)
        && COMPATIBILITY_ALLOWED_TOP_LEVEL_KEY_SETS.some((keySet) => hasExactOwnKeys(config, keySet))
        && (!hasOwnKey(config, 'compact') || isReadableCompactSection(config.compact))
        && isCompatibleFullSuiteValidation(config.full_suite_validation)
        && isCompatibleOptionalSection(config, 'compile_gate', COMPATIBILITY_COMPILE_GATE_KEYS,
            section => String(section.command || '').trim() === UNCONFIGURED_COMPILE_GATE_COMMAND)
        && isCompatibleOptionalSection(config, 'review_execution_policy', COMPATIBILITY_REVIEW_EXECUTION_POLICY_KEYS,
            section => ['code_first_optional', 'strict_sequential'].includes(String(section.mode || '').trim().toLowerCase()))
        && isCompatibleOptionalSection(config, 'review_delegation', COMPATIBILITY_REVIEW_DELEGATION_KEYS,
            section => section.no_delegate === false)
        && isCompatibleScopeBudgetGuard(config.scope_budget_guard)
        && isCompatibleReviewCycleGuard(config.review_cycle_guard)
        && isCompatibleProjectMemoryMaintenance(config.project_memory_maintenance)
        && isCompatibleOptionalSection(config, 'task_reset', COMPATIBILITY_TASK_RESET_KEYS, section => section.enabled === false)
        && isCompatibleOptionalSection(config, 'local_commit', COMPATIBILITY_LOCAL_COMMIT_KEYS, section => section.enabled === false)
        && (!hasOwnKey(config, 'task_test_selection') || isCompatibleTaskTestSelection(config.task_test_selection))
        && (!hasOwnKey(config, 'parent_audit') || isCompatibleParentAudit(config.parent_audit))
        && isCompatibleOptionalSection(config, 'auto_backup', COMPATIBILITY_AUTO_BACKUP_KEYS,
            (section, defaults) => section.enabled === false
                && numberEquals(section, 'interval_days', defaults.interval_days)
                && numberEquals(section, 'keep_latest', defaults.keep_latest))
        && (!hasOwnKey(config, 'optional_quality_checks')
            || isExactDefaultOptionalQualityChecksCompatibilityBaseline(config.optional_quality_checks))
        && isCompatibleOptionalSection(config, 'orchestrator_work_policy', COMPATIBILITY_ORCHESTRATOR_WORK_POLICY_KEYS,
            section => String(section.mode || '').trim().toLowerCase() === 'deny_agent_entry');
}

export function hasUnsafeIgnoredWorkflowConfigCompatibilityBaseline(
    repoRoot: string,
    relativePath: string,
    expectedSha256?: string
): boolean {
    try {
        const bytes = fs.readFileSync(path.join(repoRoot, ...relativePath.split('/')));
        if (expectedSha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== expectedSha256) return true;
        const parsed = JSON.parse(bytes.toString('utf8'));
        const config = toPlainRecord(parsed);
        if (!config) {
            return true;
        }
        return !isSafeIgnoredWorkflowConfigCompatibilityBaseline(config);
    } catch {
        return true;
    }
}
