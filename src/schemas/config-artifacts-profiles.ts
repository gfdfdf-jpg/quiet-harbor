import {
    cloneUnknownProperties,
    ensurePlainObject,
    normalizeBooleanLike,
    normalizeInteger,
    normalizeNonEmptyString
} from './shared';
import { normalizeReviewDependencyGraphDeclaration } from '../core/review-dependency-graph';
import {
    REVIEW_FINDING_POLICY_PRESETS,
    REVIEW_FINDING_SEVERITIES,
    isReviewFindingDispositionAction,
    isReviewFindingPolicyId
} from '../policy/profile-review-finding-policy';
import { validateReviewRemediationModePolicy } from '../policy/review-remediation-mode-policy';
import { assertNoUnknownKeys } from './config-artifacts-shared';

function normalizeReviewPolicyValue(value: unknown, fieldName: string): boolean | 'auto' {
    if (value === 'auto') {
        return 'auto';
    }
    return normalizeBooleanLike(value, fieldName);
}

function normalizeReviewFindingPolicyAction(value: unknown, fieldName: string): string {
    const action = normalizeNonEmptyString(value, fieldName);
    if (!isReviewFindingDispositionAction(action)) {
        throw new Error(`${fieldName} must be one of: fix_now, create_follow_up, ignore.`);
    }
    return action;
}

function validateReviewFindingPolicy(input: unknown, fieldName: string): Record<string, unknown> {
    const raw = ensurePlainObject(input, fieldName);
    const knownKeys = ['schema_version', 'policy_id', 'findings', 'residual_risk', 'fix_all_on_blocking', 'try_follow_up_delta'] as const;
    assertNoUnknownKeys(raw, knownKeys, fieldName);
    const normalized = cloneUnknownProperties(raw, new Set<string>(knownKeys));

    normalized.schema_version = normalizeInteger(raw.schema_version, `${fieldName}.schema_version`, { minimum: 1, maximum: 1 });
    const policyId = normalizeNonEmptyString(raw.policy_id, `${fieldName}.policy_id`);
    if (!isReviewFindingPolicyId(policyId)) {
        throw new Error(`${fieldName}.policy_id must be one of: soft, balanced, strict, custom.`);
    }
    normalized.policy_id = policyId;

    const findingsRaw = ensurePlainObject(raw.findings, `${fieldName}.findings`);
    assertNoUnknownKeys(findingsRaw, REVIEW_FINDING_SEVERITIES, `${fieldName}.findings`);
    const findings: Record<string, string> = {};
    for (const severity of REVIEW_FINDING_SEVERITIES) {
        findings[severity] = normalizeReviewFindingPolicyAction(
            findingsRaw[severity],
            `${fieldName}.findings.${severity}`
        );
    }
    if (findings.critical !== 'fix_now') {
        throw new Error(`${fieldName}.findings.critical is immutable and must be fix_now.`);
    }
    normalized.findings = findings;
    if (raw.fix_all_on_blocking !== undefined) {
        if (typeof raw.fix_all_on_blocking !== 'boolean') throw new Error(`${fieldName}.fix_all_on_blocking must be a boolean.`);
        normalized.fix_all_on_blocking = raw.fix_all_on_blocking;
    }
    if (raw.try_follow_up_delta !== undefined) {
        if (typeof raw.try_follow_up_delta !== 'boolean') throw new Error(`${fieldName}.try_follow_up_delta must be a boolean.`);
        normalized.try_follow_up_delta = raw.try_follow_up_delta;
    }
    normalized.residual_risk = normalizeReviewFindingPolicyAction(raw.residual_risk, `${fieldName}.residual_risk`);
    if (policyId !== 'custom') {
        const preset = REVIEW_FINDING_POLICY_PRESETS[policyId];
        for (const severity of REVIEW_FINDING_SEVERITIES) {
            if (findings[severity] !== preset.findings[severity]) {
                throw new Error(`${fieldName}.findings.${severity} must match ${policyId} preset.`);
            }
        }
        if (normalized.residual_risk !== preset.residual_risk) {
            throw new Error(`${fieldName}.residual_risk must match ${policyId} preset.`);
        }
    }

    return normalized;
}

function validateReviewFollowUpPolicy(input: unknown, fieldName: string): Record<string, unknown> {
    const raw = ensurePlainObject(input, fieldName);
    const knownKeys = ['schema_version', 'materialization_mode', 'task_profile'] as const;
    assertNoUnknownKeys(raw, knownKeys, fieldName);
    const mode = normalizeNonEmptyString(raw.materialization_mode, `${fieldName}.materialization_mode`);
    if (mode !== 'per_finding' && mode !== 'grouped_by_parent') {
        throw new Error(`${fieldName}.materialization_mode must be one of: per_finding, grouped_by_parent.`);
    }
    const taskProfileRaw = raw.task_profile === undefined
        ? { mode: 'one_level_lighter', fixed_profile: null }
        : ensurePlainObject(raw.task_profile, `${fieldName}.task_profile`);
    assertNoUnknownKeys(taskProfileRaw, ['mode', 'fixed_profile'], `${fieldName}.task_profile`);
    const taskProfileMode = normalizeNonEmptyString(taskProfileRaw.mode, `${fieldName}.task_profile.mode`);
    if (!['one_level_lighter', 'inherit_parent', 'by_severity', 'fixed_profile'].includes(taskProfileMode)) {
        throw new Error(
            `${fieldName}.task_profile.mode must be one of: one_level_lighter, inherit_parent, by_severity, fixed_profile.`
        );
    }
    const fixedProfile = taskProfileRaw.fixed_profile === null || taskProfileRaw.fixed_profile === undefined
        ? null
        : normalizeNonEmptyString(taskProfileRaw.fixed_profile, `${fieldName}.task_profile.fixed_profile`).toLowerCase();
    if (taskProfileMode === 'fixed_profile' && fixedProfile === null) {
        throw new Error(`${fieldName}.task_profile.fixed_profile is required when mode is fixed_profile.`);
    }
    if (taskProfileMode !== 'fixed_profile' && fixedProfile !== null) {
        throw new Error(`${fieldName}.task_profile.fixed_profile must be null unless mode is fixed_profile.`);
    }
    return {
        schema_version: normalizeInteger(raw.schema_version, `${fieldName}.schema_version`, { minimum: 1, maximum: 1 }),
        materialization_mode: mode,
        task_profile: {
            mode: taskProfileMode,
            fixed_profile: fixedProfile
        }
    };
}

function validateProfileTaskDecomposition(input: unknown, fieldName: string): { enabled: boolean } {
    const raw = ensurePlainObject(input, fieldName);
    const keys = Object.keys(raw);
    if (keys.length !== 1 || keys[0] !== 'enabled') {
        throw new Error(`${fieldName} must be exactly { "enabled": boolean }.`);
    }
    if (typeof raw.enabled !== 'boolean') {
        throw new Error(`${fieldName}.enabled must be a boolean.`);
    }
    return { enabled: raw.enabled };
}

const ALLOWED_TOKEN_ECONOMY_KEYS = ['enabled', 'strip_examples', 'strip_code_blocks', 'scoped_diffs', 'compact_reviewer_output'];
const ALLOWED_SKILLS_KEYS = ['auto_suggest'];

function validateProfileFlags(
    input: unknown,
    profilePath: string,
    section: 'token_economy' | 'skills',
    allowedKeys: readonly string[]
): Record<string, boolean> {
    const fieldName = `${profilePath}.${section}`;
    const flags: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(ensurePlainObject(input, fieldName))) {
        if (!allowedKeys.includes(key)) {
            throw new Error(`${fieldName}.${key} is not a recognized ${section} key.`);
        }
        flags[key] = normalizeBooleanLike(value, `${fieldName}.${key}`);
    }
    return flags;
}

function validateProfileEntry(input: unknown, profilePath: string): Record<string, unknown> {
    const raw = ensurePlainObject(input, profilePath);
    const knownKeys = new Set([
        'description',
        'depth',
        'task_decomposition',
        'review_policy',
        'review_finding_policy',
        'review_follow_up_policy',
        'review_remediation_mode_policy',
        'review_dependency_graph',
        'token_economy',
        'skills'
    ]);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.description = normalizeNonEmptyString(raw.description, `${profilePath}.description`);
    normalized.depth = normalizeInteger(raw.depth, `${profilePath}.depth`, { minimum: 1, maximum: 3 });

    if (raw.task_decomposition !== undefined) {
        normalized.task_decomposition = validateProfileTaskDecomposition(
            raw.task_decomposition,
            `${profilePath}.task_decomposition`
        );
    }

    const reviewPolicyRaw = ensurePlainObject(raw.review_policy, `${profilePath}.review_policy`);
    const reviewPolicy: Record<string, boolean | 'auto'> = {};
    for (const [key, value] of Object.entries(reviewPolicyRaw)) {
        reviewPolicy[key] = normalizeReviewPolicyValue(value, `${profilePath}.review_policy.${key}`);
    }
    normalized.review_policy = reviewPolicy;

    if (raw.review_finding_policy !== undefined) {
        normalized.review_finding_policy = validateReviewFindingPolicy(
            raw.review_finding_policy,
            `${profilePath}.review_finding_policy`
        );
    }
    if (raw.review_follow_up_policy !== undefined) {
        normalized.review_follow_up_policy = validateReviewFollowUpPolicy(
            raw.review_follow_up_policy,
            `${profilePath}.review_follow_up_policy`
        );
    }
    if (raw.review_remediation_mode_policy !== undefined) {
        normalized.review_remediation_mode_policy = validateReviewRemediationModePolicy(
            raw.review_remediation_mode_policy
        );
    }
    if (raw.review_dependency_graph !== undefined) {
        normalized.review_dependency_graph = normalizeReviewDependencyGraphDeclaration(
            raw.review_dependency_graph,
            `${profilePath}.review_dependency_graph`
        );
    }

    normalized.token_economy = validateProfileFlags(raw.token_economy, profilePath, 'token_economy', ALLOWED_TOKEN_ECONOMY_KEYS);
    normalized.skills = validateProfileFlags(raw.skills, profilePath, 'skills', ALLOWED_SKILLS_KEYS);

    return normalized;
}

export function validateProfilesConfig(input: unknown): Record<string, unknown> {
    const raw = ensurePlainObject(input, 'profiles');
    const knownKeys = new Set(['version', 'active_profile', 'built_in_profiles', 'user_profiles']);
    const normalized = cloneUnknownProperties(raw, knownKeys);

    normalized.version = normalizeInteger(raw.version, 'profiles.version', { minimum: 1 });
    normalized.active_profile = normalizeNonEmptyString(raw.active_profile, 'profiles.active_profile');

    const builtInRaw = ensurePlainObject(raw.built_in_profiles, 'profiles.built_in_profiles');
    const builtIn: Record<string, Record<string, unknown>> = {};
    for (const [name, entry] of Object.entries(builtInRaw)) {
        builtIn[name] = validateProfileEntry(entry, `profiles.built_in_profiles.${name}`);
    }
    if (Object.keys(builtIn).length === 0) {
        throw new Error('profiles.built_in_profiles must contain at least one profile.');
    }
    normalized.built_in_profiles = builtIn;

    const userRaw = ensurePlainObject(raw.user_profiles, 'profiles.user_profiles');
    const user: Record<string, Record<string, unknown>> = {};
    for (const [name, entry] of Object.entries(userRaw)) {
        if (name in builtIn) {
            throw new Error(`profiles.user_profiles.${name} conflicts with a built-in profile name.`);
        }
        user[name] = validateProfileEntry(entry, `profiles.user_profiles.${name}`);
    }
    normalized.user_profiles = user;

    const allProfileNames = new Set([...Object.keys(builtIn), ...Object.keys(user)]);
    if (!allProfileNames.has(normalized.active_profile as string)) {
        throw new Error(
            `profiles.active_profile '${normalized.active_profile}' does not match any built-in or user profile.`
        );
    }

    return normalized;
}
