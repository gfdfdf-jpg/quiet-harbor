import {
    MAX_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
    OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_TEST_ONLY,
    buildDefaultWorkflowConfig,
    getBaselineOptionalQualityCheckRule,
    isBaselineOptionalQualityCheckRuleId,
    migrateOptionalQualityChecksToBaseline,
    normalizeOptionalQualityCheckChangedFileRegexes,
    normalizeOptionalQualityCheckScopeCategories,
    normalizeOptionalQualityChecksConfig,
    type OptionalQualityCheckRule,
    type OptionalQualityChecksConfig
} from '../../../core/workflow-config';
import { isPlainRecord } from '../../../core/records';
import { normalizeQualityCheckRuleId } from '../../../core/trust-boundary-analysis';
import { isSourceCheckoutRoot } from '../../../validators/workspace-layout/source-runtime';
import { parseBooleanText, parseIntegerText } from './workflow-command-parsing';
import { cloneOptionalQualityChecksConfig } from './workflow-command-state';
import type { ParsedOptionsRecord, ResolvedWorkflowBooleanSetting } from './workflow-command-types';

function parseOptionalCheckRuleId(value: string, flagName: string): string {
    const id = normalizeQualityCheckRuleId(value);
    if (!id) {
        throw new Error(`${flagName} must not be empty.`);
    }
    return id;
}

function parseOptionalCheckRuleText(value: unknown, flagName: string): string | null {
    if (typeof value !== 'string') {
        return null;
    }
    const text = value.trim();
    if (!text) {
        throw new Error(`${flagName} must not be empty.`);
    }
    return text;
}

function hasOwn(value: Record<string, unknown> | null, key: string): boolean {
    return Boolean(value) && Object.prototype.hasOwnProperty.call(value, key);
}

function applyOptionalCheckRuleScopeOptions(
    rule: OptionalQualityCheckRule,
    existing: OptionalQualityCheckRule | null,
    options: ParsedOptionsRecord
): OptionalQualityCheckRule {
    let nextRule = rule;
    if (existing) {
        nextRule = { ...nextRule };
        if (hasOwn(existing, 'excluded_scope_categories')) {
            nextRule.excluded_scope_categories = normalizeOptionalQualityCheckScopeCategories(existing.excluded_scope_categories);
        }
    }
    if (typeof options.optionalCheckRuleExcludeTestOnly !== 'string') {
        return nextRule;
    }
    const excludedScopeCategories = new Set(
        normalizeOptionalQualityCheckScopeCategories(nextRule.excluded_scope_categories)
    );
    const excludeTestOnly = parseBooleanText(
        options.optionalCheckRuleExcludeTestOnly,
        '--optional-check-rule-exclude-test-only'
    );
    if (excludeTestOnly) {
        excludedScopeCategories.add(OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_TEST_ONLY);
    } else {
        excludedScopeCategories.delete(OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_TEST_ONLY);
    }
    return {
        ...nextRule,
        excluded_scope_categories: [...excludedScopeCategories].sort()
    };
}

function upsertOptionalCheckRule(
    rules: OptionalQualityCheckRule[],
    options: ParsedOptionsRecord
): OptionalQualityCheckRule[] {
    if (typeof options.optionalCheckRuleId !== 'string') {
        return rules;
    }
    const id = parseOptionalCheckRuleId(options.optionalCheckRuleId, '--optional-check-rule-id');
    const existingIndex = rules.findIndex((rule) => rule.id.toLowerCase() === id);
    const existing = existingIndex >= 0 ? rules[existingIndex] : null;
    const baselineRule = getBaselineOptionalQualityCheckRule(id);
    if (baselineRule) {
        const requestedTitle = parseOptionalCheckRuleText(options.optionalCheckRuleTitle, '--optional-check-rule-title');
        const requestedPrompt = parseOptionalCheckRuleText(options.optionalCheckRulePrompt, '--optional-check-rule-prompt');
        const currentTitle = existing?.title || baselineRule.title;
        const currentPrompt = existing?.prompt || baselineRule.prompt;
        if (
            (requestedTitle !== null && requestedTitle !== currentTitle)
            || (requestedPrompt !== null && requestedPrompt !== currentPrompt)
        ) {
            throw new Error(`Baseline optional quality-check rule '${id}' can only change enabled state and scope exclusions.`);
        }
        const enabled = typeof options.optionalCheckRuleEnabled === 'string'
            ? parseBooleanText(options.optionalCheckRuleEnabled, '--optional-check-rule-enabled')
            : existing?.enabled !== false;
        const nextRule = applyOptionalCheckRuleScopeOptions({
            ...baselineRule,
            ...(existing || {}),
            id,
            title: currentTitle,
            prompt: currentPrompt,
            enabled
        }, existing, options);
        if (existingIndex >= 0) {
            return rules.map((rule, index) => index === existingIndex ? nextRule : rule);
        }
        return [...rules, nextRule];
    }
    const title = parseOptionalCheckRuleText(options.optionalCheckRuleTitle, '--optional-check-rule-title')
        ?? existing?.title;
    const prompt = parseOptionalCheckRuleText(options.optionalCheckRulePrompt, '--optional-check-rule-prompt')
        ?? existing?.prompt;
    if (!title) {
        throw new Error('--optional-check-rule-title is required when adding a new optional quality-check rule.');
    }
    if (!prompt) {
        throw new Error('--optional-check-rule-prompt is required when adding a new optional quality-check rule.');
    }
    const enabled = typeof options.optionalCheckRuleEnabled === 'string'
        ? parseBooleanText(options.optionalCheckRuleEnabled, '--optional-check-rule-enabled')
        : existing?.enabled !== false;
    const nextRule = applyOptionalCheckRuleScopeOptions({
        ...(existing || {}),
        id,
        title,
        prompt,
        enabled
    }, existing, options);
    if (existingIndex >= 0) {
        return rules.map((rule, index) => index === existingIndex ? nextRule : rule);
    }
    return [...rules, nextRule];
}

function deleteOptionalCheckRule(
    rules: OptionalQualityCheckRule[],
    options: ParsedOptionsRecord
): OptionalQualityCheckRule[] {
    if (typeof options.optionalCheckRuleDelete !== 'string') {
        return rules;
    }
    const id = parseOptionalCheckRuleId(options.optionalCheckRuleDelete, '--optional-check-rule-delete');
    if (isBaselineOptionalQualityCheckRuleId(id)) {
        throw new Error(`Baseline optional quality-check rule '${id}' cannot be deleted. Disable it instead.`);
    }
    const nextRules = rules.filter((rule) => rule.id.toLowerCase() !== id);
    if (nextRules.length === rules.length) {
        throw new Error(`Optional quality-check rule '${id}' does not exist.`);
    }
    if (nextRules.length === 0) {
        throw new Error('optional_quality_checks.rules must contain at least one rule.');
    }
    return nextRules;
}

/**
 * Each rule with its scope-category and changed-file regex lists in the form the runtime reads them: normalized,
 * deduplicated and sorted. Those lists are sets, so the written file (always in that form) does not change a rule
 * whose parsed lists hold the same entries in another order, as the shipped default lists them.
 */
function comparableOptionalQualityCheckRules(rules: unknown): unknown {
    if (!Array.isArray(rules)) return rules;
    return rules.map((rule) => {
        if (!isPlainRecord(rule)) return rule;
        const comparable: Record<string, unknown> = { ...rule };
        for (const key of ['included_scope_categories', 'excluded_scope_categories'] as const) {
            if (Array.isArray(comparable[key])) comparable[key] = normalizeOptionalQualityCheckScopeCategories(comparable[key]);
        }
        if (Array.isArray(comparable.included_changed_file_regexes)) {
            comparable.included_changed_file_regexes = normalizeOptionalQualityCheckChangedFileRegexes(
                comparable.included_changed_file_regexes
            );
        }
        return comparable;
    });
}

/** Every key of the optional-quality-checks block whose written value differs from the file as parsed. */
function listChangedOptionalQualityChecksFields(parsed: unknown, written: unknown): string[] {
    const before = isPlainRecord(parsed) ? parsed : {};
    const after = isPlainRecord(written) ? written : {};
    const comparable = (key: string, value: unknown): string =>
        JSON.stringify((key === 'rules' ? comparableOptionalQualityCheckRules(value) : value) ?? null);
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
        .filter((key) => comparable(key, before[key]) !== comparable(key, after[key]))
        .map((key) => `optional_quality_checks.${key}`);
}

/**
 * Every optional-quality-checks key the write changes is compared with the file as parsed, requested or not, so a rule
 * that normalization already dropped is still recorded as changed. A file without the block reads as the shipped
 * default, as everywhere else; only what the write adds beyond it counts.
 */
export function resolveOptionalQualityChecksChangedFields(
    parsedConfig: Record<string, unknown> | null | undefined,
    written: unknown
): string[] {
    if (!parsedConfig) return [];
    const parsed = parsedConfig.optional_quality_checks;
    return listChangedOptionalQualityChecksFields(isPlainRecord(parsed) ? parsed
        : normalizeOptionalQualityChecksConfig(buildDefaultWorkflowConfig().optional_quality_checks), written);
}

/**
 * Garda migrates the block to the shipped baseline by itself whenever it writes an existing config. It reads the
 * file as parsed (before normalization) and runs the merge update runs, unconditionally like update, so both write
 * the same block in every case (a stale or unversioned baseline, or moved project rules a current source checkout
 * lacks); the operator's own rule edits then apply on top.
 */
function migrateOptionalQualityChecks(
    configured: OptionalQualityChecksConfig | undefined,
    parsedConfig: Record<string, unknown> | null | undefined,
    targetRoot: string
): OptionalQualityChecksConfig {
    const baseline = buildDefaultWorkflowConfig().optional_quality_checks;
    const current = normalizeOptionalQualityChecksConfig(configured ?? baseline);
    return cloneOptionalQualityChecksConfig(parsedConfig
        ? normalizeOptionalQualityChecksConfig(migrateOptionalQualityChecksToBaseline(baseline,
            parsedConfig, { preserveMovedProjectQualityRulesAsCustom: isSourceCheckoutRoot(targetRoot) }))
        : current);
}

export function buildNextOptionalQualityChecks(
    source: {
        configured: OptionalQualityChecksConfig | undefined;
        parsedConfig: Record<string, unknown> | null | undefined;
        targetRoot: string;
    },
    options: ParsedOptionsRecord,
    enabledSetting: ResolvedWorkflowBooleanSetting | null,
    changedFields: string[]
): OptionalQualityChecksConfig {
    const next = migrateOptionalQualityChecks(source.configured, source.parsedConfig, source.targetRoot);
    if (typeof options.optionalCheckRuleId === 'string' && typeof options.optionalCheckRuleDelete === 'string') {
        throw new Error('--optional-check-rule-id cannot be combined with --optional-check-rule-delete.');
    }
    if (enabledSetting) {
        next.enabled = parseBooleanText(enabledSetting.value, enabledSetting.flagName);
        changedFields.push('optional_quality_checks.enabled');
    }
    if (typeof options.optionalChecksReviewFailureCadenceInterval === 'string') {
        next.review_failure_cadence_interval = parseIntegerText(
            options.optionalChecksReviewFailureCadenceInterval,
            '--optional-checks-review-failure-cadence-interval',
            1,
            MAX_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL
        );
        changedFields.push('optional_quality_checks.review_failure_cadence_interval');
    }
    const rulesBefore = JSON.stringify(next.rules);
    next.rules = deleteOptionalCheckRule(upsertOptionalCheckRule(next.rules, options), options);
    if (Object.entries(options).some(([key, value]) => key.startsWith('optionalCheckRule') && typeof value === 'string')
        || JSON.stringify(next.rules) !== rulesBefore) {
        changedFields.push('optional_quality_checks.rules');
    }
    return next;
}
