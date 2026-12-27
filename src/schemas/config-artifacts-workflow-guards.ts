import {
    ensurePlainObject,
    normalizeBooleanLike,
    normalizeInteger,
    normalizeNonEmptyString,
    normalizeStringArray
} from './shared';
import {
    SCOPE_BUDGET_GUARD_ACTIONS,
    normalizeScopeBudgetGuardConfig
} from '../core/scope-budget-guard';
import {
    REVIEW_CYCLE_GUARD_ACTIONS,
    normalizeReviewCycleGuardConfig
} from '../core/review-cycle-guard';
import { assertNoCaseMismatchedKnownKeys, assertNoUnknownKeys } from './config-artifacts-shared';

const SCOPE_BUDGET_LIMIT_KEYS = [
    'max_files',
    'max_changed_lines',
    'max_required_reviews',
    'max_review_tokens',
    'warn_files',
    'block_files',
    'warn_changed_lines',
    'block_changed_lines',
    'warn_required_reviews',
    'block_required_reviews',
    'warn_review_tokens',
    'block_review_tokens'
];

function normalizeGuardAction(value: unknown, fieldName: string, allowedActions: readonly string[]): string {
    const action = normalizeNonEmptyString(value, fieldName).toUpperCase().replace(/[\s-]+/g, '_');
    if (!allowedActions.includes(action)) {
        throw new Error(`${fieldName} must be one of: ${allowedActions.join(', ')}.`);
    }
    return action;
}

function assertWarningLimitsBelowBlockingLimits(guard: Record<string, unknown>): void {
    for (const [warningKey, blockingKey] of [
        ['warn_files', 'block_files'],
        ['warn_changed_lines', 'block_changed_lines'],
        ['warn_required_reviews', 'block_required_reviews'],
        ['warn_review_tokens', 'block_review_tokens']
    ] as const) {
        const warningLimit = guard[warningKey];
        const blockingLimit = guard[blockingKey];
        if (
            typeof warningLimit === 'number'
            && typeof blockingLimit === 'number'
            && warningLimit >= blockingLimit
        ) {
            throw new Error(
                `workflow-config.scope_budget_guard.${warningKey} must be less than workflow-config.scope_budget_guard.${blockingKey}.`
            );
        }
    }
}

export function validateScopeBudgetGuardSection(input: unknown): Record<string, unknown> {
    const section = ensurePlainObject(input, 'workflow-config.scope_budget_guard');
    const normalizedInput = { ...section };
    const knownKeys = ['enabled', 'profiles', 'action', ...SCOPE_BUDGET_LIMIT_KEYS];
    assertNoCaseMismatchedKnownKeys(
        section,
        knownKeys,
        'workflow-config.scope_budget_guard'
    );
    assertNoUnknownKeys(
        section,
        knownKeys,
        'workflow-config.scope_budget_guard'
    );
    if (section.enabled !== undefined) {
        normalizedInput.enabled = normalizeBooleanLike(
            section.enabled,
            'workflow-config.scope_budget_guard.enabled'
        );
    }
    if (section.action !== undefined) {
        normalizedInput.action = normalizeGuardAction(
            section.action,
            'workflow-config.scope_budget_guard.action',
            SCOPE_BUDGET_GUARD_ACTIONS
        );
    }
    if (section.profiles !== undefined) {
        normalizedInput.profiles = normalizeStringArray(
            section.profiles,
            'workflow-config.scope_budget_guard.profiles'
        );
    }
    for (const key of SCOPE_BUDGET_LIMIT_KEYS) {
        if (section[key] !== undefined) {
            normalizedInput[key] = normalizeInteger(section[key], `workflow-config.scope_budget_guard.${key}`, { minimum: 1 });
        }
    }
    const normalized = normalizeScopeBudgetGuardConfig(normalizedInput) as unknown as Record<string, unknown>;
    assertWarningLimitsBelowBlockingLimits(normalized);
    return normalized;
}

export function validateReviewCycleGuardSection(input: unknown): Record<string, unknown> {
    const section = ensurePlainObject(input, 'workflow-config.review_cycle_guard');
    const normalizedInput = { ...section };
    assertNoCaseMismatchedKnownKeys(
        section,
        ['enabled', 'action', 'max_failed_non_test_reviews', 'max_total_non_test_reviews', 'excluded_review_types', 'auto_split_enabled'],
        'workflow-config.review_cycle_guard'
    );
    assertNoUnknownKeys(
        section,
        ['enabled', 'action', 'max_failed_non_test_reviews', 'max_total_non_test_reviews', 'excluded_review_types', 'auto_split_enabled'],
        'workflow-config.review_cycle_guard'
    );
    if (section.enabled !== undefined) {
        normalizedInput.enabled = normalizeBooleanLike(
            section.enabled,
            'workflow-config.review_cycle_guard.enabled'
        );
    }
    if (section.action !== undefined) {
        normalizedInput.action = normalizeGuardAction(
            section.action,
            'workflow-config.review_cycle_guard.action',
            REVIEW_CYCLE_GUARD_ACTIONS
        );
    }
    if (section.excluded_review_types !== undefined) {
        normalizedInput.excluded_review_types = normalizeStringArray(
            section.excluded_review_types,
            'workflow-config.review_cycle_guard.excluded_review_types'
        );
    }
    if (section.auto_split_enabled !== undefined) {
        normalizedInput.auto_split_enabled = normalizeBooleanLike(
            section.auto_split_enabled,
            'workflow-config.review_cycle_guard.auto_split_enabled'
        );
    }
    for (const key of ['max_failed_non_test_reviews', 'max_total_non_test_reviews']) {
        if (section[key] !== undefined) {
            normalizedInput[key] = normalizeInteger(section[key], `workflow-config.review_cycle_guard.${key}`, { minimum: 1 });
        }
    }
    return normalizeReviewCycleGuardConfig(normalizedInput) as unknown as Record<string, unknown>;
}
