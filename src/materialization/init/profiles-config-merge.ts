import { isPlainObject, mergeConfig } from '../../core/config-merge';
import {
    buildDefaultReviewRemediationModePolicy,
    migrateReviewRemediationModePolicyLaneDefaults
} from '../../policy/review-remediation-mode-policy';

export function mergeProfilesConfigWithTemplate(
    templateConfig: Record<string, unknown>,
    existingConfig: Record<string, unknown> | null,
    options: { allowedReviewTypeIds?: readonly string[] } = {}
): Record<string, unknown> {
    const merged = mergeConfig(templateConfig, existingConfig);
    // A project may already own the name. Never replace its policy with a lighter built-in.
    if (isPlainObject(merged.built_in_profiles) && isPlainObject(existingConfig?.user_profiles)
        && Object.keys(existingConfig.user_profiles).some(name => name.toLowerCase() === 'free')) {
        delete merged.built_in_profiles.free;
    }
    for (const groupName of ['built_in_profiles', 'user_profiles']) {
        const existingGroupName = existingConfig && Object.keys(existingConfig)
            .find((candidate) => candidate.toLowerCase() === groupName);
        const existingGroupValue = existingGroupName
            ? existingConfig?.[existingGroupName]
            : undefined;
        const existingGroup = isPlainObject(existingGroupValue)
            ? existingGroupValue as Record<string, unknown>
            : {};
        const mergedGroup = isPlainObject(merged[groupName])
            ? merged[groupName] as Record<string, unknown>
            : {};
        const existingNamesByLowercase = new Map<string, string>();
        for (const candidate of Object.keys(existingGroup)) {
            const normalizedName = candidate.toLowerCase();
            if (!existingNamesByLowercase.has(normalizedName)) {
                existingNamesByLowercase.set(normalizedName, candidate);
            }
        }
        for (const [mergedName, mergedProfileValue] of Object.entries(mergedGroup)) {
            if (!isPlainObject(mergedProfileValue)) {
                continue;
            }
            const mergedProfile = mergedProfileValue as Record<string, unknown>;
            const existingName = existingNamesByLowercase.get(mergedName.toLowerCase());
            const existingProfile = existingName ? existingGroup[existingName] : undefined;
            if (existingConfig && groupName === 'built_in_profiles' && ['balanced', 'fast', 'free'].includes(mergedName)
                && isPlainObject(mergedProfile.review_follow_up_policy)
                && (!isPlainObject(existingProfile) || !isPlainObject(existingProfile.review_follow_up_policy)
                    || !existingProfile.review_follow_up_policy.task_profile)) {
                mergedProfile.review_follow_up_policy.task_profile = { mode: 'fixed_profile', fixed_profile: 'balanced' };
            }
            if (isPlainObject(existingProfile) && Object.hasOwn(existingProfile, 'review_remediation_mode_policy')) {
                mergedProfile.review_remediation_mode_policy = migrateReviewRemediationModePolicyLaneDefaults(
                    existingProfile.review_remediation_mode_policy, options
                );
            } else if (groupName === 'built_in_profiles') {
                const templatePolicy = mergedProfile.review_remediation_mode_policy;
                if (isPlainObject(templatePolicy) && templatePolicy.schema_version === 2) {
                    const catalogDefault = buildDefaultReviewRemediationModePolicy(options);
                    const configuredEligible = Array.isArray(templatePolicy.delta_eligible_review_types)
                        ? templatePolicy.delta_eligible_review_types
                        : [];
                    mergedProfile.review_remediation_mode_policy = {
                        ...templatePolicy,
                        delta_eligible_review_types: [...new Set([
                            ...configuredEligible,
                            ...catalogDefault.delta_eligible_review_types
                        ])].sort()
                    };
                }
            } else if (isPlainObject(existingProfile)) {
                delete mergedProfile.review_remediation_mode_policy;
            }
        }
    }
    return merged;
}
