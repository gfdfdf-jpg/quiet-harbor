import { isPlainRecord } from '../core/records';
import type { ReviewCapabilitiesConfigMap } from '../core/review-capabilities';
import { readReviewCatalogConfigFile } from '../core/review-catalog';
import type { ReviewDependencyGraphDeclaration } from '../core/review-dependency-graph';
import {
    loadPathsConfig,
    loadProfilesData,
    loadReviewCapabilities,
    loadSkillPacksConfig,
    loadTokenEconomyConfig,
    resolveConfigPaths
} from './profile-config-files';
import {
    resolveProfileReviewCatalogPolicy,
    type ResolvedProfileReviewCatalogPolicy
} from './profile-review-catalog-policy';
import { resolveReviewFindingPolicy, type ReviewFindingPolicy } from './profile-review-finding-policy';
import { resolveReviewFollowUpPolicy, type ReviewFollowUpPolicy } from './profile-review-follow-up-policy';
import {
    applyProfileGuardrails,
    isCodeChangingScope,
    mergeReviewPolicy,
    type ProfileGuardrailResult
} from './profile-review-guardrails';
import {
    loadReviewTriggerPolicy,
    type ReviewTriggerPolicy
} from './review-trigger-policy';
import {
    resolveReviewRemediationModePolicyFromProfile,
    type ReviewRemediationModePolicy,
    type ReviewRemediationModePolicyResolution
} from './review-remediation-mode-policy';

export {
    loadPathsConfig,
    loadProfilesData,
    loadReviewCapabilities,
    loadSkillPacksConfig,
    loadTokenEconomyConfig,
    resolveConfigPaths
} from './profile-config-files';
export {
    analyzeProfileReviewCatalogPolicy,
    resolveProfileReviewCatalogPolicy
} from './profile-review-catalog-policy';
export type {
    ProfileReviewCatalogLane,
    ProfileReviewCatalogPolicyAnalysis,
    ProfileReviewCatalogState,
    ResolvedProfileReviewCatalogPolicy
} from './profile-review-catalog-policy';
export {
    isCriticalReviewFindingDispositionAction,
    isReviewFindingDispositionAction,
    isReviewFindingPolicyId,
    resolveReviewFindingPolicy,
    REVIEW_FINDING_POLICY_PRESETS,
    type CriticalReviewFindingDispositionAction,
    type ReviewFindingDispositionAction,
    type ReviewFindingPolicy,
    type ReviewFindingPolicyId,
    type ReviewFindingPolicyResolution
} from './profile-review-finding-policy';
export {
    DEFAULT_REVIEW_FOLLOW_UP_POLICY,
    resolveReviewFollowUpPolicy,
    resolveReviewFollowUpTaskProfileAssignment,
    type ReviewFollowUpMaterializationMode,
    type ReviewFollowUpPolicy,
    type ReviewFollowUpPolicyResolution,
    type ReviewFollowUpTaskProfileAssignment,
    type ReviewFollowUpTaskProfileAssignmentSource,
    type ReviewFollowUpTaskProfileMode,
    type ReviewFollowUpTaskProfilePolicy
} from './profile-review-follow-up-policy';
export {
    applyProfileGuardrails,
    mergeReviewPolicy,
    type ProfileGuardrailOptions,
    type ProfileGuardrailResult,
    type ProfileReviewDecision
} from './profile-review-guardrails';

export interface ProfileReviewPolicy {
    code: boolean | 'auto';
    db: boolean | 'auto';
    security: boolean | 'auto';
    refactor: boolean | 'auto';
    [key: string]: boolean | 'auto';
}

export interface ProfileTokenEconomy {
    enabled: boolean;
    strip_examples: boolean;
    strip_code_blocks: boolean;
    scoped_diffs: boolean;
    compact_reviewer_output: boolean;
}

export interface ProfileSkills {
    auto_suggest: boolean;
    [key: string]: boolean;
}

export interface ProfileTaskDecompositionConfig {
    enabled: boolean;
}

export type ProfileTaskDecompositionProvenance =
    | 'explicit_profile_config'
    | 'legacy_strict_compatibility'
    | 'legacy_balanced_default'
    | 'legacy_disabled_default'
    | 'legacy_snapshot_strict_compatibility'
    | 'legacy_snapshot_balanced_default'
    | 'legacy_snapshot_disabled_default';

export interface ResolvedProfileTaskDecompositionPolicy {
    enabled: boolean;
    configured: boolean;
    provenance: ProfileTaskDecompositionProvenance;
    diagnostics: string[];
    valid: boolean;
}

export interface ProfileEntry {
    description: string;
    depth: number;
    task_decomposition?: ProfileTaskDecompositionConfig;
    review_policy: ProfileReviewPolicy;
    review_finding_policy?: ReviewFindingPolicy;
    review_follow_up_policy?: ReviewFollowUpPolicy;
    review_remediation_mode_policy?: ReviewRemediationModePolicy;
    review_dependency_graph?: ReviewDependencyGraphDeclaration;
    token_economy: ProfileTokenEconomy;
    skills: ProfileSkills;
}

export interface ProfilesData {
    version: number;
    active_profile: string;
    built_in_profiles: Record<string, ProfileEntry>;
    user_profiles: Record<string, ProfileEntry>;
}

export interface TokenEconomyConfig {
    enabled: boolean;
    enabled_depths: number[];
    strip_examples: boolean;
    strip_code_blocks: boolean;
    scoped_diffs: boolean;
    compact_reviewer_output: boolean;
    fail_tail_lines: number;
}

export interface SkillPacksConfig {
    version: number;
    installed_packs: string[];
}

export interface EffectiveReviewPolicy {
    code: boolean;
    db: boolean | 'auto';
    security: boolean | 'auto';
    refactor: boolean | 'auto';
    api: boolean | 'auto';
    test: boolean | 'auto';
    performance: boolean | 'auto';
    infra: boolean | 'auto';
    dependency: boolean | 'auto';
    [key: string]: boolean | 'auto';
}

export interface PathsConfig {
    untracked_build_output_regexes?: string[];
    metrics_path: string;
    runtime_roots: string[];
    fast_path_roots: string[];
    fast_path_allowed_regexes: string[];
    fast_path_sensitive_regexes: string[];
    sql_or_migration_regexes: string[];
    triggers: Record<string, string[]>;
    code_like_regexes: string[];
}

export interface EffectivePolicy {
    profile_name: string;
    profile_source: 'built_in' | 'user';
    depth: number;
    task_decomposition: ResolvedProfileTaskDecompositionPolicy;
    review_policy: EffectiveReviewPolicy;
    review_catalog_policy?: ResolvedProfileReviewCatalogPolicy;
    review_finding_policy: ReviewFindingPolicy;
    review_finding_policy_diagnostics: string[];
    review_follow_up_policy: ReviewFollowUpPolicy;
    review_follow_up_policy_diagnostics: string[];
    review_remediation_mode_policy: ReviewRemediationModePolicyResolution;
    token_economy: TokenEconomyConfig;
    skills: ProfileSkills;
    installed_packs: string[];
    paths: PathsConfig;
    review_trigger_policy: ReviewTriggerPolicy;
    safety_floors_applied: string[];
    scope_category: string | null;
    guardrail_diagnostics: ProfileGuardrailResult | null;
    resolution_sources: {
        profiles: string;
        review_catalog?: string;
        review_capabilities: string;
        token_economy: string;
        skill_packs: string;
        paths: string;
    };
}

export function resolveProfileTaskDecompositionPolicy(
    configInput: unknown,
    profileName: string
): ResolvedProfileTaskDecompositionPolicy {
    if (configInput === undefined) {
        const normalizedProfile = profileName.trim().toLowerCase();
        const enabledByDefault = normalizedProfile === 'strict' || normalizedProfile === 'balanced';
        return {
            enabled: enabledByDefault,
            configured: false,
            provenance: normalizedProfile === 'strict'
                ? 'legacy_strict_compatibility'
                : normalizedProfile === 'balanced'
                    ? 'legacy_balanced_default'
                    : 'legacy_disabled_default',
            diagnostics: [enabledByDefault
                ? `Profile '${profileName}' is missing task_decomposition; defaulted guarded task decomposition to enabled.`
                : `Profile '${profileName}' is missing task_decomposition; defaulted guarded task decomposition to disabled.`],
            valid: true
        };
    }
    if (
        !isPlainRecord(configInput)
        || Object.keys(configInput).length !== 1
        || !Object.hasOwn(configInput, 'enabled')
        || typeof configInput.enabled !== 'boolean'
    ) {
        return {
            enabled: false,
            configured: true,
            provenance: 'explicit_profile_config',
            diagnostics: [
                `Profile '${profileName}' has invalid task_decomposition; expected exactly { "enabled": boolean }. Resolved fail-closed to disabled.`
            ],
            valid: false
        };
    }
    return {
        enabled: configInput.enabled,
        configured: true,
        provenance: 'explicit_profile_config',
        diagnostics: [],
        valid: true
    };
}

export interface ResolveOptions {
    /** Override the profile name instead of using active_profile. */
    profileOverride?: string;
    /** Whether the task scope involves code changes (triggers safety floors). */
    isCodeChangingTask?: boolean;
    /** Scope category from preflight classification. */
    scopeCategory?: string;
    /** Domain-surface evidence from the current preflight trigger set. */
    domainSurface?: Record<string, boolean>;
    /** Explicit escape hatch for operators that intentionally want every domain review. */
    forceAllDomainReviews?: boolean;
    /** Explicit task/preflight request to keep code review enabled. */
    forceCodeReview?: boolean;
    /** Current preflight proved that only localization files remain after review-trigger filtering. */
    localizationOnlyScope?: boolean;
    /** Whether current scope touches protected orchestrator control-plane files. */
    protectedControlPlaneChanged?: boolean;
    /** Whether every protected control-plane change is documentation-only surface. */
    protectedControlPlaneDocsOnly?: boolean;
    /** Current preflight proved a clean BASELINE_ONLY scope with no reviewable diff. */
    zeroDiffBaselineOnly?: boolean;
}

export type ReviewCapabilities = ReviewCapabilitiesConfigMap;

export function getProfileEntry(data: ProfilesData, name: string): ProfileEntry | null {
    if (Object.hasOwn(data.built_in_profiles, name)) return data.built_in_profiles[name];
    if (Object.hasOwn(data.user_profiles, name)) return data.user_profiles[name];
    return null;
}

export function getProfileSource(data: ProfilesData, name: string): 'built_in' | 'user' | null {
    if (Object.hasOwn(data.built_in_profiles, name)) return 'built_in';
    if (Object.hasOwn(data.user_profiles, name)) return 'user';
    return null;
}

/**
 * Merge profile token_economy overlay onto token-economy.json config.
 *
 * Profile can override boolean flags. Numeric settings (enabled_depths, fail_tail_lines)
 * always come from the config file; profiles do not control them.
 */
export function mergeTokenEconomy(
    profileTokenEconomy: ProfileTokenEconomy,
    configTokenEconomy: TokenEconomyConfig
): TokenEconomyConfig {
    return {
        enabled: profileTokenEconomy.enabled,
        enabled_depths: configTokenEconomy.enabled_depths,
        strip_examples: profileTokenEconomy.strip_examples,
        strip_code_blocks: profileTokenEconomy.strip_code_blocks,
        scoped_diffs: profileTokenEconomy.scoped_diffs,
        compact_reviewer_output: profileTokenEconomy.compact_reviewer_output,
        fail_tail_lines: configTokenEconomy.fail_tail_lines
    };
}

/**
 * Merge profile skills overlay onto installed skill packs.
 * The installed_packs list is always authoritative from skill-packs.json;
 * profiles only control behavioral flags like auto_suggest.
 */
export function mergeSkills(
    profileSkills: ProfileSkills,
    _skillPacks: SkillPacksConfig
): { skills: ProfileSkills; installed_packs: string[] } {
    return {
        skills: { ...profileSkills },
        installed_packs: [..._skillPacks.installed_packs]
    };
}

/**
 * Resolve the effective task policy by merging the active profile overlays
 * with the existing config files. Config files are never modified.
 *
 * Safety floors:
 * - For code-changing tasks, `code`, `security`, and `refactor`
 *   reviews are always `true` regardless of profile.
 * - `db` remains a legacy safety floor when no domain-surface input is
 *   supplied; domain-aware callers may filter it to false when no DB surface
 *   evidence exists, unless the explicit all-domain override is set.
 * - For non-code scopes (docs-only, config-only, audit-only), profiles
 *   may relax reviews.
 */
export function resolveEffectivePolicy(
    bundleRoot: string,
    options: ResolveOptions = {}
): EffectivePolicy {
    const configPaths = resolveConfigPaths(bundleRoot);

    const profilesData = loadProfilesData(configPaths.profiles);
    const profileName = options.profileOverride || profilesData.active_profile;

    const entry = getProfileEntry(profilesData, profileName);
    const profileSource = getProfileSource(profilesData, profileName);
    if (!entry || !profileSource) {
        const allNames = [
            ...Object.keys(profilesData.built_in_profiles),
            ...Object.keys(profilesData.user_profiles)
        ];
        throw new Error(
            `Profile '${profileName}' not found. Available: ${allNames.join(', ')}`
        );
    }

    // Determine code-changing status from scope category or explicit flag
    const scopeCategory = options.scopeCategory || null;
    const isCodeChangingTask = scopeCategory
        ? isCodeChangingScope(scopeCategory, options)
        : options.isCodeChangingTask !== false;

    const capabilities = loadReviewCapabilities(configPaths.reviewCapabilities);
    const reviewCatalog = readReviewCatalogConfigFile(configPaths.reviewCatalog);
    const reviewCatalogPolicy = resolveProfileReviewCatalogPolicy(
        profileName,
        entry.review_policy,
        capabilities,
        reviewCatalog
    );
    const tokenEconomyConfig = loadTokenEconomyConfig(configPaths.tokenEconomy);
    const skillPacksConfig = loadSkillPacksConfig(configPaths.skillPacks);

    const { merged: reviewPolicy, floorsApplied } = mergeReviewPolicy(
        entry.review_policy,
        capabilities,
        isCodeChangingTask
    );
    for (const lane of reviewCatalogPolicy.lanes) {
        if (lane.built_in) {
            continue;
        }
        // review_catalog_policy records the profile's intent for a custom lane. Preflight selects it
        // for the task scope, so this compatibility policy never reports it as selected.
        reviewPolicy[lane.id] = false;
    }
    const reviewFindingPolicyResolution = resolveReviewFindingPolicy(
        entry.review_finding_policy,
        profileName
    );
    const reviewFollowUpPolicyResolution = resolveReviewFollowUpPolicy(
        entry.review_follow_up_policy,
        profileName
    );
    const reviewRemediationModePolicy = resolveReviewRemediationModePolicyFromProfile(
        entry.review_remediation_mode_policy,
        profileName,
        { allowedReviewTypeIds: reviewCatalog.review_types.map(({ id }) => id) }
    );
    const taskDecompositionPolicy = resolveProfileTaskDecompositionPolicy(
        entry.task_decomposition,
        profileName
    );
    if (!taskDecompositionPolicy.valid) {
        throw new Error(taskDecompositionPolicy.diagnostics.join(' '));
    }

    const tokenEconomy = mergeTokenEconomy(entry.token_economy, tokenEconomyConfig);

    const { skills, installed_packs } = mergeSkills(entry.skills, skillPacksConfig);

    const pathsConfig = loadPathsConfig(configPaths.paths);
    const reviewTriggerPolicy = loadReviewTriggerPolicy(configPaths.paths);

    // Build guardrail diagnostics when scope category is available
    let guardrailDiagnostics: ProfileGuardrailResult | null = null;
    if (scopeCategory) {
        guardrailDiagnostics = applyProfileGuardrails(
            entry.review_policy,
            capabilities,
            scopeCategory,
            profileName,
            options
        );
        for (const decision of guardrailDiagnostics.decisions) {
            if (Object.hasOwn(reviewPolicy, decision.review_type)) {
                reviewPolicy[decision.review_type] = decision.effective_value;
            }
        }
    }

    return {
        profile_name: profileName,
        profile_source: profileSource,
        depth: entry.depth,
        task_decomposition: taskDecompositionPolicy,
        review_policy: reviewPolicy,
        review_catalog_policy: reviewCatalogPolicy,
        review_finding_policy: reviewFindingPolicyResolution.policy,
        review_finding_policy_diagnostics: reviewFindingPolicyResolution.diagnostics,
        review_follow_up_policy: reviewFollowUpPolicyResolution.policy,
        review_follow_up_policy_diagnostics: reviewFollowUpPolicyResolution.diagnostics,
        review_remediation_mode_policy: reviewRemediationModePolicy,
        token_economy: tokenEconomy,
        skills,
        installed_packs,
        paths: pathsConfig,
        review_trigger_policy: reviewTriggerPolicy,
        safety_floors_applied: floorsApplied,
        scope_category: scopeCategory,
        guardrail_diagnostics: guardrailDiagnostics,
        resolution_sources: {
            profiles: configPaths.profiles,
            review_catalog: configPaths.reviewCatalog,
            review_capabilities: configPaths.reviewCapabilities,
            token_economy: configPaths.tokenEconomy,
            skill_packs: configPaths.skillPacks,
            paths: configPaths.paths
        }
    };
}
