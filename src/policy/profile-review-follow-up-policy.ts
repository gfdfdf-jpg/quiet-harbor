import { isPlainRecord } from '../core/records';

export type ReviewFollowUpMaterializationMode = 'per_finding' | 'grouped_by_parent';
export type ReviewFollowUpTaskProfileMode = 'one_level_lighter' | 'inherit_parent' | 'fixed_profile' | 'by_severity';

export interface ReviewFollowUpTaskProfilePolicy {
    mode: ReviewFollowUpTaskProfileMode;
    fixed_profile: string | null;
}

export interface ReviewFollowUpPolicy {
    schema_version: 1;
    materialization_mode: ReviewFollowUpMaterializationMode;
    task_profile: ReviewFollowUpTaskProfilePolicy;
}

export interface ReviewFollowUpPolicyResolution {
    policy: ReviewFollowUpPolicy;
    diagnostics: string[];
}

export type ReviewFollowUpTaskProfileAssignmentSource =
    | 'by_severity'
    | 'one_level_lighter'
    | 'inherit_parent'
    | 'fixed_profile'
    | 'safe_inherit_parent';

export interface ReviewFollowUpTaskProfileAssignment {
    parent_profile: string;
    profile: string;
    source: ReviewFollowUpTaskProfileAssignmentSource;
    configured_mode: ReviewFollowUpTaskProfileMode;
    diagnostics: string[];
}

const REVIEW_FOLLOW_UP_MATERIALIZATION_MODES = new Set<ReviewFollowUpMaterializationMode>([
    'per_finding',
    'grouped_by_parent'
]);

const REVIEW_FOLLOW_UP_TASK_PROFILE_MODES = new Set<ReviewFollowUpTaskProfileMode>([
    'by_severity',
    'one_level_lighter',
    'inherit_parent',
    'fixed_profile'
]);

const BUILT_IN_FOLLOW_UP_PROFILE_LADDER: Readonly<Record<string, string>> = Object.freeze({
    strict: 'balanced',
    balanced: 'fast',
    fast: 'fast'
});

export const DEFAULT_REVIEW_FOLLOW_UP_POLICY: Readonly<ReviewFollowUpPolicy> = Object.freeze({
    schema_version: 1,
    materialization_mode: 'per_finding',
    task_profile: Object.freeze({
        mode: 'fixed_profile',
        fixed_profile: 'balanced'
    })
});

/** A fixed profile must be named exactly when the mode is fixed_profile; anything else is malformed. */
function parseTaskProfilePolicy(input: Record<string, unknown>): ReviewFollowUpTaskProfilePolicy | null {
    const fixedProfile = input.fixed_profile === null || input.fixed_profile === undefined
        ? null
        : (typeof input.fixed_profile === 'string' ? input.fixed_profile.trim().toLowerCase() : '');
    const allowedKeys = new Set(['mode', 'fixed_profile']);
    if (typeof input.mode !== 'string'
        || !REVIEW_FOLLOW_UP_TASK_PROFILE_MODES.has(input.mode as ReviewFollowUpTaskProfileMode)
        || Object.keys(input).some((key) => !allowedKeys.has(key))
        || (input.mode === 'fixed_profile' ? !fixedProfile : fixedProfile !== null)) {
        return null;
    }
    return { mode: input.mode as ReviewFollowUpTaskProfileMode, fixed_profile: fixedProfile };
}

export function resolveReviewFollowUpPolicy(
    policyInput: unknown,
    profileName: string
): ReviewFollowUpPolicyResolution {
    const legacyDefault: ReviewFollowUpPolicy = {
        ...DEFAULT_REVIEW_FOLLOW_UP_POLICY,
        task_profile: { ...DEFAULT_REVIEW_FOLLOW_UP_POLICY.task_profile }
    };
    if (policyInput === undefined) {
        return {
            policy: legacyDefault,
            diagnostics: [
                `Profile '${profileName}' is missing review_follow_up_policy; defaulted compatibly to per_finding ` +
                'with balanced follow-up task profiles.'
            ]
        };
    }
    if (!isPlainRecord(policyInput)) {
        return {
            policy: legacyDefault,
            diagnostics: [`Profile '${profileName}' has invalid review_follow_up_policy; defaulted to per_finding.`]
        };
    }
    const allowedKeys = new Set(['schema_version', 'materialization_mode', 'task_profile']);
    const mode = policyInput.materialization_mode;
    if (
        policyInput.schema_version !== 1
        || typeof mode !== 'string'
        || !REVIEW_FOLLOW_UP_MATERIALIZATION_MODES.has(mode as ReviewFollowUpMaterializationMode)
        || Object.keys(policyInput).some((key) => !allowedKeys.has(key))
    ) {
        return {
            policy: legacyDefault,
            diagnostics: [
                `Profile '${profileName}' has malformed review_follow_up_policy; defaulted to per_finding ` +
                'with balanced follow-up task profiles.'
            ]
        };
    }
    const taskProfileInput = policyInput.task_profile;
    if (taskProfileInput === undefined) {
        return {
            policy: {
                schema_version: 1,
                materialization_mode: mode as ReviewFollowUpMaterializationMode,
                task_profile: { ...DEFAULT_REVIEW_FOLLOW_UP_POLICY.task_profile }
            },
            diagnostics: [
                `Profile '${profileName}' resolved a legacy review_follow_up_policy; ` +
                `materialization_mode=${mode}, task_profile fixed to balanced by default.`
            ]
        };
    }
    const taskProfile = isPlainRecord(taskProfileInput) ? parseTaskProfilePolicy(taskProfileInput) : null;
    if (!taskProfile) {
        const problem = isPlainRecord(taskProfileInput) ? 'malformed' : 'invalid';
        return {
            policy: {
                schema_version: 1,
                materialization_mode: mode as ReviewFollowUpMaterializationMode,
                task_profile: { mode: 'inherit_parent', fixed_profile: null }
            },
            diagnostics: [
                `Profile '${profileName}' has ${problem} review_follow_up_policy.task_profile; ` +
                'resolved fail-closed to inherit_parent.'
            ]
        };
    }
    return {
        policy: { schema_version: 1, materialization_mode: mode as ReviewFollowUpMaterializationMode, task_profile: taskProfile },
        diagnostics: [
            `Profile '${profileName}' review_follow_up_policy resolved: materialization_mode=${mode}, ` +
            `task_profile.mode=${taskProfile.mode}` +
            `${taskProfile.fixed_profile ? `, task_profile.fixed_profile=${taskProfile.fixed_profile}` : ''}.`
        ]
    };
}

export function resolveReviewFollowUpTaskProfileAssignment(
    policy: ReviewFollowUpPolicy,
    parentProfile: string,
    availableProfiles: readonly string[]
): ReviewFollowUpTaskProfileAssignment {
    const normalizedParent = parentProfile.trim().toLowerCase();
    const available = new Set(availableProfiles.map((profile) => profile.trim().toLowerCase()).filter(Boolean));
    const configuredMode = policy.task_profile.mode;
    if (configuredMode === 'by_severity') {
        // Freeze the selection rule at entry. The actual group is only known at publication.
        const ready = ['free', 'fast', 'balanced'].every(name => available.has(name));
        return {
            parent_profile: normalizedParent,
            profile: available.has('balanced') ? 'balanced' : normalizedParent,
            source: ready ? 'by_severity' : 'safe_inherit_parent',
            configured_mode: configuredMode,
            diagnostics: [ready ? 'Assign follow-ups from the complete reviewed group.'
                : 'Required built-in profiles are unavailable. Keep the fallback profile.']
        };
    }
    if (configuredMode === 'inherit_parent') {
        return {
            parent_profile: normalizedParent,
            profile: normalizedParent,
            source: 'inherit_parent',
            configured_mode: configuredMode,
            diagnostics: [`Follow-up task profile inherited parent profile '${normalizedParent}'.`]
        };
    }
    if (configuredMode === 'fixed_profile') {
        const fixedProfile = policy.task_profile.fixed_profile;
        if (fixedProfile && available.has(fixedProfile)) {
            return {
                parent_profile: normalizedParent,
                profile: fixedProfile,
                source: 'fixed_profile',
                configured_mode: configuredMode,
                diagnostics: [`Follow-up task profile fixed to '${fixedProfile}'.`]
            };
        }
        return {
            parent_profile: normalizedParent,
            profile: normalizedParent,
            source: 'safe_inherit_parent',
            configured_mode: configuredMode,
            diagnostics: [
                `Configured fixed follow-up task profile '${fixedProfile || '<missing>'}' is unavailable; ` +
                `resolved fail-closed to parent profile '${normalizedParent}'.`
            ]
        };
    }
    const lighterProfile = BUILT_IN_FOLLOW_UP_PROFILE_LADDER[normalizedParent];
    if (lighterProfile && available.has(lighterProfile)) {
        return {
            parent_profile: normalizedParent,
            profile: lighterProfile,
            source: 'one_level_lighter',
            configured_mode: configuredMode,
            diagnostics: [`Follow-up task profile lowered from '${normalizedParent}' to '${lighterProfile}'.`]
        };
    }
    return {
        parent_profile: normalizedParent,
        profile: normalizedParent,
        source: 'safe_inherit_parent',
        configured_mode: configuredMode,
        diagnostics: [
            `Profile '${normalizedParent}' has no canonical lighter built-in profile; ` +
            'follow-up task profile inherited the parent instead of guessing an order.'
        ]
    };
}
