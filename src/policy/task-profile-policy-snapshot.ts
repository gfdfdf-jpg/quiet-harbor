import { invocationFileExists, readInvocationFileBytes, readInvocationFileContent } from '../core/invocation-file-observation';
import { createHash } from 'node:crypto';
import * as path from 'node:path';

import {
    buildReviewExecutionPolicySummaryLine,
    type EffectiveReviewExecutionPolicyMode
} from '../core/review-execution-policy';
import { isPlainRecord } from '../core/records';
import {
    normalizeReviewDependencyGraphDeclaration,
    type ReviewDependencyGraphDeclaration
} from '../core/review-dependency-graph';
import type { FullSuiteValidationPlacement } from '../core/workflow-config';
import {
    getProfileEntry,
    loadProfilesData,
    loadReviewCapabilities,
    resolveReviewFollowUpTaskProfileAssignment,
    resolveConfigPaths,
    type EffectivePolicy,
    type EffectiveReviewPolicy,
    type PathsConfig,
    type ProfileReviewPolicy,
    type ProfileSkills,
    type ProfileTaskDecompositionProvenance,
    type ReviewFindingPolicy,
    type ReviewFollowUpPolicy,
    type ReviewFollowUpTaskProfileAssignment,
    type ReviewCapabilities,
    type TokenEconomyConfig
} from './profile-resolver';
import {
    resolveTaskProfileSelection,
    type TaskProfileSelectionSummary
} from './task-profile-selection';
import {
    validateReviewTriggerPolicy,
    type ReviewTriggerPolicy
} from './review-trigger-policy';
import type { ReviewFollowUpTaskClosurePolicySnapshot } from '../core/review-follow-up-task-closure-policy';
import {
    buildDefaultReviewRemediationRerunPolicy,
    type ReviewRemediationRerunPolicy
} from './review-remediation-rerun-policy';
import type { ReviewRemediationModePolicy } from './review-remediation-mode-policy';
import {
    buildTaskProfileFindingPolicySnapshot,
    DEFAULT_REMEDIATION_POLICY,
    validateFindingPolicySnapshots,
    validateRemediationPolicySnapshot
} from './task-profile-snapshot-finding-policy';
import {
    normalizeEffectiveReviewPolicyForSnapshot,
    validateReviewExecutionPolicySnapshot,
    validateReviewLaneSelectionSnapshot
} from './task-profile-snapshot-lane-validation';
import { validateReworkPolicySnapshots } from './task-profile-snapshot-rework-validation';
import { validateExactKeys, validateStringArray } from './task-profile-snapshot-validators';

export { buildTaskProfileFindingPolicySnapshot } from './task-profile-snapshot-finding-policy';
export {
    resolveSnapshotReviewFollowUpTaskProfileAssignment,
    resolveTaskProfileReviewRemediationModePolicy,
    resolveTaskProfileReviewTriggerPolicy,
    resolveTaskProfileSelectionFromSnapshot,
    resolveTaskProfileTaskDecompositionPolicy,
    summarizeTaskProfilePolicySnapshot
} from './task-profile-snapshot-resolution';

export const TASK_PROFILE_POLICY_SNAPSHOT_SCHEMA_VERSION = 1 as const;

export type TaskProfileActiveFindingDisposition = 'block_until_resolved' | 'create_follow_up' | 'ignore';
export type TaskProfileResidualRiskDisposition = 'block_unless_deferred_with_justification' | 'create_follow_up' | 'ignore';

export interface TaskProfileFindingPolicySnapshot {
    schema_version: 1;
    policy_id: 'profile_review_finding_dispositions_v1';
    active_findings: {
        critical: 'block_until_resolved';
        high: TaskProfileActiveFindingDisposition;
        medium: TaskProfileActiveFindingDisposition;
        low: TaskProfileActiveFindingDisposition;
    };
    residual_risks: TaskProfileResidualRiskDisposition;
    deferred_findings: 'allowed_only_with_justification';
}

export interface TaskProfileRemediationPolicySnapshot {
    schema_version: 1;
    policy_id: 'current_cycle_review_remediation_v1';
    failed_review_requires_rework: true;
    active_findings_require_fix_before_pass: true;
    review_restarts_retain_profile_snapshot: true;
    remediation_restarts_retain_profile_snapshot: true;
}

export interface TaskProfilePolicySnapshotReviewLaneSelection {
    profile_review_policy: ProfileReviewPolicy;
    review_capabilities: ReviewCapabilities;
    effective_review_policy: EffectiveReviewPolicy;
    safety_floors_applied: string[];
}

export interface TaskProfilePolicySnapshotReviewExecutionPolicy {
    mode: EffectiveReviewExecutionPolicyMode;
    configured: boolean;
    visible_summary_line: string;
    review_dependency_graph?: ReviewDependencyGraphDeclaration | null;
    full_suite_validation?: {
        enabled: boolean;
        placement: FullSuiteValidationPlacement;
    };
}

export interface TaskProfileTaskDecompositionSnapshot {
    enabled: boolean;
    configured: boolean;
    provenance: ProfileTaskDecompositionProvenance;
    diagnostics: string[];
}

export interface TaskProfilePolicySnapshot {
    schema_version: typeof TASK_PROFILE_POLICY_SNAPSHOT_SCHEMA_VERSION;
    lock_timestamp_utc: string;
    source: TaskProfileSelectionSummary;
    depth: number;
    task_decomposition?: TaskProfileTaskDecompositionSnapshot;
    review_lane_selection: TaskProfilePolicySnapshotReviewLaneSelection;
    review_execution_policy: TaskProfilePolicySnapshotReviewExecutionPolicy;
    review_finding_policy: ReviewFindingPolicy;
    review_finding_policy_diagnostics: string[];
    review_follow_up_policy?: ReviewFollowUpPolicy;
    review_follow_up_policy_diagnostics?: string[];
    review_follow_up_task_profile_assignment?: ReviewFollowUpTaskProfileAssignment;
    review_follow_up_task_closure_policy?: ReviewFollowUpTaskClosurePolicySnapshot;
    review_remediation_rerun_policy?: ReviewRemediationRerunPolicy;
    review_remediation_rerun_policy_diagnostics?: string[];
    review_remediation_mode_policy?: ReviewRemediationModePolicy;
    review_remediation_mode_policy_diagnostics?: string[];
    finding_policy: TaskProfileFindingPolicySnapshot;
    remediation_policy: TaskProfileRemediationPolicySnapshot;
    token_economy: TokenEconomyConfig;
    skills: ProfileSkills;
    installed_packs: string[];
    paths: PathsConfig;
    review_trigger_policy?: ReviewTriggerPolicy;
    resolution_sources: EffectivePolicy['resolution_sources'] & {
        workflow_config: string;
    };
    config_hashes: Record<string, string | null>;
    config_hash: string;
    snapshot_hash: string;
}

export interface BuildTaskProfilePolicySnapshotOptions {
    reviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode;
    reviewExecutionPolicyConfigured: boolean;
    fullSuiteValidationEnabled?: boolean;
    fullSuiteValidationPlacement?: FullSuiteValidationPlacement;
    lockTimestampUtc?: string;
    reviewFollowUpTaskClosurePolicy?: ReviewFollowUpTaskClosurePolicySnapshot;
}

export interface TaskProfilePolicySnapshotValidationResult {
    status: 'PASS' | 'MISSING' | 'INVALID' | 'HASH_MISMATCH';
    snapshot: TaskProfilePolicySnapshot | null;
    violations: string[];
}

export interface TaskProfilePolicySnapshotSummary {
    schema_version: typeof TASK_PROFILE_POLICY_SNAPSHOT_SCHEMA_VERSION;
    lock_timestamp_utc: string;
    source: TaskProfileSelectionSummary;
    task_decomposition: TaskProfileTaskDecompositionSnapshot;
    review_lane_selection: {
        effective_review_policy: EffectiveReviewPolicy;
        safety_floors_applied: string[];
    };
    review_execution_policy: TaskProfilePolicySnapshotReviewExecutionPolicy;
    review_finding_policy: ReviewFindingPolicy;
    review_finding_policy_diagnostics: string[];
    review_follow_up_policy: ReviewFollowUpPolicy;
    review_follow_up_policy_diagnostics: string[];
    review_follow_up_task_profile_assignment: ReviewFollowUpTaskProfileAssignment;
    review_follow_up_task_closure_policy: ReviewFollowUpTaskClosurePolicySnapshot;
    review_remediation_rerun_policy: ReviewRemediationRerunPolicy;
    review_remediation_rerun_policy_diagnostics: string[];
    review_remediation_mode_policy: ReviewRemediationModePolicy;
    review_remediation_mode_policy_diagnostics: string[];
    review_remediation_mode_policy_legacy_fallback: boolean;
    finding_policy: TaskProfileFindingPolicySnapshot;
    remediation_policy: TaskProfileRemediationPolicySnapshot;
    review_trigger_policy: ReviewTriggerPolicy;
    config_hash: string;
    snapshot_hash: string;
}

const REVIEW_REMEDIATION_RERUN_POLICY_DIAGNOSTIC =
    'Snapshotted baseline-bound remediation rerun policy with deterministic affected-review lane selection.';

const TASK_DECOMPOSITION_PROVENANCE_VALUES = [
    'explicit_profile_config',
    'legacy_strict_compatibility',
    'legacy_balanced_default',
    'legacy_disabled_default',
    'legacy_snapshot_strict_compatibility',
    'legacy_snapshot_balanced_default',
    'legacy_snapshot_disabled_default'
] as const satisfies readonly ProfileTaskDecompositionProvenance[];
const TASK_DECOMPOSITION_KEYS = ['enabled', 'configured', 'provenance', 'diagnostics'] as const;

function isSha256(value: unknown): value is string {
    return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function sha256Text(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex').toLowerCase();
}

function fileSha256OrNull(filePath: string): string | null {
    try {
        if (!invocationFileExists(filePath)) {
            return null;
        }
        return readInvocationFileContent(filePath)?.sha256
            ?? createHash('sha256').update(readInvocationFileBytes(filePath)).digest('hex').toLowerCase();
    } catch {
        return null;
    }
}

function canonicalJsonValue(value: unknown): unknown {
    if (value == null) {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(canonicalJsonValue);
    }
    if (typeof value === 'object') {
        const result: Record<string, unknown> = {};
        for (const key of Object.keys(value as Record<string, unknown>).sort()) {
            result[key] = canonicalJsonValue((value as Record<string, unknown>)[key]);
        }
        return result;
    }
    if (typeof value === 'string' && value.includes('\\')) {
        return value.replace(/\\/g, '/');
    }
    return value;
}

function canonicalJsonSha256(value: unknown): string {
    return sha256Text(JSON.stringify(canonicalJsonValue(value)));
}

function validateTaskDecompositionSnapshot(value: unknown, violations: string[]): void {
    if (!isPlainRecord(value)) {
        violations.push('Task profile policy snapshot task_decomposition must be a JSON object.');
        return;
    }
    validateExactKeys(value, TASK_DECOMPOSITION_KEYS, 'task_decomposition', violations);
    if (typeof value.enabled !== 'boolean') {
        violations.push('Task profile policy snapshot task_decomposition.enabled must be boolean.');
    }
    if (typeof value.configured !== 'boolean') {
        violations.push('Task profile policy snapshot task_decomposition.configured must be boolean.');
    }
    if (
        typeof value.provenance !== 'string'
        || !(TASK_DECOMPOSITION_PROVENANCE_VALUES as readonly string[]).includes(value.provenance)
    ) {
        violations.push(
            `Task profile policy snapshot task_decomposition.provenance must be one of ${TASK_DECOMPOSITION_PROVENANCE_VALUES.join(', ')}.`
        );
    }
    validateStringArray(value.diagnostics, 'task_decomposition.diagnostics', violations);
}

function normalizeProfileReviewPolicyForSnapshot(
    profilePolicy: ProfileReviewPolicy,
    capabilities: ReviewCapabilities
): ProfileReviewPolicy {
    const normalized: ProfileReviewPolicy = { ...profilePolicy };
    for (const key of Object.keys(capabilities)) {
        if (!Object.prototype.hasOwnProperty.call(normalized, key)) {
            normalized[key] = 'auto';
        }
    }
    return normalized;
}

function computeConfigHashes(bundleRoot: string, resolutionSources: EffectivePolicy['resolution_sources']): Record<string, string | null> {
    const workflowConfig = path.join(bundleRoot, 'live', 'config', 'workflow-config.json');
    return {
        profiles: fileSha256OrNull(resolutionSources.profiles),
        review_capabilities: fileSha256OrNull(resolutionSources.review_capabilities),
        token_economy: fileSha256OrNull(resolutionSources.token_economy),
        skill_packs: fileSha256OrNull(resolutionSources.skill_packs),
        paths: fileSha256OrNull(resolutionSources.paths),
        workflow_config: fileSha256OrNull(workflowConfig)
    };
}

export function computeTaskProfilePolicySnapshotHash(snapshot: TaskProfilePolicySnapshot): string {
    const { snapshot_hash: _snapshotHash, ...snapshotBody } = snapshot;
    return canonicalJsonSha256(snapshotBody);
}

function buildReviewExecutionPolicySnapshot(
    reviewDependencyGraph: ReviewDependencyGraphDeclaration | undefined,
    profileName: string,
    options: BuildTaskProfilePolicySnapshotOptions
): TaskProfilePolicySnapshotReviewExecutionPolicy {
    return {
        mode: options.reviewExecutionPolicyMode,
        configured: options.reviewExecutionPolicyConfigured,
        visible_summary_line: buildReviewExecutionPolicySummaryLine(options.reviewExecutionPolicyMode),
        review_dependency_graph: reviewDependencyGraph === undefined
            ? null
            : normalizeReviewDependencyGraphDeclaration(
                reviewDependencyGraph,
                `profiles.${profileName}.review_dependency_graph`
            ),
        full_suite_validation: {
            enabled: options.fullSuiteValidationEnabled === true,
            placement: options.fullSuiteValidationPlacement || 'after_compile_before_reviews'
        }
    };
}

export function buildTaskProfilePolicySnapshot(
    bundleRoot: string,
    taskProfile: unknown,
    options: BuildTaskProfilePolicySnapshotOptions
): TaskProfilePolicySnapshot {
    const { selection, effective_policy: policy } = resolveTaskProfileSelection(bundleRoot, taskProfile);
    const profileConfigPaths = resolveConfigPaths(bundleRoot);
    const profilesData = loadProfilesData(profileConfigPaths.profiles);
    const profileEntry = getProfileEntry(profilesData, selection.effective_profile);
    if (!profileEntry) {
        throw new Error(`Profile '${selection.effective_profile}' not found while building task profile policy snapshot.`);
    }

    const reviewCapabilities = loadReviewCapabilities(profileConfigPaths.reviewCapabilities);
    const normalizedProfileReviewPolicy = normalizeProfileReviewPolicyForSnapshot(
        profileEntry.review_policy,
        reviewCapabilities
    );
    const snapshotEffectiveReviewPolicy = normalizeEffectiveReviewPolicyForSnapshot(
        policy.review_policy
    );
    const configHashes = computeConfigHashes(bundleRoot, policy.resolution_sources);
    const configHash = canonicalJsonSha256(configHashes);
    const followUpTaskProfileAssignment = resolveReviewFollowUpTaskProfileAssignment(
        policy.review_follow_up_policy,
        selection.effective_profile,
        [
            ...Object.keys(profilesData.built_in_profiles),
            ...(policy.review_follow_up_policy.task_profile.mode === 'by_severity'
                ? [] : Object.keys(profilesData.user_profiles))
        ]
    );
    const remediationModePolicy = policy.review_remediation_mode_policy;
    const body: Omit<TaskProfilePolicySnapshot, 'snapshot_hash'> = {
        schema_version: TASK_PROFILE_POLICY_SNAPSHOT_SCHEMA_VERSION,
        lock_timestamp_utc: options.lockTimestampUtc || new Date().toISOString(),
        source: selection,
        depth: policy.depth,
        task_decomposition: {
            enabled: policy.task_decomposition.enabled,
            configured: policy.task_decomposition.configured,
            provenance: policy.task_decomposition.provenance,
            diagnostics: [...policy.task_decomposition.diagnostics]
        },
        review_lane_selection: {
            profile_review_policy: normalizedProfileReviewPolicy,
            review_capabilities: reviewCapabilities,
            effective_review_policy: snapshotEffectiveReviewPolicy,
            safety_floors_applied: policy.safety_floors_applied
        },
        review_execution_policy: buildReviewExecutionPolicySnapshot(
            profileEntry.review_dependency_graph, selection.effective_profile, options
        ),
        review_finding_policy: {
            ...policy.review_finding_policy,
            // Only new tasks receive the default. Historical snapshots keep their original actions.
            fix_all_on_blocking: policy.review_finding_policy.fix_all_on_blocking ?? true,
            try_follow_up_delta: policy.review_finding_policy.try_follow_up_delta ?? true,
            findings: { ...policy.review_finding_policy.findings }
        },
        review_finding_policy_diagnostics: [...policy.review_finding_policy_diagnostics],
        review_follow_up_policy: {
            ...policy.review_follow_up_policy,
            task_profile: { ...policy.review_follow_up_policy.task_profile }
        },
        review_follow_up_policy_diagnostics: [...policy.review_follow_up_policy_diagnostics],
        review_follow_up_task_profile_assignment: followUpTaskProfileAssignment,
        ...(options.reviewFollowUpTaskClosurePolicy ? {
            review_follow_up_task_closure_policy: {
                ...options.reviewFollowUpTaskClosurePolicy,
                diagnostics: [...options.reviewFollowUpTaskClosurePolicy.diagnostics]
            }
        } : {}),
        review_remediation_rerun_policy: buildDefaultReviewRemediationRerunPolicy(),
        review_remediation_rerun_policy_diagnostics: [REVIEW_REMEDIATION_RERUN_POLICY_DIAGNOSTIC],
        ...(remediationModePolicy.legacy_fallback ? {} : {
            review_remediation_mode_policy: remediationModePolicy.policy,
            review_remediation_mode_policy_diagnostics: [...remediationModePolicy.diagnostics]
        }),
        finding_policy: buildTaskProfileFindingPolicySnapshot(policy.review_finding_policy),
        remediation_policy: { ...DEFAULT_REMEDIATION_POLICY },
        token_economy: policy.token_economy,
        skills: policy.skills,
        installed_packs: policy.installed_packs,
        paths: policy.paths,
        review_trigger_policy: policy.review_trigger_policy,
        resolution_sources: {
            ...policy.resolution_sources,
            workflow_config: path.join(bundleRoot, 'live', 'config', 'workflow-config.json')
        },
        config_hashes: configHashes,
        config_hash: configHash
    };
    const snapshot = {
        ...body,
        snapshot_hash: ''
    };
    return {
        ...body,
        snapshot_hash: computeTaskProfilePolicySnapshotHash(snapshot)
    };
}

function collectSnapshotViolations(value: Record<string, unknown>): string[] {
    const violations: string[] = [];
    if (value.schema_version !== TASK_PROFILE_POLICY_SNAPSHOT_SCHEMA_VERSION) {
        violations.push(`Task profile policy snapshot schema_version must be ${TASK_PROFILE_POLICY_SNAPSHOT_SCHEMA_VERSION}.`);
    }
    if (!isSha256(value.snapshot_hash)) {
        violations.push('Task profile policy snapshot snapshot_hash must be a SHA-256 hex string.');
    }
    if (!isSha256(value.config_hash)) {
        violations.push('Task profile policy snapshot config_hash must be a SHA-256 hex string.');
    }
    if (!isPlainRecord(value.source)) {
        violations.push('Task profile policy snapshot source must be a JSON object.');
    }
    if (value.task_decomposition !== undefined) {
        validateTaskDecompositionSnapshot(value.task_decomposition, violations);
    }
    validateReviewLaneSelectionSnapshot(value.review_lane_selection, violations);
    validateReviewExecutionPolicySnapshot(value.review_execution_policy, violations);
    validateFindingPolicySnapshots(value, violations);
    validateReworkPolicySnapshots(value, violations);
    validateRemediationPolicySnapshot(value.remediation_policy, violations);
    if (value.review_trigger_policy !== undefined) {
        try {
            validateReviewTriggerPolicy(value.review_trigger_policy);
        } catch (error: unknown) {
            violations.push(error instanceof Error ? error.message : String(error));
        }
    }
    if (!isPlainRecord(value.config_hashes)) {
        violations.push('Task profile policy snapshot config_hashes must be a JSON object.');
    }
    if (!isPlainRecord(value.resolution_sources)) {
        violations.push('Task profile policy snapshot resolution_sources must be a JSON object.');
    }
    const lockTimestamp = String(value.lock_timestamp_utc || '').trim();
    if (!lockTimestamp || Number.isNaN(Date.parse(lockTimestamp))) {
        violations.push('Task profile policy snapshot lock_timestamp_utc must be a valid timestamp.');
    }
    return violations;
}

function findSnapshotHashMismatch(snapshot: TaskProfilePolicySnapshot): string | null {
    const expectedConfigHash = canonicalJsonSha256(snapshot.config_hashes);
    if (snapshot.config_hash !== expectedConfigHash) {
        return `Task profile policy snapshot config_hash mismatch. Expected ${expectedConfigHash}, got ${snapshot.config_hash}.`;
    }
    const expectedSnapshotHash = computeTaskProfilePolicySnapshotHash(snapshot);
    if (snapshot.snapshot_hash !== expectedSnapshotHash) {
        return `Task profile policy snapshot hash mismatch. Expected ${expectedSnapshotHash}, got ${snapshot.snapshot_hash}.`;
    }
    return null;
}

export function validateTaskProfilePolicySnapshot(value: unknown): TaskProfilePolicySnapshotValidationResult {
    if (value == null) {
        return {
            status: 'MISSING',
            snapshot: null,
            violations: ['Task profile policy snapshot is missing.']
        };
    }
    if (!isPlainRecord(value)) {
        return {
            status: 'INVALID',
            snapshot: null,
            violations: ['Task profile policy snapshot must be a JSON object.']
        };
    }
    const violations = collectSnapshotViolations(value);
    if (violations.length > 0) {
        return {
            status: 'INVALID',
            snapshot: null,
            violations
        };
    }
    const snapshot = value as unknown as TaskProfilePolicySnapshot;
    const hashMismatch = findSnapshotHashMismatch(snapshot);
    if (hashMismatch) {
        return {
            status: 'HASH_MISMATCH',
            snapshot: null,
            violations: [hashMismatch]
        };
    }
    return {
        status: 'PASS',
        snapshot,
        violations: []
    };
}
