import { buildLegacyReviewFollowUpTaskClosurePolicySnapshot } from '../core/review-follow-up-task-closure-policy';
import {
    applyProfileGuardrails,
    DEFAULT_REVIEW_FOLLOW_UP_POLICY,
    REVIEW_FINDING_POLICY_PRESETS,
    type EffectiveReviewPolicy,
    type ProfileGuardrailOptions,
    type ResolvedProfileTaskDecompositionPolicy,
    type ReviewFindingPolicy,
    type ReviewFollowUpPolicy,
    type ReviewFollowUpTaskProfileAssignment
} from './profile-resolver';
import { resolveReviewRemediationModePolicyFromSnapshot } from './review-remediation-mode-policy';
import {
    resolveReviewRemediationRerunPolicyFromSnapshot,
    type ReviewRemediationRerunPolicy
} from './review-remediation-rerun-policy';
import {
    normalizeReviewTriggerPolicyFromPaths,
    validateReviewTriggerPolicy,
    type ReviewTriggerPolicy
} from './review-trigger-policy';
import type {
    TaskProfileFindingPolicySnapshot,
    TaskProfilePolicySnapshot,
    TaskProfilePolicySnapshotSummary
} from './task-profile-policy-snapshot';
import type { ResolvedTaskProfileSelection } from './task-profile-selection';
import {
    buildTaskProfileFindingPolicySnapshot,
    isLegacyStrictReviewFindingPolicySnapshot
} from './task-profile-snapshot-finding-policy';

const LEGACY_REVIEW_FINDING_POLICY_DIAGNOSTIC =
    'Legacy task profile policy snapshot missing review_finding_policy; resolved fail-closed to strict.';

function cloneReviewFindingPolicy(policy: ReviewFindingPolicy): ReviewFindingPolicy {
    return {
        ...policy,
        findings: { ...policy.findings }
    };
}

function resolveSnapshotReviewFindingPolicy(snapshot: TaskProfilePolicySnapshot): ReviewFindingPolicy {
    if (isLegacyStrictReviewFindingPolicySnapshot(snapshot as unknown as Record<string, unknown>)) {
        return cloneReviewFindingPolicy(REVIEW_FINDING_POLICY_PRESETS.strict);
    }
    return {
        ...snapshot.review_finding_policy,
        findings: { ...snapshot.review_finding_policy.findings }
    };
}

export function resolveTaskProfileTaskDecompositionPolicy(
    snapshot: TaskProfilePolicySnapshot
): ResolvedProfileTaskDecompositionPolicy {
    if (snapshot.task_decomposition) {
        return {
            ...snapshot.task_decomposition,
            diagnostics: [...snapshot.task_decomposition.diagnostics],
            valid: true
        };
    }
    const normalizedProfile = snapshot.source.effective_profile.trim().toLowerCase();
    const enabledByDefault = normalizedProfile === 'strict' || normalizedProfile === 'balanced';
    return {
        enabled: enabledByDefault,
        configured: false,
        provenance: normalizedProfile === 'strict'
            ? 'legacy_snapshot_strict_compatibility'
            : normalizedProfile === 'balanced'
                ? 'legacy_snapshot_balanced_default'
                : 'legacy_snapshot_disabled_default',
        diagnostics: [enabledByDefault
            ? 'Legacy task profile policy snapshot is missing task_decomposition; defaulted guarded decomposition to enabled for this profile.'
            : 'Legacy task profile policy snapshot is missing task_decomposition; defaulted guarded task decomposition to disabled.'],
        valid: true
    };
}

function resolveSnapshotReviewFindingPolicyDiagnostics(snapshot: TaskProfilePolicySnapshot): string[] {
    if (isLegacyStrictReviewFindingPolicySnapshot(snapshot as unknown as Record<string, unknown>)) {
        return [LEGACY_REVIEW_FINDING_POLICY_DIAGNOSTIC];
    }
    return [...snapshot.review_finding_policy_diagnostics];
}

function resolveSnapshotReviewFollowUpPolicy(snapshot: TaskProfilePolicySnapshot): ReviewFollowUpPolicy {
    const policy = snapshot.review_follow_up_policy;
    if (!policy) {
        return {
            ...DEFAULT_REVIEW_FOLLOW_UP_POLICY,
            task_profile: { ...DEFAULT_REVIEW_FOLLOW_UP_POLICY.task_profile }
        };
    }
    return {
        ...policy,
        task_profile: policy.task_profile
            ? { ...policy.task_profile }
            : { ...DEFAULT_REVIEW_FOLLOW_UP_POLICY.task_profile }
    };
}

function resolveSnapshotReviewFollowUpPolicyDiagnostics(snapshot: TaskProfilePolicySnapshot): string[] {
    return snapshot.review_follow_up_policy_diagnostics
        ? [...snapshot.review_follow_up_policy_diagnostics]
        : ['Legacy task profile policy snapshot missing review_follow_up_policy; defaulted compatibly to per_finding.'];
}

function resolveSnapshotReviewRemediationRerunPolicy(snapshot: TaskProfilePolicySnapshot): ReviewRemediationRerunPolicy {
    return resolveReviewRemediationRerunPolicyFromSnapshot(snapshot).policy;
}

function resolveSnapshotReviewRemediationRerunPolicyDiagnostics(snapshot: TaskProfilePolicySnapshot): string[] {
    return resolveReviewRemediationRerunPolicyFromSnapshot(snapshot).diagnostics;
}

export function resolveTaskProfileReviewRemediationModePolicy(
    snapshot: TaskProfilePolicySnapshot
): ReturnType<typeof resolveReviewRemediationModePolicyFromSnapshot> {
    return resolveReviewRemediationModePolicyFromSnapshot(snapshot);
}

export function resolveSnapshotReviewFollowUpTaskProfileAssignment(
    snapshot: TaskProfilePolicySnapshot
): ReviewFollowUpTaskProfileAssignment {
    if (snapshot.review_follow_up_task_profile_assignment) {
        return {
            ...snapshot.review_follow_up_task_profile_assignment,
            diagnostics: [...snapshot.review_follow_up_task_profile_assignment.diagnostics]
        };
    }
    const parentProfile = snapshot.source.effective_profile;
    return {
        parent_profile: parentProfile,
        profile: parentProfile,
        source: 'safe_inherit_parent',
        configured_mode: 'inherit_parent',
        diagnostics: ['Legacy task profile snapshot inherited the parent profile for follow-up tasks.']
    };
}

function resolveSnapshotFindingPolicy(snapshot: TaskProfilePolicySnapshot): TaskProfileFindingPolicySnapshot {
    if (isLegacyStrictReviewFindingPolicySnapshot(snapshot as unknown as Record<string, unknown>)) {
        return buildTaskProfileFindingPolicySnapshot(REVIEW_FINDING_POLICY_PRESETS.strict);
    }
    return snapshot.finding_policy;
}

export function resolveTaskProfileReviewTriggerPolicy(
    snapshot: TaskProfilePolicySnapshot
): ReviewTriggerPolicy {
    return snapshot.review_trigger_policy
        ? validateReviewTriggerPolicy(snapshot.review_trigger_policy)
        : normalizeReviewTriggerPolicyFromPaths(snapshot.paths);
}

export function resolveTaskProfileSelectionFromSnapshot(
    snapshot: TaskProfilePolicySnapshot,
    scopeCategory: string | null = null,
    options: ProfileGuardrailOptions = {}
): ResolvedTaskProfileSelection {
    const reviewFindingPolicy = resolveSnapshotReviewFindingPolicy(snapshot);
    const guardrailDiagnostics = scopeCategory
        ? applyProfileGuardrails(
            snapshot.review_lane_selection.profile_review_policy,
            snapshot.review_lane_selection.review_capabilities,
            scopeCategory,
            snapshot.source.effective_profile,
            options
        )
        : null;
    const reviewPolicy: EffectiveReviewPolicy = { ...snapshot.review_lane_selection.effective_review_policy };
    if (guardrailDiagnostics) {
        for (const decision of guardrailDiagnostics.decisions) {
            reviewPolicy[decision.review_type] = decision.effective_value;
        }
    }

    return {
        selection: { ...snapshot.source },
        effective_policy: {
            profile_name: snapshot.source.effective_profile,
            profile_source: snapshot.source.effective_profile_source,
            depth: snapshot.depth,
            task_decomposition: resolveTaskProfileTaskDecompositionPolicy(snapshot),
            review_policy: reviewPolicy,
            review_finding_policy: reviewFindingPolicy,
            review_finding_policy_diagnostics: resolveSnapshotReviewFindingPolicyDiagnostics(snapshot),
            review_follow_up_policy: resolveSnapshotReviewFollowUpPolicy(snapshot),
            review_follow_up_policy_diagnostics: resolveSnapshotReviewFollowUpPolicyDiagnostics(snapshot),
            review_remediation_mode_policy: resolveTaskProfileReviewRemediationModePolicy(snapshot),
            token_economy: snapshot.token_economy,
            skills: snapshot.skills,
            installed_packs: snapshot.installed_packs,
            paths: snapshot.paths,
            review_trigger_policy: resolveTaskProfileReviewTriggerPolicy(snapshot),
            safety_floors_applied: guardrailDiagnostics
                ? guardrailDiagnostics.safety_floors_applied
                : snapshot.review_lane_selection.safety_floors_applied,
            scope_category: scopeCategory,
            guardrail_diagnostics: guardrailDiagnostics,
            resolution_sources: {
                profiles: snapshot.resolution_sources.profiles,
                review_capabilities: snapshot.resolution_sources.review_capabilities,
                token_economy: snapshot.resolution_sources.token_economy,
                skill_packs: snapshot.resolution_sources.skill_packs,
                paths: snapshot.resolution_sources.paths
            }
        }
    };
}

export function summarizeTaskProfilePolicySnapshot(
    snapshot: TaskProfilePolicySnapshot
): TaskProfilePolicySnapshotSummary {
    const remediationModePolicy = resolveTaskProfileReviewRemediationModePolicy(snapshot);
    return {
        schema_version: snapshot.schema_version,
        lock_timestamp_utc: snapshot.lock_timestamp_utc,
        source: snapshot.source,
        task_decomposition: resolveTaskProfileTaskDecompositionPolicy(snapshot),
        review_lane_selection: {
            effective_review_policy: snapshot.review_lane_selection.effective_review_policy,
            safety_floors_applied: snapshot.review_lane_selection.safety_floors_applied
        },
        review_execution_policy: snapshot.review_execution_policy,
        review_finding_policy: resolveSnapshotReviewFindingPolicy(snapshot),
        review_finding_policy_diagnostics: resolveSnapshotReviewFindingPolicyDiagnostics(snapshot),
        review_follow_up_policy: resolveSnapshotReviewFollowUpPolicy(snapshot),
        review_follow_up_policy_diagnostics: resolveSnapshotReviewFollowUpPolicyDiagnostics(snapshot),
        review_follow_up_task_profile_assignment: resolveSnapshotReviewFollowUpTaskProfileAssignment(snapshot),
        review_follow_up_task_closure_policy: snapshot.review_follow_up_task_closure_policy
            ? {
                ...snapshot.review_follow_up_task_closure_policy,
                diagnostics: [...snapshot.review_follow_up_task_closure_policy.diagnostics]
            }
            : buildLegacyReviewFollowUpTaskClosurePolicySnapshot(),
        review_remediation_rerun_policy: resolveSnapshotReviewRemediationRerunPolicy(snapshot),
        review_remediation_rerun_policy_diagnostics:
            resolveSnapshotReviewRemediationRerunPolicyDiagnostics(snapshot),
        review_remediation_mode_policy:
            remediationModePolicy.policy,
        review_remediation_mode_policy_diagnostics:
            remediationModePolicy.diagnostics,
        review_remediation_mode_policy_legacy_fallback: remediationModePolicy.legacy_fallback,
        finding_policy: resolveSnapshotFindingPolicy(snapshot),
        remediation_policy: snapshot.remediation_policy,
        review_trigger_policy: resolveTaskProfileReviewTriggerPolicy(snapshot),
        config_hash: snapshot.config_hash,
        snapshot_hash: snapshot.snapshot_hash
    };
}
