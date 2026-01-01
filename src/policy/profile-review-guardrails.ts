import type { EffectiveReviewPolicy, ProfileReviewPolicy, ReviewCapabilities } from './profile-resolver';

/**
 * Safety floors enforced when the task scope involves code changes.
 * These reviews are mandatory regardless of profile settings.
 */
const CODE_CHANGING_SAFETY_FLOORS: ReadonlyMap<string, boolean> = new Map([
    ['code', true],
    ['security', true],
    ['db', true],
    ['refactor', true]
]);

/**
 * Scope categories that are eligible for profile-driven review lightening.
 * Only these non-code categories allow profiles to relax mandatory reviews.
 */
const LIGHTENABLE_SCOPE_CATEGORIES = new Set(['docs-only', 'test-only', 'config-only', 'audit-only']);

const TRIGGER_GATED_AUTO_REVIEW_TYPES = new Set([
    'db',
    'security',
    'refactor',
    'api',
    'test',
    'performance',
    'infra',
    'dependency'
]);

const TEST_ONLY_SUPPRESSIBLE_REVIEW_TYPES = new Set(['code', 'security', 'refactor', 'performance']);
const DOCS_ONLY_SUPPRESSIBLE_REVIEW_TYPES = new Set(['code', 'refactor', 'test', 'performance']);
const LOCALIZATION_ONLY_SUPPRESSIBLE_REVIEW_TYPES = new Set(['code', 'security', 'refactor', 'test', 'performance']);

export interface ProfileReviewDecision {
    review_type: string;
    profile_wanted: boolean | 'auto';
    effective_value: boolean;
    decision:
        | 'profile_override'
        | 'profile_forced'
        | 'safety_floor_enforced'
        | 'capability_default'
        | 'lightened_by_profile'
        | 'domain_triggered'
        | 'preflight_required'
        | 'zero_diff_no_reviewable_scope'
        | 'not_applicable_no_domain_surface';
    reason: string;
}

export interface ProfileGuardrailResult {
    scope_category: string;
    is_code_changing_task: boolean;
    profile_name: string;
    guardrails_active: boolean;
    lightening_eligible: boolean;
    zero_diff_no_reviewable_scope: boolean;
    decisions: ProfileReviewDecision[];
    safety_floors_applied: string[];
}

export interface ProfileGuardrailOptions {
    domainSurface?: Record<string, boolean>;
    forceAllDomainReviews?: boolean;
    forceCodeReview?: boolean;
    localizationOnlyScope?: boolean;
    protectedControlPlaneChanged?: boolean;
    protectedControlPlaneDocsOnly?: boolean;
    zeroDiffBaselineOnly?: boolean;
}

function shouldLightenReviewForDocsOnlyScope(
    reviewType: string,
    profileValue: boolean | 'auto' | undefined,
    scopeCategory: string,
    options: ProfileGuardrailOptions
): boolean {
    if (profileValue !== true || scopeCategory !== 'docs-only') {
        return false;
    }
    if (DOCS_ONLY_SUPPRESSIBLE_REVIEW_TYPES.has(reviewType)) {
        return (
            options.protectedControlPlaneChanged !== true
            || options.protectedControlPlaneDocsOnly === true
        );
    }
    if (reviewType === 'security') {
        return options.domainSurface !== undefined && options.domainSurface.security === false;
    }
    return false;
}

function shouldLightenReviewForTestOnlyScope(
    reviewType: string,
    scopeCategory: string,
    options: ProfileGuardrailOptions
): boolean {
    if (
        scopeCategory !== 'test-only'
        || !TEST_ONLY_SUPPRESSIBLE_REVIEW_TYPES.has(reviewType)
        || options.protectedControlPlaneChanged === true
        || (reviewType === 'code' && options.forceCodeReview === true)
    ) {
        return false;
    }
    if (reviewType === 'security') {
        return options.domainSurface !== undefined && options.domainSurface.security === false;
    }
    return true;
}

function shouldLightenReviewForLocalizationOnlyScope(
    reviewType: string,
    options: ProfileGuardrailOptions
): boolean {
    return options.localizationOnlyScope === true
        && !options.forceCodeReview
        && LOCALIZATION_ONLY_SUPPRESSIBLE_REVIEW_TYPES.has(reviewType);
}

/** An empty diff has nothing to review; only explicit force flags or a protected change keep reviews. */
function isZeroDiffNoReviewableScope(scopeCategory: string, options: ProfileGuardrailOptions): boolean {
    return scopeCategory === 'empty'
        && options.zeroDiffBaselineOnly === true
        && options.forceAllDomainReviews !== true
        && options.forceCodeReview !== true
        && options.protectedControlPlaneChanged !== true;
}

/** Every scope outside the lightenable categories counts as code, unless there is nothing to review. */
export function isCodeChangingScope(scopeCategory: string, options: ProfileGuardrailOptions): boolean {
    return !isZeroDiffNoReviewableScope(scopeCategory, options) && !LIGHTENABLE_SCOPE_CATEGORIES.has(scopeCategory);
}

/**
 * Merge profile review_policy overlay onto review-capabilities config.
 *
 * Resolution rules:
 * - Profile `true` / `false` overrides the capability-level default.
 * - Profile `"auto"` defers to the review-capabilities config value.
 * - Capabilities not mentioned in the profile are passed through unchanged.
 * - After merge, safety floors are applied for code-changing tasks.
 *
 * Safety floors for code-changing tasks enforce:
 * - `code: true` — mandatory code review
 * - `security: true` — mandatory when trigger fires (enforced via 'auto' floor)
 * - `db: true` — mandatory when trigger fires (enforced via 'auto' floor)
 * - `refactor: true` — mandatory when trigger fires (enforced via 'auto' floor)
 *
 * For non-code scopes (docs-only, config-only, audit-only), profiles may relax
 * reviews freely.
 */
export function mergeReviewPolicy(
    profilePolicy: ProfileReviewPolicy,
    capabilities: ReviewCapabilities,
    isCodeChangingTask: boolean
): { merged: EffectiveReviewPolicy; floorsApplied: string[] } {
    const merged: EffectiveReviewPolicy = {} as EffectiveReviewPolicy;
    const floorsApplied: string[] = [];

    for (const key of Object.keys(capabilities)) {
        const profileValue = key in profilePolicy ? profilePolicy[key] : undefined;
        if (profileValue === 'auto' || profileValue === undefined) {
            merged[key] = capabilities[key] ? capabilities[key] : false;
        } else {
            merged[key] = profileValue;
        }
    }

    // Include any extra profile keys not in capabilities
    for (const key of Object.keys(profilePolicy)) {
        if (!(key in merged)) {
            merged[key] = profilePolicy[key];
        }
    }

    if (isCodeChangingTask) {
        for (const [floorKey, floorValue] of CODE_CHANGING_SAFETY_FLOORS) {
            const currentValue = merged[floorKey];
            if (currentValue !== floorValue) {
                merged[floorKey] = floorValue;
                floorsApplied.push(`${floorKey}: profile wanted ${String(currentValue)}, safety floor enforced ${String(floorValue)}`);
            }
        }
    }

    return { merged, floorsApplied };
}

interface MergedReview {
    type: string;
    profileValue: boolean | 'auto' | undefined;
    capabilityValue: boolean;
    wanted: boolean;
    floored: boolean;
}

interface GuardrailScope {
    category: string;
    profileName: string;
    zeroDiffNoReviewableScope: boolean;
    lighteningEligible: boolean;
    options: ProfileGuardrailOptions;
}

function describeScopeLightening(reviewType: string, scope: GuardrailScope): string {
    if (scope.options.localizationOnlyScope === true) {
        return `${reviewType} review suppressed because scope is localization-only and no source/security/control-plane trigger requires it`;
    }
    return scope.category === 'test-only'
        ? `${reviewType} review suppressed because scope is test-only and no source/security/control-plane trigger requires it`
        : `${reviewType} review lightened by profile '${scope.profileName}' for true ${scope.category} scope`;
}

/** The first matching rule decides, from scope suppression through domain evidence to the plain profile value. */
function decideProfileReview(
    review: MergedReview,
    scope: GuardrailScope
): Pick<ProfileReviewDecision, 'effective_value' | 'decision' | 'reason'> {
    const { type: reviewType, profileValue, wanted } = review;
    const { category, profileName, options } = scope;
    if (scope.zeroDiffNoReviewableScope) {
        return {
            effective_value: false,
            decision: 'zero_diff_no_reviewable_scope',
            reason: `${reviewType} review suppressed because current preflight is BASELINE_ONLY with no reviewable diff; audited no-op evidence is required before completion`
        };
    }
    if (reviewType === 'code' && options.forceCodeReview === true) {
        return {
            effective_value: true,
            decision: 'profile_forced',
            reason: `${reviewType} review explicitly forced by task preflight override`
        };
    }
    if (shouldLightenReviewForDocsOnlyScope(reviewType, profileValue, category, options)
        || shouldLightenReviewForTestOnlyScope(reviewType, category, options)
        || shouldLightenReviewForLocalizationOnlyScope(reviewType, options)) {
        return {
            effective_value: false,
            decision: 'lightened_by_profile',
            reason: describeScopeLightening(reviewType, scope)
        };
    }

    const triggerGated = wanted && TRIGGER_GATED_AUTO_REVIEW_TYPES.has(reviewType);
    if (triggerGated && options.domainSurface !== undefined) {
        const surfacePresent = options.domainSurface[reviewType] === true;
        if (!surfacePresent && options.forceAllDomainReviews === true) {
            return {
                effective_value: true,
                decision: 'profile_forced',
                reason: `${reviewType} review explicitly forced by profile '${profileName}' even though no ${reviewType} domain surface evidence was found`
            };
        }
        if (profileValue !== true) {
            return surfacePresent
                ? {
                    effective_value: true,
                    decision: 'domain_triggered',
                    reason: `${reviewType} review requested by profile '${profileName}' and kept because ${reviewType} domain surface evidence is present`
                }
                : {
                    effective_value: false,
                    decision: 'not_applicable_no_domain_surface',
                    reason: `${reviewType} review requested by profile '${profileName}', but no ${reviewType} trigger or project surface evidence was found`
                };
        }
    }
    return { effective_value: wanted, ...describeProfileValueDecision(review, scope) };
}

function describeProfileValueDecision(
    review: MergedReview,
    scope: GuardrailScope
): Pick<ProfileReviewDecision, 'decision' | 'reason'> {
    const { type: reviewType, profileValue, wanted } = review;
    const { profileName } = scope;
    if (review.floored) {
        return {
            decision: 'safety_floor_enforced',
            reason: `${reviewType} review is mandatory for code-changing tasks; profile '${profileName}' wanted ${String(profileValue ?? 'auto')} but safety floor enforced true`
        };
    }
    if (profileValue === 'auto' || profileValue === undefined) {
        return {
            decision: 'capability_default',
            reason: `${reviewType} review deferred to review-capabilities.json (${String(review.capabilityValue)})`
        };
    }
    if (profileValue === false && scope.lighteningEligible && !wanted) {
        return {
            decision: 'lightened_by_profile',
            reason: `${reviewType} review lightened by profile '${profileName}' for ${scope.category} scope`
        };
    }
    if (profileValue === true && wanted) {
        return { decision: 'profile_forced', reason: `${reviewType} review forced by profile '${profileName}'` };
    }
    return {
        decision: 'profile_override',
        reason: `${reviewType} review set to ${String(profileValue)} by profile '${profileName}'`
    };
}

/**
 * Apply profile guardrails with full diagnostics.
 *
 * Produces a decision record for each review type showing:
 * - what the profile wanted
 * - what the effective value is
 * - why (safety floor, profile override, capability default, or lightened)
 */
export function applyProfileGuardrails(
    profilePolicy: ProfileReviewPolicy,
    capabilities: ReviewCapabilities,
    scopeCategory: string,
    profileName: string,
    options: ProfileGuardrailOptions = {}
): ProfileGuardrailResult {
    const zeroDiffNoReviewableScope = isZeroDiffNoReviewableScope(scopeCategory, options);
    const isCodeChangingTask = isCodeChangingScope(scopeCategory, options);
    const lightEligible = zeroDiffNoReviewableScope || LIGHTENABLE_SCOPE_CATEGORIES.has(scopeCategory);

    const { merged, floorsApplied } = mergeReviewPolicy(profilePolicy, capabilities, isCodeChangingTask);
    const scope: GuardrailScope = {
        category: scopeCategory,
        profileName,
        zeroDiffNoReviewableScope,
        lighteningEligible: lightEligible,
        options
    };
    const decisions = Object.keys(merged).map((key): ProfileReviewDecision => {
        const profileValue = key in profilePolicy ? profilePolicy[key] : undefined;
        const { effective_value, decision, reason } = decideProfileReview({
            type: key,
            profileValue,
            capabilityValue: capabilities[key] ?? false,
            wanted: merged[key] === true,
            floored: floorsApplied.some((f) => f.startsWith(`${key}:`))
        }, scope);
        return { review_type: key, profile_wanted: profileValue ?? 'auto', effective_value, decision, reason };
    });

    return {
        scope_category: scopeCategory,
        is_code_changing_task: isCodeChangingTask,
        profile_name: profileName,
        guardrails_active: isCodeChangingTask,
        lightening_eligible: lightEligible,
        zero_diff_no_reviewable_scope: zeroDiffNoReviewableScope,
        decisions,
        safety_floors_applied: floorsApplied
    };
}
