import { createHash } from 'node:crypto';
import { cloneJsonValue, isPlainObject } from './config-merge';
import {
    EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_ID,
    EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_PROMPTS,
    EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_TITLE,
    normalizeQualityCheckRuleId,
    TRUST_BOUNDARY_ANALYSIS_RULE_ID,
    TRUST_BOUNDARY_ANALYSIS_RULE_PROMPT,
    TRUST_BOUNDARY_ANALYSIS_RULE_TITLE
} from './trust-boundary-analysis';
import {
    DEFAULT_OPTIONAL_QUALITY_CHECK_RULES,
    DEPRECATED_OPTIONAL_QUALITY_CHECK_BASELINE_RULE_IDS,
    getOptionalQualityCheckBaselineRuleById,
    LEGACY_OPTIONAL_QUALITY_CHECK_RULES,
    MOVED_GARDA_OPTIONAL_QUALITY_CHECK_CUSTOM_RULE_BY_OLD_ID,
    MOVED_GARDA_OPTIONAL_QUALITY_CHECK_CUSTOM_RULES,
    OPS_SHELL_OPTIONAL_QUALITY_CHECK_RULES,
    PRIOR_SHIPPED_OPS_SHELL_CHANGED_FILE_REGEXES,
    type OptionalQualityCheckRule
} from './optional-quality-check-rules';
import {
    normalizeOptionalQualityCheckChangedFileRegexes, normalizeOptionalQualityCheckScopeCategories
} from './optional-quality-check-scope';

export {
    DEFAULT_OPTIONAL_QUALITY_CHECK_RULES, LEGACY_OPTIONAL_QUALITY_CHECK_RULES, OPS_SHELL_OPTIONAL_QUALITY_CHECK_RULES,
    OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_CONFIG_ONLY, OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_TEST_ONLY,
    getBaselineOptionalQualityCheckRule, isBaselineOptionalQualityCheckRuleId, type OptionalQualityCheckRule
} from './optional-quality-check-rules';
export {
    getOptionalQualityCheckRuleScopeSkipReason, hasOptionalQualityCheckRuleScopeInclusion, isOptionalQualityCheckRuleActiveForScope,
    isOptionalQualityCheckRuleExcludedForScope, normalizeOptionalQualityCheckChangedFileRegexes, normalizeOptionalQualityCheckScopeCategories
} from './optional-quality-check-scope';

export interface OptionalQualityChecksConfig {
    enabled: boolean;
    baseline_version: string;
    review_failure_cadence_interval: number;
    rules: OptionalQualityCheckRule[];
    [key: string]: unknown;
}

export interface OptionalQualityChecksReviewFailureCadenceIntervalResolution {
    value: number;
    violation: string | null;
}

export interface OptionalQualityChecksMergeOptions {
    preserveMovedProjectRulesAsCustom?: boolean;
}

export interface OptionalQualityChecksRuleSetDiagnostics {
    hasMismatch: boolean;
    staleBaselineVersion: boolean;
    installedBaselineVersion: string;
    shippedBaselineVersion: string;
    rawEnabledRuleIds: string[];
    canonicalEnabledRuleIds: string[];
    droppedEnabledRuleIds: string[];
    movedEnabledRuleIds: string[];
    suggestedCustomRuleIds: string[];
}

export const OPTIONAL_QUALITY_CHECKS_ENABLED_NOTICE = 'Optional quality checks are enabled. Review their settings in the Garda UI before starting.';
export const OPTIONAL_QUALITY_CHECKS_BASELINE_VERSION = '2026-11-22.t409';
export const DEFAULT_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL = 3;
export const MAX_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL = 100;
export const OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL_KEY = 'review_failure_cadence_interval';
function hasOwn(value: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(value, key);
}

/** Scope filters are project-owned, except an ops list that is exactly the prior shipped default: that one is refreshed. */
function isPriorShippedOpsRegexList(rule: OptionalQualityCheckRule, value: unknown): boolean {
    if (!OPS_SHELL_OPTIONAL_QUALITY_CHECK_RULES.some((opsRule) => opsRule.id === rule.id)) {
        return false;
    }
    const installed = normalizeOptionalQualityCheckChangedFileRegexes(value);
    const prior = normalizeOptionalQualityCheckChangedFileRegexes(PRIOR_SHIPPED_OPS_SHELL_CHANGED_FILE_REGEXES);
    return installed.length === prior.length && installed.every((entry, index) => entry === prior[index]);
}

function applyRuleScopeFilters(
    rule: OptionalQualityCheckRule,
    source: Record<string, unknown>,
    refreshPriorShippedDefaults = false
): OptionalQualityCheckRule {
    let normalizedRule = rule;
    if (hasOwn(source, 'included_scope_categories')) {
        normalizedRule = {
            ...normalizedRule,
            included_scope_categories: normalizeOptionalQualityCheckScopeCategories(source.included_scope_categories)
        };
    }
    if (hasOwn(source, 'included_changed_file_regexes')
        && !(refreshPriorShippedDefaults && isPriorShippedOpsRegexList(rule, source.included_changed_file_regexes))) {
        normalizedRule = {
            ...normalizedRule,
            included_changed_file_regexes: normalizeOptionalQualityCheckChangedFileRegexes(source.included_changed_file_regexes)
        };
    }
    if (hasOwn(source, 'excluded_scope_categories')) {
        normalizedRule = {
            ...normalizedRule,
            excluded_scope_categories: normalizeOptionalQualityCheckScopeCategories(source.excluded_scope_categories)
        };
    }
    return normalizedRule;
}

function appendMissingMovedProjectCustomRules(
    mergedRules: OptionalQualityCheckRule[],
    mergedRuleIds: Set<string>
): void {
    for (const { customRule } of MOVED_GARDA_OPTIONAL_QUALITY_CHECK_CUSTOM_RULES) {
        if (mergedRuleIds.has(customRule.id)) {
            continue;
        }
        mergedRules.push(cloneJsonValue(customRule) as OptionalQualityCheckRule);
        mergedRuleIds.add(customRule.id);
    }
}


/**
 * SHA-256 of the canonical (key-sorted, cadence key removed, rule lists deduplicated and sorted as runtime normalization writes them) optional_quality_checks block of each default that a
 * release or release candidate really shipped, taken from the archived template bytes: v1.2.0, v1.3.0 through v1.4.3
 * (identical), the 1.4.4 candidate 701962eb, the 2.0 line at 14b36f93 and 2.0.0-rc.24, the last one with the earlier
 * name of the wrong-input rule. A config holding exactly one of them is a
 * known earlier default, not a custom config; the update migration brings it to the current default.
 */
const ARCHIVED_SHIPPED_OPTIONAL_QUALITY_CHECKS_SHA256 = Object.freeze(new Set([
    '004d0365c270b6a907481ea0e6594aa4e3fd1491563b4d9ff3c7434b22d8b70f',
    '02593b34f271108963b0644f1b6656f3d8f812fa7268795494e19951d0b59c07',
    '0562a8e99fd52ace525f0e1896184b370b9d6b61ef555dcc31660b405c51ae56',
    '2398f07a451c80c2f19933b9bb3bb90690189235cf4c3c4026b8d01d3e4d2443',
    '7d53717bbe6386da073889170e9efd27ca1d23a6a3119ab21a443b4c4bbd2ce6'
]));

const ORDER_INSENSITIVE_RULE_LISTS = ['included_changed_file_regexes', 'included_scope_categories', 'excluded_scope_categories'] as const;

/** Runtime normalization writes these rule lists deduplicated and sorted, so installed bytes never keep template order. */
function canonicalizeRuleLists(rules: unknown): unknown {
    if (!Array.isArray(rules)) return rules;
    return rules.map((rule) => {
        if (!isPlainObject(rule)) return rule;
        const next: Record<string, unknown> = { ...rule };
        for (const key of ORDER_INSENSITIVE_RULE_LISTS) {
            const list = next[key];
            if (Array.isArray(list) && list.every((entry) => typeof entry === 'string')) {
                next[key] = [...new Set(list as string[])].sort();
            }
        }
        return next;
    });
}

function canonicalJson(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalJson);
    if (isPlainObject(value)) {
        return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalJson(value[key])]));
    }
    return value;
}

/** Exact match against an archived shipped block. The cadence key is absent in old releases and 3 in newer ones. */
export function isArchivedShippedOptionalQualityChecksDefault(input: unknown): boolean {
    if (!isPlainObject(input)) return false;
    const { review_failure_cadence_interval: cadence, ...rest } = input;
    if (cadence !== undefined && cadence !== DEFAULT_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL) return false;
    return ARCHIVED_SHIPPED_OPTIONAL_QUALITY_CHECKS_SHA256.has(
        createHash('sha256').update(JSON.stringify(canonicalJson({ ...rest, rules: canonicalizeRuleLists(rest.rules) }))).digest('hex')
    );
}

export function buildDefaultOptionalQualityChecksConfig(): OptionalQualityChecksConfig {
    return {
        enabled: true,
        baseline_version: OPTIONAL_QUALITY_CHECKS_BASELINE_VERSION,
        review_failure_cadence_interval: DEFAULT_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
        rules: cloneJsonValue(DEFAULT_OPTIONAL_QUALITY_CHECK_RULES) as OptionalQualityCheckRule[]
    };
}

function normalizeOptionalQualityCheckRule(input: unknown): OptionalQualityCheckRule | null {
    if (!isPlainObject(input)) {
        return null;
    }
    const id = typeof input.id === 'string' ? normalizeQualityCheckRuleId(input.id) : '';
    let title = typeof input.title === 'string' ? input.title.trim() : '';
    let prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    // An installed config gets the current text in place of an earlier shipped one; a project's own text stays.
    if (id === TRUST_BOUNDARY_ANALYSIS_RULE_ID) {
        if (title === EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_TITLE) title = TRUST_BOUNDARY_ANALYSIS_RULE_TITLE;
        if (EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_PROMPTS.includes(prompt)) prompt = TRUST_BOUNDARY_ANALYSIS_RULE_PROMPT;
    }
    if (!id || !title || !prompt) {
        return null;
    }
    const baselineRule = getOptionalQualityCheckBaselineRuleById(id);
    if (baselineRule) {
        const normalizedRule = {
            ...cloneJsonValue(baselineRule),
            ...cloneJsonValue(input),
            id,
            title,
            prompt,
            enabled: input.enabled === undefined ? baselineRule.enabled : input.enabled === true
        } as OptionalQualityCheckRule;
        return applyRuleScopeFilters(normalizedRule, input);
    }
    const customRule = {
        ...cloneJsonValue(input),
        id,
        title,
        prompt,
        enabled: input.enabled === undefined ? true : input.enabled === true
    };
    return applyRuleScopeFilters(customRule, input);
}

/**
 * A config that still holds the built-in rule under its earlier id may have a rule of its own under the current one.
 * That rule keeps its text and choice under a free id, because the current id now belongs to the built-in rule.
 */
function withFreeProjectRuleIds(rules: readonly unknown[]): readonly unknown[] {
    const idOf = (rule: unknown) => isPlainObject(rule) && typeof rule.id === 'string' ? rule.id.trim().toLowerCase() : '';
    const taken = new Set(rules.map(idOf));
    if (!taken.has(EARLIER_TRUST_BOUNDARY_ANALYSIS_RULE_ID) || !taken.has(TRUST_BOUNDARY_ANALYSIS_RULE_ID)) return rules;
    let freeId = `project_${TRUST_BOUNDARY_ANALYSIS_RULE_ID}`;
    while (taken.has(freeId)) freeId += '_2';
    return rules.map(rule => idOf(rule) === TRUST_BOUNDARY_ANALYSIS_RULE_ID ? { ...rule as Record<string, unknown>, id: freeId } : rule);
}

export function normalizeOptionalQualityCheckRules(input: unknown): OptionalQualityCheckRule[] {
    if (!Array.isArray(input)) {
        return [];
    }
    return withFreeProjectRuleIds(input)
        .map((rule) => normalizeOptionalQualityCheckRule(rule))
        .filter((rule): rule is OptionalQualityCheckRule => rule !== null);
}

function normalizeRawEnabledRuleIds(input: unknown): string[] {
    if (!isPlainObject(input) || !Array.isArray(input.rules)) {
        return [];
    }
    const seen = new Set<string>();
    const result: string[] = [];
    for (const rule of input.rules) {
        if (!isPlainObject(rule) || rule.enabled === false) {
            continue;
        }
        const id = typeof rule.id === 'string' ? normalizeQualityCheckRuleId(rule.id) : '';
        if (!id || seen.has(id)) {
            continue;
        }
        seen.add(id);
        result.push(id);
    }
    return result;
}

function formatRuleIdList(ruleIds: readonly string[], maxItems = 20): string {
    const preview = ruleIds.slice(0, maxItems).join(', ');
    const remainder = ruleIds.length > maxItems
        ? `, +${ruleIds.length - maxItems} more`
        : '';
    return preview ? `${preview}${remainder}` : '<none>';
}

function parseReviewFailureCadenceInterval(value: unknown): number | null {
    if (typeof value === 'number' && Number.isInteger(value)) {
        return value;
    }
    return null;
}

export function resolveOptionalQualityChecksReviewFailureCadenceInterval(
    input: unknown
): OptionalQualityChecksReviewFailureCadenceIntervalResolution {
    const key = OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL_KEY;
    if (!isPlainObject(input) || !hasOwn(input, key) || input[key] === undefined) {
        return {
            value: DEFAULT_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
            violation: null
        };
    }
    const parsed = parseReviewFailureCadenceInterval(input[key]);
    if (
        parsed === null
        || parsed < 1
        || parsed > MAX_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL
    ) {
        return {
            value: DEFAULT_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
            violation:
                `workflow-config.optional_quality_checks.${key} must be an integer from 1 to ` +
                `${MAX_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL}; omit it to use default ` +
                `${DEFAULT_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL}.`
        };
    }
    return {
        value: parsed,
        violation: null
    };
}

function mergeOptionalQualityCheckRulesWithBaseline(
    existingRules: readonly OptionalQualityCheckRule[],
    baselineRules: readonly OptionalQualityCheckRule[],
    staleBaselineVersion: boolean,
    options: OptionalQualityChecksMergeOptions = {}
): OptionalQualityCheckRule[] {
    const baselineRuleById = new Map(baselineRules.map((rule) => [rule.id, rule]));
    const existingRuleIds = new Set(existingRules.map((rule) => rule.id));
    const mergedRuleIds = new Set<string>();
    const mergedRules: OptionalQualityCheckRule[] = [];

    for (const existingRule of existingRules) {
        if (staleBaselineVersion && DEPRECATED_OPTIONAL_QUALITY_CHECK_BASELINE_RULE_IDS.has(existingRule.id)) {
            const movedCustomRule = options.preserveMovedProjectRulesAsCustom
                ? MOVED_GARDA_OPTIONAL_QUALITY_CHECK_CUSTOM_RULE_BY_OLD_ID.get(existingRule.id)
                : null;
            if (movedCustomRule && !existingRuleIds.has(movedCustomRule.id) && !mergedRuleIds.has(movedCustomRule.id)) {
                mergedRules.push({
                    ...cloneJsonValue(movedCustomRule),
                    enabled: existingRule.enabled !== false
                });
                mergedRuleIds.add(movedCustomRule.id);
            }
            continue;
        }
        const baselineRule = baselineRuleById.get(existingRule.id);
        if (baselineRule) {
            if (!mergedRuleIds.has(existingRule.id)) {
                const canonicalRule = cloneJsonValue(baselineRule) as OptionalQualityCheckRule;
                const preserveTrustRule = existingRule.id === TRUST_BOUNDARY_ANALYSIS_RULE_ID;
                const preservedRule = staleBaselineVersion && !preserveTrustRule
                    ? {
                        ...canonicalRule,
                        enabled: existingRule.enabled !== false
                    }
                    : {
                        ...canonicalRule,
                        ...cloneJsonValue(existingRule),
                        id: existingRule.id,
                        title: existingRule.title,
                        prompt: existingRule.prompt,
                        enabled: existingRule.enabled !== false
                    };
                mergedRules.push(applyRuleScopeFilters(preservedRule, existingRule, staleBaselineVersion));
                mergedRuleIds.add(existingRule.id);
            }
            continue;
        }
        if (!mergedRuleIds.has(existingRule.id)) {
            mergedRules.push(cloneJsonValue(existingRule) as OptionalQualityCheckRule);
            mergedRuleIds.add(existingRule.id);
        }
    }

    for (const baselineRule of baselineRules) {
        if (!mergedRuleIds.has(baselineRule.id)) {
            mergedRules.push(cloneJsonValue(baselineRule) as OptionalQualityCheckRule);
            mergedRuleIds.add(baselineRule.id);
        }
    }

    if (options.preserveMovedProjectRulesAsCustom) {
        appendMissingMovedProjectCustomRules(mergedRules, mergedRuleIds);
    }

    return mergedRules;
}

function isExactOptionalQualityCheckRule(rule: unknown, expected: OptionalQualityCheckRule): boolean {
    if (!isPlainObject(rule)) {
        return false;
    }
    return typeof rule.id === 'string'
        && rule.id.trim().toLowerCase() === expected.id
        && rule.title === expected.title
        && rule.prompt === expected.prompt
        && (rule.enabled === undefined ? true : rule.enabled === true) === expected.enabled
        && Object.keys(rule).sort().join('\n') === Object.keys(expected).sort().join('\n');
}

function getOptionalQualityChecksBaselineVersion(input: Record<string, unknown>): string {
    return typeof input.baseline_version === 'string'
        ? input.baseline_version.trim()
        : '';
}

export function isExactLegacyOptionalQualityChecksGeneratedDefault(input: unknown): boolean {
    if (!isPlainObject(input)) {
        return false;
    }
    if (typeof input.baseline_version === 'string' && input.baseline_version.trim()) {
        return false;
    }
    const rules = input.rules;
    if (!Array.isArray(rules) || rules.length !== LEGACY_OPTIONAL_QUALITY_CHECK_RULES.length) {
        return false;
    }
    return LEGACY_OPTIONAL_QUALITY_CHECK_RULES.every((expected, index) => (
        isExactOptionalQualityCheckRule(rules[index], expected)
    ));
}

export function normalizeOptionalQualityChecksConfig(input: unknown): OptionalQualityChecksConfig {
    const defaultConfig = buildDefaultOptionalQualityChecksConfig();
    if (!isPlainObject(input)) {
        return defaultConfig;
    }
    const cadenceInterval = resolveOptionalQualityChecksReviewFailureCadenceInterval(input).value;
    const rawBaselineVersion = getOptionalQualityChecksBaselineVersion(input);
    const baselineVersion = rawBaselineVersion || defaultConfig.baseline_version;
    const baselineRules = cloneJsonValue(defaultConfig.rules) as OptionalQualityCheckRule[];
    const normalizedRules = Array.isArray(input.rules)
        ? mergeOptionalQualityCheckRulesWithBaseline(
            normalizeOptionalQualityCheckRules(input.rules),
            baselineRules,
            rawBaselineVersion !== defaultConfig.baseline_version
        )
        : baselineRules;
    return {
        ...cloneJsonValue(input),
        enabled: input.enabled === undefined
            ? defaultConfig.enabled
            : input.enabled === true,
        baseline_version: baselineVersion,
        review_failure_cadence_interval: cadenceInterval,
        rules: normalizedRules.length > 0
            ? normalizedRules
            : cloneJsonValue(defaultConfig.rules)
    };
}

export function buildOptionalQualityChecksRuleSetDiagnostics(input: unknown): OptionalQualityChecksRuleSetDiagnostics {
    const defaultConfig = buildDefaultOptionalQualityChecksConfig();
    const rawBaselineVersion = isPlainObject(input)
        ? getOptionalQualityChecksBaselineVersion(input)
        : '';
    const installedBaselineVersion = rawBaselineVersion || defaultConfig.baseline_version;
    const normalized = normalizeOptionalQualityChecksConfig(input);
    const rawEnabledRuleIds = normalizeRawEnabledRuleIds(input);
    const canonicalEnabledRuleIds = normalized.rules
        .filter((rule) => rule.enabled)
        .map((rule) => rule.id);
    const canonicalEnabledRuleIdSet = new Set(canonicalEnabledRuleIds);
    const droppedEnabledRuleIds = rawEnabledRuleIds
        .filter((ruleId) => !canonicalEnabledRuleIdSet.has(ruleId));
    const movedEnabledRuleIds = droppedEnabledRuleIds
        .filter((ruleId) => DEPRECATED_OPTIONAL_QUALITY_CHECK_BASELINE_RULE_IDS.has(ruleId));
    const suggestedCustomRuleIds = [...new Set(movedEnabledRuleIds
        .map((ruleId) => MOVED_GARDA_OPTIONAL_QUALITY_CHECK_CUSTOM_RULE_BY_OLD_ID.get(ruleId)?.id)
        .filter((ruleId): ruleId is string => Boolean(ruleId)))];
    const staleBaselineVersion = Boolean(rawBaselineVersion)
        && rawBaselineVersion !== defaultConfig.baseline_version;

    return {
        hasMismatch: staleBaselineVersion
            || droppedEnabledRuleIds.length > 0
            || rawEnabledRuleIds.length !== canonicalEnabledRuleIds.length,
        staleBaselineVersion,
        installedBaselineVersion,
        shippedBaselineVersion: defaultConfig.baseline_version,
        rawEnabledRuleIds,
        canonicalEnabledRuleIds,
        droppedEnabledRuleIds,
        movedEnabledRuleIds,
        suggestedCustomRuleIds
    };
}

export function formatOptionalQualityChecksRuleSetDiagnostics(input: unknown): string | null {
    const diagnostics = buildOptionalQualityChecksRuleSetDiagnostics(input);
    // Stale baseline metadata alone is not reported; a dropped or missing enabled rule still is.
    const rawRules = input !== null && typeof input === 'object' ? (input as { rules?: unknown }).rules : undefined;
    // A config with no rule list uses the shipped defaults and is not a missing rule.
    if (diagnostics.droppedEnabledRuleIds.length === 0
        && (!Array.isArray(rawRules) || diagnostics.rawEnabledRuleIds.length === diagnostics.canonicalEnabledRuleIds.length)) {
        return null;
    }
    const parts: string[] = [];
    if (diagnostics.staleBaselineVersion) {
        parts.push(
            `Quality-checklist workflow config baseline_version '${diagnostics.installedBaselineVersion}' differs from shipped '${diagnostics.shippedBaselineVersion}'.`
        );
    }
    if (diagnostics.droppedEnabledRuleIds.length > 0) {
        parts.push(
            `Enabled rule ids that normalize away from the current rule set: ${formatRuleIdList(diagnostics.droppedEnabledRuleIds)}.`
        );
    }
    if (diagnostics.suggestedCustomRuleIds.length > 0) {
        parts.push(
            `Use canonical custom rule ids instead of moved baseline ids: ${formatRuleIdList(diagnostics.suggestedCustomRuleIds)}.`
        );
    }
    parts.push(
        `Canonical enabled quality-check rule ids: ${formatRuleIdList(diagnostics.canonicalEnabledRuleIds)}.`
    );
    parts.push(
        'Run Garda update/materialization to refresh live workflow-config, or answer using only the canonical enabled rule ids; deprecated or moved ids are not accepted as current answers.'
    );
    return parts.join(' ');
}

export function mergeOptionalQualityChecksWithBaseline(
    templateInput: unknown,
    existingInput: unknown,
    options: OptionalQualityChecksMergeOptions = {}
): OptionalQualityChecksConfig {
    const templateConfig = normalizeOptionalQualityChecksConfig(templateInput);
    if (!isPlainObject(existingInput)) {
        const templateClone = cloneJsonValue(templateConfig);
        const mergedRules = mergeOptionalQualityCheckRulesWithBaseline(
            [],
            templateClone.rules,
            false,
            options
        );
        return {
            ...templateClone,
            rules: mergedRules
        };
    }

    const existingConfig = cloneJsonValue(existingInput);
    const existingRules = normalizeOptionalQualityCheckRules(existingConfig.rules);
    const baselineRules = cloneJsonValue(templateConfig.rules);
    const staleBaselineVersion = getOptionalQualityChecksBaselineVersion(existingConfig) !== templateConfig.baseline_version;
    const cadenceInterval = resolveOptionalQualityChecksReviewFailureCadenceInterval(existingConfig).value;
    const mergedRules = mergeOptionalQualityCheckRulesWithBaseline(
        existingRules,
        baselineRules,
        staleBaselineVersion,
        options
    );

    return {
        ...cloneJsonValue(templateConfig),
        ...existingConfig,
        enabled: existingConfig.enabled === undefined
            ? templateConfig.enabled
            : existingConfig.enabled === true,
        baseline_version: templateConfig.baseline_version,
        review_failure_cadence_interval: cadenceInterval,
        rules: mergedRules.length > 0
            ? mergedRules
            : baselineRules
    };
}
