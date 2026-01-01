import { isPlainRecord } from '../core/records';
import { BUILT_IN_REVIEW_TYPE_IDS } from '../core/review-catalog';
import type { ReviewRemediationDeltaCategory } from './review-remediation-rerun-policy';

export const LEGACY_REVIEW_REMEDIATION_DELTA_ELIGIBLE_REVIEW_TYPES = Object.freeze([
    'code',
    'refactor',
    'test'
] as const);

export const REVIEW_REMEDIATION_DELTA_ELIGIBLE_REVIEW_TYPES = Object.freeze([
    ...BUILT_IN_REVIEW_TYPE_IDS
].sort());

export const REVIEW_REMEDIATION_REVIEW_TYPE_ID_PATTERN =
    '^(?=.{1,48}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$';

const REVIEW_REMEDIATION_REVIEW_TYPE_ID_REGEX = new RegExp(
    REVIEW_REMEDIATION_REVIEW_TYPE_ID_PATTERN,
    'u'
);

export const REVIEW_REMEDIATION_FORCE_FULL_CATEGORIES = Object.freeze([
    'ambiguous',
    'generated_churn',
    'global'
] as const);

export interface ReviewRemediationModePolicy {
    schema_version: 1 | 2;
    policy_id: 'conservative_review_remediation_mode_v1';
    initial_review_mode: 'FULL';
    delta_eligible_review_types: string[];
    force_full_categories: ReviewRemediationDeltaCategory[];
    max_delta_changed_files: number;
    max_delta_changed_lines: number;
    max_consecutive_delta_reviews: number;
}

export interface ReviewRemediationModePolicyResolution {
    policy: ReviewRemediationModePolicy;
    diagnostics: string[];
    legacy_fallback: boolean;
}

export interface ReviewRemediationModePolicyValidationOptions {
    allowedReviewTypeIds?: readonly string[];
}

export interface ReviewRemediationModePolicySummary {
    configured: boolean;
    legacy_full_only: boolean;
    policy_id: ReviewRemediationModePolicy['policy_id'];
    initial_review_mode: 'FULL';
    delta_eligible_review_types: string[];
    max_delta_changed_files: number;
    max_delta_changed_lines: number;
    max_consecutive_delta_reviews: number;
    diagnostics: string[];
}

const POLICY_KEYS = [
    'schema_version',
    'policy_id',
    'initial_review_mode',
    'delta_eligible_review_types',
    'force_full_categories',
    'max_delta_changed_files',
    'max_delta_changed_lines',
    'max_consecutive_delta_reviews'
] as const;

const MAX_DELTA_CHANGED_FILES_SAFETY_CEILING = 4;
const MAX_DELTA_CHANGED_LINES_SAFETY_CEILING = 240;
const MAX_CONSECUTIVE_DELTA_REVIEWS_SAFETY_CEILING = 3;

const DEFAULT_POLICY: ReviewRemediationModePolicy = {
    schema_version: 2,
    policy_id: 'conservative_review_remediation_mode_v1',
    initial_review_mode: 'FULL',
    delta_eligible_review_types: [...REVIEW_REMEDIATION_DELTA_ELIGIBLE_REVIEW_TYPES],
    force_full_categories: [...REVIEW_REMEDIATION_FORCE_FULL_CATEGORIES],
    max_delta_changed_files: 4,
    max_delta_changed_lines: 240,
    max_consecutive_delta_reviews: 3
};

const LEGACY_FALLBACK_DIAGNOSTIC =
    'Legacy task profile policy snapshot missing review_remediation_mode_policy; resolved fail-closed to FULL-only remediation.';

const LEGACY_PROFILE_FALLBACK_DIAGNOSTIC =
    'is missing review_remediation_mode_policy; remediation reviews remain FULL-only until an explicit compatible policy is configured.';

export function missingReviewRemediationModePolicyWarning(profileName: string, builtIn: boolean): string {
    const fix = builtIn ? 'Run garda update or garda init to apply the built-in defaults.'
        : 'Add a schema-2 review_remediation_mode_policy to this user profile to enable eligible DELTA reviews.';
    return `Profile '${profileName}' is FULL-only because review_remediation_mode_policy is missing. ${fix}`;
}

const LEGACY_SCHEMA_FALLBACK_DIAGNOSTIC =
    'uses review_remediation_mode_policy schema version 1; remediation reviews remain FULL-only until init migrates the policy to schema version 2.';

function clonePolicy(policy: ReviewRemediationModePolicy): ReviewRemediationModePolicy {
    return {
        ...policy,
        delta_eligible_review_types: [...policy.delta_eligible_review_types],
        force_full_categories: [...policy.force_full_categories]
    };
}

export function normalizedStringList(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
        return null;
    }
    const normalized = [...new Set(value.map((entry) => entry.trim().toLowerCase()).filter(Boolean))].sort();
    return JSON.stringify(normalized) === JSON.stringify(value) ? normalized : null;
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function resolveDefaultReviewTypeIds(
    options: ReviewRemediationModePolicyValidationOptions
): string[] {
    if (!options.allowedReviewTypeIds) {
        return [...REVIEW_REMEDIATION_DELTA_ELIGIBLE_REVIEW_TYPES];
    }
    const reviewTypeIds = [...new Set([
        ...REVIEW_REMEDIATION_DELTA_ELIGIBLE_REVIEW_TYPES,
        ...options.allowedReviewTypeIds.map((reviewType) => reviewType.trim().toLowerCase())
    ])].filter(Boolean).sort();
    const invalid = reviewTypeIds.filter((reviewType) => (
        !REVIEW_REMEDIATION_REVIEW_TYPE_ID_REGEX.test(reviewType)
    ));
    if (invalid.length > 0) {
        throw new Error(`Review catalog contains invalid review lane identifiers: ${invalid.join(', ')}.`);
    }
    return reviewTypeIds;
}

export function buildDefaultReviewRemediationModePolicy(
    options: ReviewRemediationModePolicyValidationOptions = {}
): ReviewRemediationModePolicy {
    return {
        ...clonePolicy(DEFAULT_POLICY),
        delta_eligible_review_types: resolveDefaultReviewTypeIds(options)
    };
}

function getEligibleReviewTypeViolations(
    value: Record<string, unknown>,
    allowedReviewTypeIds: readonly string[] | undefined
): string[] {
    const eligibleReviewTypes = normalizedStringList(value.delta_eligible_review_types);
    if (!eligibleReviewTypes) {
        return ['review_remediation_mode_policy.delta_eligible_review_types must be a canonical array.'];
    }
    const violations: string[] = [];
    if (value.schema_version === 1 && eligibleReviewTypes.length === 0) {
        violations.push(
            'review_remediation_mode_policy.delta_eligible_review_types must be non-empty for schema version 1.'
        );
    }
    const structurallyUnsupported = eligibleReviewTypes.filter((reviewType) => (
        value.schema_version === 1
            ? !(LEGACY_REVIEW_REMEDIATION_DELTA_ELIGIBLE_REVIEW_TYPES as readonly string[]).includes(reviewType)
            : !REVIEW_REMEDIATION_REVIEW_TYPE_ID_REGEX.test(reviewType)
    ));
    if (structurallyUnsupported.length > 0) {
        violations.push(
            'review_remediation_mode_policy.delta_eligible_review_types contains invalid or unsupported ' +
            `schema-${String(value.schema_version)} review lane identifiers: ${structurallyUnsupported.join(', ')}.`
        );
    }
    if (value.schema_version === 2 && allowedReviewTypeIds) {
        const allowed = new Set(allowedReviewTypeIds);
        const absentFromCatalog = eligibleReviewTypes.filter((reviewType) => (
            REVIEW_REMEDIATION_REVIEW_TYPE_ID_REGEX.test(reviewType)
            && !allowed.has(reviewType)
        ));
        if (absentFromCatalog.length > 0) {
            violations.push(
                'review_remediation_mode_policy.delta_eligible_review_types contains review lanes ' +
                `absent from the review catalog: ${absentFromCatalog.join(', ')}.`
            );
        }
    }
    return violations;
}

function getForceFullCategoryViolations(value: unknown): string[] {
    const forceFullCategories = normalizedStringList(value);
    if (!forceFullCategories) {
        return ['review_remediation_mode_policy.force_full_categories must be a canonical array.'];
    }
    const violations: string[] = [];
    const missing = REVIEW_REMEDIATION_FORCE_FULL_CATEGORIES.filter((category) => (
        !forceFullCategories.includes(category)
    ));
    const unsupported = forceFullCategories.filter((category) => (
        !(REVIEW_REMEDIATION_FORCE_FULL_CATEGORIES as readonly string[]).includes(category)
    ));
    if (missing.length > 0) {
        violations.push(
            `review_remediation_mode_policy.force_full_categories cannot omit mandatory floors: ${missing.join(', ')}.`
        );
    }
    if (unsupported.length > 0) {
        violations.push(
            `review_remediation_mode_policy.force_full_categories contains unsupported categories: ${unsupported.join(', ')}.`
        );
    }
    return violations;
}

export function getReviewRemediationModePolicyViolations(
    value: unknown,
    options: ReviewRemediationModePolicyValidationOptions = {}
): string[] {
    if (!isPlainRecord(value)) {
        return ['review_remediation_mode_policy must be a JSON object.'];
    }
    const violations: string[] = [];
    for (const key of POLICY_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
            violations.push(`review_remediation_mode_policy.${key} is required.`);
        }
    }
    for (const key of Object.keys(value)) {
        if (!(POLICY_KEYS as readonly string[]).includes(key)) {
            violations.push(`review_remediation_mode_policy.${key} is not allowed.`);
        }
    }
    if (value.schema_version !== 1 && value.schema_version !== 2) {
        violations.push('review_remediation_mode_policy.schema_version must be 1 or 2.');
    }
    if (value.policy_id !== 'conservative_review_remediation_mode_v1') {
        violations.push(
            'review_remediation_mode_policy.policy_id must be "conservative_review_remediation_mode_v1".'
        );
    }
    if (value.initial_review_mode !== 'FULL') {
        violations.push('review_remediation_mode_policy.initial_review_mode must be FULL.');
    }
    violations.push(...getEligibleReviewTypeViolations(value, options.allowedReviewTypeIds));
    violations.push(...getForceFullCategoryViolations(value.force_full_categories));
    for (const [key, safetyCeiling] of [
        ['max_delta_changed_files', MAX_DELTA_CHANGED_FILES_SAFETY_CEILING],
        ['max_delta_changed_lines', MAX_DELTA_CHANGED_LINES_SAFETY_CEILING],
        ['max_consecutive_delta_reviews', MAX_CONSECUTIVE_DELTA_REVIEWS_SAFETY_CEILING]
    ] as const) {
        const candidate = value[key];
        if (!isPositiveInteger(candidate)) {
            violations.push(`review_remediation_mode_policy.${key} must be a positive integer.`);
        } else if (candidate > safetyCeiling) {
            violations.push(
                `review_remediation_mode_policy.${key} cannot exceed mandatory safety ceiling ${safetyCeiling}.`
            );
        }
    }
    return violations;
}

export function validateReviewRemediationModePolicy(
    value: unknown,
    options: ReviewRemediationModePolicyValidationOptions = {}
): ReviewRemediationModePolicy {
    const violations = getReviewRemediationModePolicyViolations(value, options);
    if (violations.length > 0) {
        throw new Error(`Review remediation mode policy is invalid: ${violations.join(' ')}`);
    }
    return clonePolicy(value as unknown as ReviewRemediationModePolicy);
}

export function migrateReviewRemediationModePolicyLaneDefaults(
    value: unknown,
    options: ReviewRemediationModePolicyValidationOptions = {}
): unknown {
    if (!isPlainRecord(value) || value.schema_version !== 1) {
        return value;
    }
    if (getReviewRemediationModePolicyViolations(value).length > 0) {
        return value;
    }
    const legacyEligibleReviewTypes = normalizedStringList(value.delta_eligible_review_types) ?? [];
    const newlyEligibleReviewTypes = resolveDefaultReviewTypeIds(options).filter((reviewType) => (
        !(LEGACY_REVIEW_REMEDIATION_DELTA_ELIGIBLE_REVIEW_TYPES as readonly string[]).includes(reviewType)
    ));
    return {
        ...value,
        schema_version: 2,
        delta_eligible_review_types: [...new Set([
            ...legacyEligibleReviewTypes,
            ...newlyEligibleReviewTypes
        ])].sort()
    };
}

export function resolveReviewRemediationModePolicyFromProfile(
    value: unknown,
    profileName: string,
    options: ReviewRemediationModePolicyValidationOptions = {}
): ReviewRemediationModePolicyResolution {
    if (value === undefined) {
        return {
            policy: buildDefaultReviewRemediationModePolicy(),
            diagnostics: [`Profile '${profileName}' ${LEGACY_PROFILE_FALLBACK_DIAGNOSTIC}`],
            legacy_fallback: true
        };
    }
    const policy = validateReviewRemediationModePolicy(value, options);
    if (policy.schema_version === 1) {
        return {
            policy,
            diagnostics: [`Profile '${profileName}' ${LEGACY_SCHEMA_FALLBACK_DIAGNOSTIC}`],
            legacy_fallback: true
        };
    }
    return {
        policy,
        diagnostics: [
            `Profile '${profileName}' explicitly enables conservative FULL/DELTA remediation ` +
            `with policy '${policy.policy_id}'.`
        ],
        legacy_fallback: false
    };
}

export function resolveReviewRemediationModePolicyFromSnapshot(
    snapshot: unknown
): ReviewRemediationModePolicyResolution {
    if (!isPlainRecord(snapshot) || snapshot.review_remediation_mode_policy === undefined) {
        return {
            policy: buildDefaultReviewRemediationModePolicy(),
            diagnostics: [LEGACY_FALLBACK_DIAGNOSTIC],
            legacy_fallback: true
        };
    }
    const diagnostics = Array.isArray(snapshot.review_remediation_mode_policy_diagnostics)
        ? snapshot.review_remediation_mode_policy_diagnostics.map((entry) => String(entry))
        : [];
    const policy = validateReviewRemediationModePolicy(snapshot.review_remediation_mode_policy);
    if (policy.schema_version === 1) {
        return {
            policy,
            diagnostics: [...diagnostics, `Task profile snapshot ${LEGACY_SCHEMA_FALLBACK_DIAGNOSTIC}`],
            legacy_fallback: true
        };
    }
    return {
        policy,
        diagnostics,
        legacy_fallback: false
    };
}

export function summarizeReviewRemediationModePolicy(
    resolution: ReviewRemediationModePolicyResolution
): ReviewRemediationModePolicySummary {
    return {
        configured: !resolution.legacy_fallback,
        legacy_full_only: resolution.legacy_fallback,
        policy_id: resolution.policy.policy_id,
        initial_review_mode: resolution.policy.initial_review_mode,
        delta_eligible_review_types: resolution.legacy_fallback
            ? []
            : [...resolution.policy.delta_eligible_review_types],
        max_delta_changed_files: resolution.policy.max_delta_changed_files,
        max_delta_changed_lines: resolution.policy.max_delta_changed_lines,
        max_consecutive_delta_reviews: resolution.policy.max_consecutive_delta_reviews,
        diagnostics: [...resolution.diagnostics]
    };
}
