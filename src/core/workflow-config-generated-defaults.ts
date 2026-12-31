import { cloneJsonValue, isPlainObject } from './config-merge';
import { isExactLegacyOptionalQualityChecksGeneratedDefault } from './optional-quality-checks';
import type { ReviewCycleGuardConfig } from './review-cycle-guard';
import { normalizeScopeBudgetGuardConfig } from './scope-budget-guard';
import type { ProjectMemoryMaintenanceConfig } from './workflow-config-contract';

const LEGACY_PROJECT_MEMORY_MAINTENANCE_GENERATED_DEFAULT: ProjectMemoryMaintenanceConfig = Object.freeze({
    enabled: false,
    mode: 'check',
    run_before_final_closeout: true,
    require_user_approval_for_writes: true,
    max_compact_summary_chars: 12000,
    read_strategy: 'index_first',
    impact_artifact_retention_days: 30
});

const LEGACY_SCOPE_BUDGET_GUARD_GENERATED_DEFAULT = Object.freeze({
    enabled: true,
    profiles: ['strict'],
    action: 'BLOCK_FOR_SPLIT',
    max_files: 12,
    max_changed_lines: 1200,
    max_required_reviews: 5,
    max_review_tokens: 50000
} as const);

const LEGACY_REVIEW_CYCLE_GUARD_GENERATED_DEFAULT: ReviewCycleGuardConfig = Object.freeze({
    enabled: true,
    action: 'BLOCK_FOR_OPERATOR_DECISION',
    max_failed_non_test_reviews: 15,
    max_total_non_test_reviews: 15,
    excluded_review_types: ['test'],
    auto_split_enabled: false
});

const PREVIOUS_REVIEW_CYCLE_GUARD_GENERATED_DEFAULT: ReviewCycleGuardConfig = Object.freeze({
    enabled: true,
    action: 'BLOCK_FOR_OPERATOR_DECISION',
    max_failed_non_test_reviews: 15,
    max_total_non_test_reviews: 30,
    excluded_review_types: ['test'],
    auto_split_enabled: true
});

export function findOwnCaseInsensitiveKey(record: Record<string, unknown>, expectedKey: string): string | undefined {
    return Object.keys(record).find((candidate) => candidate.toLowerCase() === expectedKey.toLowerCase());
}

function hasExactKeys(input: Record<string, unknown>, expected: object): boolean {
    const actualKeys = Object.keys(input).sort();
    const expectedKeys = Object.keys(expected).sort();
    return actualKeys.length === expectedKeys.length
        && expectedKeys.every((key, index) => actualKeys[index] === key);
}

export function isExactLegacyProjectMemoryGeneratedDefault(input: unknown): boolean {
    if (!isPlainObject(input)) {
        return false;
    }

    const expected = LEGACY_PROJECT_MEMORY_MAINTENANCE_GENERATED_DEFAULT as Record<string, unknown>;
    return hasExactKeys(input, expected)
        && Object.keys(expected).every((key) => input[key] === expected[key]);
}

export function isExactLegacyScopeBudgetGuardGeneratedDefault(input: unknown): boolean {
    if (!isPlainObject(input)) {
        return false;
    }

    const expected = LEGACY_SCOPE_BUDGET_GUARD_GENERATED_DEFAULT;
    return hasExactKeys(input, expected)
        && input.enabled === expected.enabled
        && input.action === expected.action
        && input.max_files === expected.max_files
        && input.max_changed_lines === expected.max_changed_lines
        && input.max_required_reviews === expected.max_required_reviews
        && input.max_review_tokens === expected.max_review_tokens
        && Array.isArray(input.profiles)
        && input.profiles.length === 1
        && input.profiles[0] === 'strict';
}

export function isExactLegacyReviewCycleGuardGeneratedDefault(input: unknown): boolean {
    if (!isPlainObject(input)) {
        return false;
    }

    return [
        LEGACY_REVIEW_CYCLE_GUARD_GENERATED_DEFAULT,
        PREVIOUS_REVIEW_CYCLE_GUARD_GENERATED_DEFAULT
    ].some((expected) => hasExactKeys(input, expected)
        && input.enabled === expected.enabled
        && input.action === expected.action
        && input.max_failed_non_test_reviews === expected.max_failed_non_test_reviews
        && input.max_total_non_test_reviews === expected.max_total_non_test_reviews
        && Array.isArray(input.excluded_review_types)
        && input.excluded_review_types.length === 1
        && input.excluded_review_types[0] === 'test'
        && input.auto_split_enabled === expected.auto_split_enabled);
}

/** Drops a section still equal to an earlier generated default, so the merge fills it from the current template. */
function dropGeneratedDefaultSection(
    existingConfig: Record<string, unknown>,
    section: string,
    isGeneratedDefault: (input: unknown) => boolean
): Record<string, unknown> {
    const sectionKey = findOwnCaseInsensitiveKey(existingConfig, section);
    if (sectionKey === undefined || !isGeneratedDefault(existingConfig[sectionKey])) {
        return existingConfig;
    }

    const migrated = cloneJsonValue(existingConfig);
    delete migrated[sectionKey];
    return migrated;
}

function hasTieredScopeBudgetGuardKeys(input: Record<string, unknown>): boolean {
    return [
        'warn_files',
        'block_files',
        'warn_changed_lines',
        'block_changed_lines',
        'warn_required_reviews',
        'block_required_reviews',
        'warn_review_tokens',
        'block_review_tokens'
    ].some((key) => Object.prototype.hasOwnProperty.call(input, key));
}

function migrateLegacyScopeBudgetGuardShape(existingConfig: Record<string, unknown>): Record<string, unknown> {
    const scopeBudgetKey = findOwnCaseInsensitiveKey(existingConfig, 'scope_budget_guard');
    if (scopeBudgetKey === undefined || !isPlainObject(existingConfig[scopeBudgetKey])) {
        return existingConfig;
    }
    const scopeBudgetGuard = existingConfig[scopeBudgetKey] as Record<string, unknown>;
    if (hasTieredScopeBudgetGuardKeys(scopeBudgetGuard)) {
        return existingConfig;
    }

    const migrated = cloneJsonValue(existingConfig);
    migrated[scopeBudgetKey] = normalizeScopeBudgetGuardConfig(scopeBudgetGuard);
    return migrated;
}

export function migrateLegacyOptionalQualityChecksGeneratedDefault(
    existingConfig: Record<string, unknown> | null
): Record<string, unknown> | null {
    if (!isPlainObject(existingConfig)) {
        return existingConfig;
    }

    const optionalChecksKey = findOwnCaseInsensitiveKey(existingConfig, 'optional_quality_checks');
    if (
        optionalChecksKey === undefined
        || !isExactLegacyOptionalQualityChecksGeneratedDefault(existingConfig[optionalChecksKey])
    ) {
        return existingConfig;
    }

    const migrated = cloneJsonValue(existingConfig);
    const migratedOptionalChecks = cloneJsonValue(migrated[optionalChecksKey]);
    if (isPlainObject(migratedOptionalChecks)) {
        delete migratedOptionalChecks.rules;
        delete migratedOptionalChecks.baseline_version;
        migrated[optionalChecksKey] = migratedOptionalChecks;
    }
    return migrated;
}

/**
 * Migrates every section still in an earlier generated form. An exact earlier scope-budget default is dropped before
 * the shape upgrade, which would make it look customized.
 */
export function migrateLegacyGeneratedDefaults(
    existingConfig: Record<string, unknown> | null
): Record<string, unknown> | null {
    if (!isPlainObject(existingConfig)) {
        return existingConfig;
    }

    let migrated = dropGeneratedDefaultSection(
        existingConfig, 'project_memory_maintenance', isExactLegacyProjectMemoryGeneratedDefault);
    migrated = dropGeneratedDefaultSection(
        migrated, 'scope_budget_guard', isExactLegacyScopeBudgetGuardGeneratedDefault);
    migrated = migrateLegacyScopeBudgetGuardShape(migrated);
    migrated = dropGeneratedDefaultSection(
        migrated, 'review_cycle_guard', isExactLegacyReviewCycleGuardGeneratedDefault);
    return migrateLegacyOptionalQualityChecksGeneratedDefault(migrated);
}
