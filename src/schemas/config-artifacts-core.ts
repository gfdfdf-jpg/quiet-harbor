import { UNTRACKED_BUILD_OUTPUT_CONFIG_KEY, normalizeUntrackedBuildOutputRegexes } from '../core/build-output-paths';
import {
    cloneUnknownProperties,
    ensurePlainObject,
    normalizeBooleanLike,
    normalizeInteger,
    normalizeNonEmptyString,
    normalizeOptionalString,
    normalizeStringArray
} from './shared';
import { REVIEW_CAPABILITY_KEYS } from '../core/review-capabilities';
import { TRIGGER_NAME_TOKENS_CONFIG_KEY, normalizeTriggerNameTokens } from '../gates/preflight/trigger-name-tokens';
import { normalizeReviewCatalog } from '../core/review-catalog';
import {
    ORDINARY_DOC_PATHS_CONFIG_KEY,
    normalizeOrdinaryDocPathPatterns
} from '../core/ordinary-doc-paths';
import { normalizeIntegerArray } from './config-artifacts-shared';

export { validateProfilesConfig } from './config-artifacts-profiles';
export { validateReviewArtifactStorageConfig, validateRuntimeRetentionConfig } from './config-artifacts-retention';

export function validateReviewCapabilitiesConfig(input: unknown): Record<string, boolean> {
    const raw = ensurePlainObject(input, 'review-capabilities');
    const normalized: Record<string, boolean> = {};

    for (const [key, value] of Object.entries(raw)) {
        normalized[key] = normalizeBooleanLike(value, `review-capabilities.${key}`);
    }

    for (const requiredKey of REVIEW_CAPABILITY_KEYS) {
        if (!(requiredKey in normalized)) {
            throw new Error(`review-capabilities.${requiredKey} is required.`);
        }
    }

    return normalized;
}

export function validateReviewCatalogConfig(input: unknown): Record<string, unknown> {
    return normalizeReviewCatalog(input) as unknown as Record<string, unknown>;
}

export function validatePathsConfig(input: unknown): Record<string, unknown> {
    const raw = ensurePlainObject(input, 'paths');
    const knownKeys = new Set([
        'metrics_path',
        'runtime_roots',
        'fast_path_roots',
        'fast_path_allowed_regexes',
        'fast_path_sensitive_regexes',
        'sql_or_migration_regexes',
        'test_refactor_changed_lines_threshold',
        'triggers',
        'code_like_regexes',
        UNTRACKED_BUILD_OUTPUT_CONFIG_KEY,
        ORDINARY_DOC_PATHS_CONFIG_KEY,
        TRIGGER_NAME_TOKENS_CONFIG_KEY
    ]);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    if (raw[TRIGGER_NAME_TOKENS_CONFIG_KEY] !== undefined)
        normalized[TRIGGER_NAME_TOKENS_CONFIG_KEY] = normalizeTriggerNameTokens(raw[TRIGGER_NAME_TOKENS_CONFIG_KEY], `paths.${TRIGGER_NAME_TOKENS_CONFIG_KEY}`);

    if (raw[UNTRACKED_BUILD_OUTPUT_CONFIG_KEY] !== undefined)
        normalized[UNTRACKED_BUILD_OUTPUT_CONFIG_KEY] = normalizeUntrackedBuildOutputRegexes(raw[UNTRACKED_BUILD_OUTPUT_CONFIG_KEY]);

    normalized.metrics_path = normalizeNonEmptyString(raw.metrics_path, 'paths.metrics_path');
    normalized.runtime_roots = normalizeStringArray(raw.runtime_roots, 'paths.runtime_roots', { allowScalar: true });
    normalized.fast_path_roots = normalizeStringArray(raw.fast_path_roots, 'paths.fast_path_roots', { allowScalar: true });

    if (raw.fast_path_allowed_regexes !== undefined) {
        normalized.fast_path_allowed_regexes = normalizeStringArray(raw.fast_path_allowed_regexes, 'paths.fast_path_allowed_regexes', { allowScalar: true });
    }

    if (raw.fast_path_sensitive_regexes !== undefined) {
        normalized.fast_path_sensitive_regexes = normalizeStringArray(raw.fast_path_sensitive_regexes, 'paths.fast_path_sensitive_regexes', { allowScalar: true });
    }

    if (raw.sql_or_migration_regexes !== undefined) {
        normalized.sql_or_migration_regexes = normalizeStringArray(raw.sql_or_migration_regexes, 'paths.sql_or_migration_regexes', { allowScalar: true });
    }

    if (raw.test_refactor_changed_lines_threshold !== undefined) {
        normalized.test_refactor_changed_lines_threshold = normalizeInteger(
            raw.test_refactor_changed_lines_threshold,
            'paths.test_refactor_changed_lines_threshold',
            { minimum: 1 }
        );
    }

    if (raw.code_like_regexes !== undefined) {
        normalized.code_like_regexes = normalizeStringArray(raw.code_like_regexes, 'paths.code_like_regexes', { allowScalar: true });
    }

    if (raw[ORDINARY_DOC_PATHS_CONFIG_KEY] !== undefined) {
        normalized[ORDINARY_DOC_PATHS_CONFIG_KEY] = normalizeOrdinaryDocPathPatterns(
            raw[ORDINARY_DOC_PATHS_CONFIG_KEY],
            `paths.${ORDINARY_DOC_PATHS_CONFIG_KEY}`,
            { allowScalar: true }
        );
    }

    const triggers = ensurePlainObject(raw.triggers, 'paths.triggers');
    const triggersMap: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(triggers)) {
        triggersMap[key] = normalizeStringArray(value, `paths.triggers.${key}`, { allowScalar: true });
    }

    if (Object.keys(triggersMap).length === 0) {
        throw new Error('paths.triggers must not be empty.');
    }

    normalized.triggers = triggersMap;

    return normalized;
}

export function validateTokenEconomyConfig(input: unknown): Record<string, unknown> {
    const raw = ensurePlainObject(input, 'token-economy');
    const knownKeys = new Set([
        'enabled',
        'enabled_depths',
        'strip_examples',
        'strip_code_blocks',
        'scoped_diffs',
        'compact_reviewer_output',
        'fail_tail_lines'
    ]);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.enabled = normalizeBooleanLike(raw.enabled, 'token-economy.enabled');
    normalized.enabled_depths = normalizeIntegerArray(raw.enabled_depths, 'token-economy.enabled_depths', { allowScalar: true, minimum: 0 });
    normalized.strip_examples = normalizeBooleanLike(raw.strip_examples, 'token-economy.strip_examples');
    normalized.strip_code_blocks = normalizeBooleanLike(raw.strip_code_blocks, 'token-economy.strip_code_blocks');
    normalized.scoped_diffs = normalizeBooleanLike(raw.scoped_diffs, 'token-economy.scoped_diffs');
    normalized.compact_reviewer_output = normalizeBooleanLike(raw.compact_reviewer_output, 'token-economy.compact_reviewer_output');
    normalized.fail_tail_lines = normalizeInteger(raw.fail_tail_lines, 'token-economy.fail_tail_lines', { minimum: 1 });

    return normalized;
}

function validateContextLookupObject(input: unknown, fieldName: string): Record<string, unknown> {
    const raw = ensurePlainObject(input, fieldName);
    return {
        ...raw,
        context_key: normalizeNonEmptyString(raw.context_key, `${fieldName}.context_key`)
    };
}

function validateOutputFilterOperation(input: unknown, fieldName: string): Record<string, unknown> {
    const raw = ensurePlainObject(input, fieldName);
    const knownKeys = new Set(['type', 'pattern', 'replacement', 'suffix', 'max_chars']);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.type = normalizeNonEmptyString(raw.type, `${fieldName}.type`);
    if (raw.pattern !== undefined) {
        normalized.pattern = normalizeNonEmptyString(raw.pattern, `${fieldName}.pattern`);
    }

    if (raw.replacement !== undefined) {
        normalized.replacement = normalizeOptionalString(raw.replacement) ?? '';
    }

    if (raw.suffix !== undefined) {
        normalized.suffix = normalizeOptionalString(raw.suffix) ?? '';
    }

    if (raw.max_chars !== undefined) {
        normalized.max_chars = normalizeInteger(raw.max_chars, `${fieldName}.max_chars`, { minimum: 1 });
    }

    return normalized;
}

function validateOutputFilterParser(input: unknown, fieldName: string): Record<string, unknown> {
    const raw = ensurePlainObject(input, fieldName);
    const knownKeys = new Set(['type', 'strategy', 'max_matches', 'tail_count', 'max_lines']);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.type = normalizeNonEmptyString(raw.type, `${fieldName}.type`);

    if (raw.strategy !== undefined) {
        normalized.strategy = typeof raw.strategy === 'string'
            ? normalizeNonEmptyString(raw.strategy, `${fieldName}.strategy`)
            : validateContextLookupObject(raw.strategy, `${fieldName}.strategy`);
    }

    if (raw.max_matches !== undefined) {
        normalized.max_matches = normalizeInteger(raw.max_matches, `${fieldName}.max_matches`, { minimum: 1 });
    }

    if (raw.max_lines !== undefined) {
        normalized.max_lines = normalizeInteger(raw.max_lines, `${fieldName}.max_lines`, { minimum: 1 });
    }

    if (raw.tail_count !== undefined) {
        normalized.tail_count = (typeof raw.tail_count === 'object' && raw.tail_count !== null)
            ? validateContextLookupObject(raw.tail_count, `${fieldName}.tail_count`)
            : normalizeInteger(raw.tail_count, `${fieldName}.tail_count`, { minimum: 1 });
    }

    return normalized;
}

function validateOutputFilterProfile(input: unknown, fieldName: string): Record<string, unknown> {
    const raw = ensurePlainObject(input, fieldName);
    const knownKeys = new Set(['description', 'emit_when_empty', 'operations', 'parser']);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.description = normalizeNonEmptyString(raw.description, `${fieldName}.description`);
    if (raw.emit_when_empty !== undefined) {
        normalized.emit_when_empty = normalizeOptionalString(raw.emit_when_empty) ?? '';
    }

    if (raw.operations !== undefined) {
        if (!Array.isArray(raw.operations) || raw.operations.length === 0) {
            throw new Error(`${fieldName}.operations must be a non-empty array.`);
        }

        normalized.operations = raw.operations.map((operation, index) => (
            validateOutputFilterOperation(operation, `${fieldName}.operations[${index}]`)
        ));
    }

    if (raw.parser !== undefined) {
        normalized.parser = validateOutputFilterParser(raw.parser, `${fieldName}.parser`);
    }

    if (normalized.operations === undefined && normalized.parser === undefined) {
        throw new Error(`${fieldName} must define operations, parser, or both.`);
    }

    return normalized;
}

export function validateOutputFiltersConfig(input: unknown): Record<string, unknown> {
    const raw = ensurePlainObject(input, 'output-filters');
    const knownKeys = new Set(['version', 'passthrough_ceiling', 'profiles']);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.version = normalizeInteger(raw.version, 'output-filters.version', { minimum: 1 });
    if (raw.passthrough_ceiling !== undefined) {
        const passthrough = ensurePlainObject(raw.passthrough_ceiling, 'output-filters.passthrough_ceiling');
        normalized.passthrough_ceiling = {
            ...passthrough,
            max_lines: normalizeInteger(passthrough.max_lines, 'output-filters.passthrough_ceiling.max_lines', { minimum: 1 }),
            strategy: normalizeNonEmptyString(passthrough.strategy, 'output-filters.passthrough_ceiling.strategy')
        };
    }

    const profiles = ensurePlainObject(raw.profiles, 'output-filters.profiles');
    const profilesMap: Record<string, Record<string, unknown>> = {};
    for (const [key, value] of Object.entries(profiles)) {
        profilesMap[key] = validateOutputFilterProfile(value, `output-filters.profiles.${key}`);
    }

    if (Object.keys(profilesMap).length === 0) {
        throw new Error('output-filters.profiles must not be empty.');
    }

    normalized.profiles = profilesMap;

    return normalized;
}

export function validateSkillPacksConfig(input: unknown): Record<string, unknown> {
    const raw = ensurePlainObject(input, 'skill-packs');
    const knownKeys = new Set(['version', 'installed_packs']);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.version = normalizeInteger(raw.version, 'skill-packs.version', { minimum: 1 });

    const installedPacks = normalizeStringArray(raw.installed_packs, 'skill-packs.installed_packs', { allowScalar: true });
    normalized.installed_packs = Array.from(new Set(installedPacks));

    return normalized;
}

const VALID_OPTIONAL_SKILL_SELECTION_POLICY_MODES = new Set(['off', 'optional', 'mandatory', 'advisory', 'required', 'strict']);

export function validateOptionalSkillSelectionPolicyConfig(input: unknown): Record<string, unknown> {
    const raw = ensurePlainObject(input, 'optional-skill-selection-policy');
    const knownKeys = new Set(['version', 'mode']);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.version = normalizeInteger(raw.version, 'optional-skill-selection-policy.version', { minimum: 1 });

    const mode = normalizeNonEmptyString(raw.mode, 'optional-skill-selection-policy.mode').toLowerCase();
    if (!VALID_OPTIONAL_SKILL_SELECTION_POLICY_MODES.has(mode)) {
        throw new Error(
            `optional-skill-selection-policy.mode must be one of: ${[...VALID_OPTIONAL_SKILL_SELECTION_POLICY_MODES].join(', ')}.`
        );
    }
    normalized.mode = mode;

    return normalized;
}

export function validateIsolationModeConfig(input: unknown): Record<string, unknown> {
    const raw = ensurePlainObject(input, 'isolation-mode');
    const knownKeys = new Set([
        'enabled',
        'enforcement',
        'require_manifest_match_before_task',
        'refuse_on_preflight_drift',
        'use_sandbox',
        'same_user_limitation_notice'
    ]);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.enabled = normalizeBooleanLike(raw.enabled, 'isolation-mode.enabled');
    normalized.enforcement = normalizeNonEmptyString(raw.enforcement, 'isolation-mode.enforcement');
    if (normalized.enforcement !== 'STRICT' && normalized.enforcement !== 'LOG_ONLY') {
        throw new Error("isolation-mode.enforcement must be 'STRICT' or 'LOG_ONLY'.");
    }
    normalized.require_manifest_match_before_task = normalizeBooleanLike(
        raw.require_manifest_match_before_task,
        'isolation-mode.require_manifest_match_before_task'
    );
    normalized.refuse_on_preflight_drift = normalizeBooleanLike(
        raw.refuse_on_preflight_drift,
        'isolation-mode.refuse_on_preflight_drift'
    );
    normalized.use_sandbox = normalizeBooleanLike(raw.use_sandbox, 'isolation-mode.use_sandbox');

    if (raw.same_user_limitation_notice !== undefined) {
        normalized.same_user_limitation_notice = normalizeNonEmptyString(
            raw.same_user_limitation_notice,
            'isolation-mode.same_user_limitation_notice'
        );
    }

    return normalized;
}
