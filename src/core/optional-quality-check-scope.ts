import type { OptionalQualityCheckRule } from './optional-quality-check-rules';

function normalizeScopeCategory(value: unknown): string {
    return String(value || '').trim().toLowerCase();
}

export function normalizeOptionalQualityCheckScopeCategories(value: unknown): string[] {
    const rawValues = Array.isArray(value)
        ? value
        : typeof value === 'string'
            ? value.split(',')
            : [];
    return [...new Set(rawValues
        .map(normalizeScopeCategory)
        .filter(Boolean))].sort();
}

function normalizeOptionalQualityCheckChangedFileRegex(value: unknown): string {
    return String(value || '').trim();
}

export function normalizeOptionalQualityCheckChangedFileRegexes(value: unknown): string[] {
    const rawValues = Array.isArray(value)
        ? value
        : typeof value === 'string'
            ? value.split(',')
            : [];
    return [...new Set(rawValues
        .map(normalizeOptionalQualityCheckChangedFileRegex)
        .filter(Boolean))].sort();
}

export function isOptionalQualityCheckRuleExcludedForScope(
    rule: Pick<OptionalQualityCheckRule, 'excluded_scope_categories'>,
    scopeCategory: unknown
): boolean {
    const normalizedScopeCategory = normalizeScopeCategory(scopeCategory);
    if (!normalizedScopeCategory) {
        return false;
    }
    return normalizeOptionalQualityCheckScopeCategories(rule.excluded_scope_categories)
        .includes(normalizedScopeCategory);
}

export function hasOptionalQualityCheckRuleScopeInclusion(rule: Pick<OptionalQualityCheckRule, 'included_scope_categories' | 'included_changed_file_regexes'>): boolean {
    return normalizeOptionalQualityCheckScopeCategories(rule.included_scope_categories).length > 0
        || normalizeOptionalQualityCheckChangedFileRegexes(rule.included_changed_file_regexes).length > 0;
}

function normalizeChangedFilePath(value: unknown): string {
    return String(value || '').replace(/\\/g, '/').trim();
}

function matchesRegex(value: string, pattern: string): boolean {
    try {
        return new RegExp(pattern, 'i').test(value);
    } catch {
        return false;
    }
}

function isOptionalQualityCheckRuleIncludedByScopeCategory(
    rule: Pick<OptionalQualityCheckRule, 'included_scope_categories'>,
    scopeCategory: unknown
): boolean {
    const normalizedScopeCategory = normalizeScopeCategory(scopeCategory);
    const includedScopeCategories = normalizeOptionalQualityCheckScopeCategories(rule.included_scope_categories);
    return includedScopeCategories.length > 0
        && Boolean(normalizedScopeCategory)
        && includedScopeCategories.includes(normalizedScopeCategory);
}

function isOptionalQualityCheckRuleIncludedByChangedFiles(
    rule: Pick<OptionalQualityCheckRule, 'included_changed_file_regexes'>,
    changedFiles: readonly unknown[]
): boolean {
    const includedChangedFileRegexes = normalizeOptionalQualityCheckChangedFileRegexes(rule.included_changed_file_regexes);
    if (includedChangedFileRegexes.length === 0) {
        return false;
    }
    const normalizedChangedFiles = changedFiles
        .map(normalizeChangedFilePath)
        .filter(Boolean);
    return normalizedChangedFiles.some((changedFile) => (
        includedChangedFileRegexes.some((pattern) => matchesRegex(changedFile, pattern))
    ));
}

export function getOptionalQualityCheckRuleScopeSkipReason(
    rule: Pick<OptionalQualityCheckRule, 'enabled' | 'included_scope_categories' | 'included_changed_file_regexes' | 'excluded_scope_categories'>,
    scopeCategory: unknown,
    changedFiles: readonly unknown[] = []
): string | null {
    if (rule.enabled === false) {
        return null;
    }
    if (hasOptionalQualityCheckRuleScopeInclusion(rule)) {
        const includedByScopeCategory = isOptionalQualityCheckRuleIncludedByScopeCategory(rule, scopeCategory);
        const includedByChangedFiles = isOptionalQualityCheckRuleIncludedByChangedFiles(rule, changedFiles);
        if (!includedByScopeCategory && !includedByChangedFiles) {
            const includedScopeCategories = normalizeOptionalQualityCheckScopeCategories(rule.included_scope_categories);
            const includedChangedFileRegexes = normalizeOptionalQualityCheckChangedFileRegexes(rule.included_changed_file_regexes);
            const inclusionParts = [
                includedScopeCategories.length > 0 ? `scope categories: ${includedScopeCategories.join(', ')}` : '',
                includedChangedFileRegexes.length > 0 ? 'changed-file patterns' : ''
            ].filter(Boolean);
            return `Rule included only for ${inclusionParts.join(' or ')}; current preflight scope_category '${normalizeScopeCategory(scopeCategory) || 'unknown'}' did not match.`;
        }
    }
    if (isOptionalQualityCheckRuleExcludedForScope(rule, scopeCategory)) {
        return `Rule excluded for preflight scope_category '${normalizeScopeCategory(scopeCategory) || 'unknown'}'.`;
    }
    return null;
}

export function isOptionalQualityCheckRuleActiveForScope(
    rule: Pick<OptionalQualityCheckRule, 'enabled' | 'included_scope_categories' | 'included_changed_file_regexes' | 'excluded_scope_categories'>,
    scopeCategory: unknown,
    changedFiles: readonly unknown[] = []
): boolean {
    return rule.enabled !== false
        && getOptionalQualityCheckRuleScopeSkipReason(rule, scopeCategory, changedFiles) === null;
}
