import {
    buildPromptReadyProfileEntry,
    cloneProfileEntry,
    KNOWN_REVIEW_TYPES,
    parseStrictDepth
} from '../../../cli/commands/profile/profile-model';
import type { ProfileFindingPolicyMutationRequest } from '../../../cli/commands/profile/profile-finding-policy';
import type { ProfileEntry } from '../../../cli/commands/profile/profile-types';
import { resolveReviewFollowUpPolicy, type ReviewFollowUpPolicy } from '../../../policy/profile-resolver';
import {
    buildDefaultReviewRemediationModePolicy,
    validateReviewRemediationModePolicy,
    type ReviewRemediationModePolicy
} from '../../../policy/review-remediation-mode-policy';

export interface UiProfileRequest {
    operation?: unknown;
    mode?: unknown;
    confirmation?: unknown;
    profile_name?: unknown;
    copy_from?: unknown;
    description?: unknown;
    depth?: unknown;
    task_decomposition?: unknown;
    review_policy?: unknown;
    review_follow_up_policy?: unknown;
    review_remediation_mode_policy?: unknown;
    policy_preset?: unknown;
    policy_copy_from?: unknown;
    policy_reset?: unknown;
    policy_actions?: unknown;
    preview_sha256?: unknown;
}

export function normalizeProfileRequest(payload: unknown): UiProfileRequest {
    return payload && typeof payload === 'object' ? payload as UiProfileRequest : {};
}

export function normalizeProfileName(value: unknown, fieldName = 'profile_name'): string {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name) {
        throw new Error(`${fieldName} is required.`);
    }
    return name;
}

function normalizeDescription(value: unknown, fallback: string): string {
    const text = typeof value === 'string' ? value.trim() : '';
    return text || fallback;
}

function normalizeDepth(value: unknown, fallback: number): number {
    if (value === undefined || value === null || value === '') {
        return fallback;
    }
    return parseStrictDepth(String(value));
}

function normalizeTaskDecomposition(
    value: unknown,
    fallback: ProfileEntry['task_decomposition']
): ProfileEntry['task_decomposition'] {
    if (value === undefined) {
        return fallback ? { ...fallback } : undefined;
    }
    if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
        || Object.keys(value).length !== 1
        || !Object.hasOwn(value, 'enabled')
        || typeof (value as Record<string, unknown>).enabled !== 'boolean'
    ) {
        throw new Error('task_decomposition must be exactly { "enabled": boolean }.');
    }
    return { enabled: (value as Record<string, unknown>).enabled as boolean };
}

function normalizeReviewPolicy(value: unknown, fallback: Record<string, boolean | 'auto'>): Record<string, boolean | 'auto'> {
    const raw = value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
    const normalized: Record<string, boolean | 'auto'> = { ...fallback };
    for (const reviewType of KNOWN_REVIEW_TYPES) {
        const candidate = raw[reviewType] ?? fallback[reviewType] ?? 'auto';
        if (candidate === true || candidate === false || candidate === 'auto') {
            normalized[reviewType] = candidate;
            continue;
        }
        if (candidate === 'true' || candidate === 'required') {
            normalized[reviewType] = true;
            continue;
        }
        if (candidate === 'false' || candidate === 'disabled') {
            normalized[reviewType] = false;
            continue;
        }
        throw new Error(`review_policy.${reviewType} must be required, auto, or disabled.`);
    }
    return normalized;
}

function normalizeReviewFollowUpPolicy(value: unknown, fallback: ReviewFollowUpPolicy): ReviewFollowUpPolicy {
    if (value === undefined) {
        return {
            ...fallback,
            task_profile: { ...fallback.task_profile }
        };
    }
    const resolved = resolveReviewFollowUpPolicy(value, 'local-ui-profile-edit');
    if (resolved.diagnostics.some((diagnostic) => /invalid|malformed/u.test(diagnostic))) {
        throw new Error(resolved.diagnostics.join(' '));
    }
    return {
        ...resolved.policy,
        task_profile: { ...resolved.policy.task_profile }
    };
}

function normalizeReviewRemediationModePolicy(
    value: unknown,
    fallback: ProfileEntry['review_remediation_mode_policy']
): ReviewRemediationModePolicy | undefined {
    if (value === undefined) {
        return fallback
            ? validateReviewRemediationModePolicy(fallback, { allowedReviewTypeIds: KNOWN_REVIEW_TYPES })
            : undefined;
    }
    if (
        !value
        || typeof value !== 'object'
        || Array.isArray(value)
        || Object.keys(value).length !== 1
        || !Object.hasOwn(value, 'delta_eligible_review_types')
    ) {
        throw new Error(
            'review_remediation_mode_policy must be exactly { "delta_eligible_review_types": string[] }.'
        );
    }
    const rawEligibleReviewTypes = (value as Record<string, unknown>).delta_eligible_review_types;
    if (!Array.isArray(rawEligibleReviewTypes) || rawEligibleReviewTypes.some((entry) => typeof entry !== 'string')) {
        throw new Error('review_remediation_mode_policy.delta_eligible_review_types must be a string array.');
    }
    const eligibleReviewTypes = rawEligibleReviewTypes.map((entry) => entry.trim().toLowerCase());
    if (eligibleReviewTypes.some((entry) => !entry)) {
        throw new Error('review_remediation_mode_policy.delta_eligible_review_types cannot contain empty values.');
    }
    const unsupportedReviewTypes = [...new Set(eligibleReviewTypes)]
        .filter((entry) => !KNOWN_REVIEW_TYPES.includes(entry))
        .sort();
    if (unsupportedReviewTypes.length > 0) {
        throw new Error(
            'review_remediation_mode_policy.delta_eligible_review_types contains unsupported review lanes: ' +
            `${unsupportedReviewTypes.join(', ')}.`
        );
    }
    const basePolicy = fallback
        ? validateReviewRemediationModePolicy(fallback, { allowedReviewTypeIds: KNOWN_REVIEW_TYPES })
        : buildDefaultReviewRemediationModePolicy({ allowedReviewTypeIds: KNOWN_REVIEW_TYPES });
    return validateReviewRemediationModePolicy({
        ...basePolicy,
        schema_version: 2,
        delta_eligible_review_types: [...new Set(eligibleReviewTypes)].sort()
    }, { allowedReviewTypeIds: KNOWN_REVIEW_TYPES });
}

function optionalString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function buildFindingPolicyRequest(payload: UiProfileRequest): ProfileFindingPolicyMutationRequest {
    const actions = payload.policy_actions && typeof payload.policy_actions === 'object' && !Array.isArray(payload.policy_actions)
        ? payload.policy_actions as Record<string, unknown>
        : {};
    if (actions.fix_all_on_blocking !== undefined && typeof actions.fix_all_on_blocking !== 'boolean') {
        throw new Error('fix_all_on_blocking must be a boolean.');
    }
    if (actions.try_follow_up_delta !== undefined && typeof actions.try_follow_up_delta !== 'boolean') {
        throw new Error('try_follow_up_delta must be a boolean.');
    }
    return {
        targetProfile: normalizeProfileName(payload.profile_name),
        fixAllOnBlocking: actions.fix_all_on_blocking,
        tryFollowUpDelta: actions.try_follow_up_delta,
        preset: optionalString(payload.policy_preset),
        copyFrom: optionalString(payload.policy_copy_from),
        reset: payload.policy_reset === true,
        critical: optionalString(actions.critical),
        high: optionalString(actions.high),
        medium: optionalString(actions.medium),
        low: optionalString(actions.low),
        residualRisk: optionalString(actions.residual_risk)
    };
}

export function buildProfileEntryFromPayload(
    payload: UiProfileRequest,
    sourceEntry: ProfileEntry,
    fallbackDescription: string
): ProfileEntry {
    const prepared = buildPromptReadyProfileEntry(cloneProfileEntry(sourceEntry));
    const taskDecomposition = normalizeTaskDecomposition(
        payload.task_decomposition,
        prepared.task_decomposition
    );
    const reviewRemediationModePolicy = normalizeReviewRemediationModePolicy(
        payload.review_remediation_mode_policy,
        prepared.review_remediation_mode_policy
    );
    return {
        ...prepared,
        description: normalizeDescription(payload.description, fallbackDescription || prepared.description),
        depth: normalizeDepth(payload.depth, prepared.depth),
        ...(taskDecomposition ? { task_decomposition: taskDecomposition } : {}),
        review_policy: normalizeReviewPolicy(payload.review_policy, prepared.review_policy),
        review_follow_up_policy: normalizeReviewFollowUpPolicy(
            payload.review_follow_up_policy,
            prepared.review_follow_up_policy || resolveReviewFollowUpPolicy(undefined, 'local-ui-profile-edit').policy
        ),
        ...(reviewRemediationModePolicy
            ? { review_remediation_mode_policy: reviewRemediationModePolicy }
            : {})
    };
}
