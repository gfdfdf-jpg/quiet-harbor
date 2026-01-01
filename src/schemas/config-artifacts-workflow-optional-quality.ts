import {
    ensurePlainObject,
    normalizeBooleanLike,
    normalizeNonEmptyString,
    normalizeStringArray
} from './shared';
import {
    DEFAULT_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
    MAX_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
    buildDefaultWorkflowConfig,
    normalizeOptionalQualityCheckChangedFileRegexes,
    normalizeOptionalQualityCheckScopeCategories,
    normalizeOptionalQualityChecksConfig
} from '../core/workflow-config';
import { assertNoCaseMismatchedKnownKeys } from './config-artifacts-shared';

function validateOptionalQualityCheckChangedFileRegexes(value: unknown, fieldName: string): string[] {
    const patterns = normalizeOptionalQualityCheckChangedFileRegexes(
        normalizeStringArray(value, fieldName, { unique: true })
    );
    patterns.forEach((pattern, index) => {
        try {
            new RegExp(pattern, 'i');
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new Error(
                `${fieldName}[${index}] must be a valid JavaScript regular expression: ${reason}.`
            );
        }
    });
    return patterns;
}

function normalizeStrictJsonInteger(
    value: unknown,
    fieldName: string,
    options: {
        minimum?: number;
        maximum?: number;
    } = {}
): number {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new Error(`${fieldName} must be an integer.`);
    }
    if (options.minimum !== undefined && value < options.minimum) {
        throw new Error(`${fieldName} must be >= ${options.minimum}.`);
    }
    if (options.maximum !== undefined && value > options.maximum) {
        throw new Error(`${fieldName} must be <= ${options.maximum}.`);
    }
    return value;
}

function validateOptionalQualityCheckRule(
    rawRule: unknown,
    rulePath: string,
    seenRuleIds: Set<string>
): Record<string, unknown> {
    const rule = ensurePlainObject(rawRule, rulePath);
    const ruleKnownKeys = [
        'id',
        'title',
        'prompt',
        'enabled',
        'included_scope_categories',
        'included_changed_file_regexes',
        'excluded_scope_categories'
    ];
    assertNoCaseMismatchedKnownKeys(rule, ruleKnownKeys, rulePath);
    const id = normalizeNonEmptyString(rule.id, `${rulePath}.id`).trim().toLowerCase();
    if (seenRuleIds.has(id)) {
        throw new Error(`workflow-config.optional_quality_checks.rules has duplicate id '${id}'.`);
    }
    seenRuleIds.add(id);
    const normalizedRule: Record<string, unknown> = {
        ...rule,
        id,
        title: normalizeNonEmptyString(rule.title, `${rulePath}.title`),
        prompt: normalizeNonEmptyString(rule.prompt, `${rulePath}.prompt`),
        enabled: rule.enabled === undefined
            ? true
            : normalizeBooleanLike(rule.enabled, `${rulePath}.enabled`)
    };
    if (rule.excluded_scope_categories !== undefined) {
        normalizedRule.excluded_scope_categories = normalizeOptionalQualityCheckScopeCategories(
            normalizeStringArray(
                rule.excluded_scope_categories,
                `${rulePath}.excluded_scope_categories`,
                { unique: true }
            )
        );
    }
    if (rule.included_scope_categories !== undefined) {
        normalizedRule.included_scope_categories = normalizeOptionalQualityCheckScopeCategories(
            normalizeStringArray(
                rule.included_scope_categories,
                `${rulePath}.included_scope_categories`,
                { unique: true }
            )
        );
    }
    if (rule.included_changed_file_regexes !== undefined) {
        normalizedRule.included_changed_file_regexes = validateOptionalQualityCheckChangedFileRegexes(
            rule.included_changed_file_regexes,
            `${rulePath}.included_changed_file_regexes`
        );
    }
    return {
        ...normalizedRule
    };
}

export function validateOptionalQualityChecksSection(input: unknown): Record<string, unknown> {
    const section = ensurePlainObject(input, 'workflow-config.optional_quality_checks');
    const sectionKnownKeys = ['enabled', 'baseline_version', 'review_failure_cadence_interval', 'rules'];
    assertNoCaseMismatchedKnownKeys(
        section,
        sectionKnownKeys,
        'workflow-config.optional_quality_checks'
    );

    const defaults = buildDefaultWorkflowConfig().optional_quality_checks as unknown as Record<string, unknown>;
    const normalizedInput = {
        ...defaults,
        ...section
    };
    normalizedInput.enabled = normalizeBooleanLike(
        normalizedInput.enabled,
        'workflow-config.optional_quality_checks.enabled'
    );
    normalizedInput.baseline_version = normalizeNonEmptyString(
        normalizedInput.baseline_version,
        'workflow-config.optional_quality_checks.baseline_version'
    );
    normalizedInput.review_failure_cadence_interval = normalizeStrictJsonInteger(
        normalizedInput.review_failure_cadence_interval ?? DEFAULT_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
        'workflow-config.optional_quality_checks.review_failure_cadence_interval',
        {
            minimum: 1,
            maximum: MAX_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL
        }
    );
    if (!Array.isArray(normalizedInput.rules)) {
        throw new Error('workflow-config.optional_quality_checks.rules must be an array.');
    }
    if (normalizedInput.rules.length === 0) {
        throw new Error('workflow-config.optional_quality_checks.rules must contain at least one rule.');
    }
    const seenRuleIds = new Set<string>();
    normalizedInput.rules = normalizedInput.rules.map((rawRule, index) => (
        validateOptionalQualityCheckRule(rawRule, `workflow-config.optional_quality_checks.rules[${index}]`, seenRuleIds)
    ));
    return normalizeOptionalQualityChecksConfig(normalizedInput) as unknown as Record<string, unknown>;
}
