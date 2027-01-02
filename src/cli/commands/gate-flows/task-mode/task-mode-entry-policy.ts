import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadFullSuiteValidationConfig } from '../../../../core/full-suite-validation-config';
import { parseOperatorConfirmationYes, validateFreshOperatorConfirmation } from '../../../../core/operator-confirmation';
import { isPlainRecord } from '../../../../core/records';
import { loadReviewExecutionPolicyConfig } from '../../../../core/review-execution-policy';
import {
    resolveReviewFollowUpTaskClosurePolicy,
    type ReviewFollowUpTaskClosurePolicySnapshot
} from '../../../../core/review-follow-up-task-closure-policy';
import type { TaskQueueEntry } from '../../../../core/task-queue-read';
import { readReviewPolicyAdoption } from '../../../../gates/required-reviews/required-reviews-check-contracts';
import { capturePolicyValidationCarry } from '../../../../gates/review/policy-validation-carry';
import { confirmReviewFollowUpTaskClosurePolicy } from '../../../../gates/review/review-findings-disposition-evidence';
import { normalizePath } from '../../../../gates/shared/helpers';
import { getTaskModeEvidence, getTaskModeEvidenceViolations } from '../../../../gates/task-mode/task-mode';
import type { BuildTaskModeArtifactOptions } from '../../../../gates/task-mode/task-mode-contracts';
import { buildTaskProfilePolicySnapshot, type TaskProfilePolicySnapshot } from '../../../../policy/task-profile-policy-snapshot';
import { resolveTaskProfileSelection, type TaskProfileSelectionSummary } from '../../../../policy/task-profile-selection';
import { TaskModePolicyEvidenceError } from './task-mode-entry-protection';
import type { EnterTaskModeCommandOptions } from './task-mode-flow';

type PolicyAdoptionOptions = Pick<EnterTaskModeCommandOptions, 'adoptChangedReviewPolicy' | 'operatorConfirmed' | 'operatorConfirmedAtUtc'>;

/** The closure-policy snapshot frozen at task-mode entry is confirmed against the parent follow-up artifact. */
function resolveTaskModeReviewFollowUpTaskClosurePolicy(
    repoRoot: string,
    orchestratorRoot: string,
    taskId: string,
    taskQueueEntries: ReadonlyMap<string, TaskQueueEntry>
): ReviewFollowUpTaskClosurePolicySnapshot {
    const snapshot = taskQueueEntries.get(taskId)?.reviewFollowUpTaskClosurePolicy || resolveReviewFollowUpTaskClosurePolicy(undefined);
    return confirmReviewFollowUpTaskClosurePolicy(snapshot, {
        repoRoot, orchestratorRoot, taskId, readTaskNotes: (rowTaskId) => taskQueueEntries.get(rowTaskId)?.notes ?? null
    });
}

function readReusableProfilePolicySnapshot(
    repoRoot: string,
    taskId: string,
    artifactPath: string,
    options: { requireSnapshot: boolean }
): TaskProfilePolicySnapshot | null {
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        const evidence = getTaskModeEvidence(repoRoot, taskId, artifactPath);
        if (evidence.timeline_declares_profile_policy_snapshot) {
            throw new TaskModePolicyEvidenceError(
                `Existing task-mode profile policy snapshot is not reusable (${evidence.profile_policy_snapshot_status}). ` +
                `${getTaskModeEvidenceViolations(evidence).join(' ') || 'Snapshot evidence validation failed.'}`
            );
        }
        return null;
    }

    let declaresSnapshot = false;
    try {
        const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8')) as unknown;
        if (isPlainRecord(artifact)) {
            declaresSnapshot = artifact.profile_policy_snapshot_required === true
                || artifact.profile_policy_snapshot != null;
        }
    } catch {
        if (options.requireSnapshot) {
            const evidence = getTaskModeEvidence(repoRoot, taskId, artifactPath);
            throw new TaskModePolicyEvidenceError(
                'Existing task-mode profile policy snapshot is not reusable (INVALID). '
                + `Task-mode artifact '${artifactPath}' could not be parsed. `
                + getTaskModeEvidenceViolations(evidence).join(' ')
            );
        }
        return null;
    }

    const evidence = getTaskModeEvidence(repoRoot, taskId, artifactPath);
    if (
        evidence.evidence_status === 'PASS'
        && evidence.profile_policy_snapshot_status === 'PASS'
        && evidence.profile_policy_snapshot
    ) {
        return evidence.profile_policy_snapshot;
    }
    if (declaresSnapshot || evidence.timeline_declares_profile_policy_snapshot || options.requireSnapshot) {
        throw new TaskModePolicyEvidenceError(
            `Existing task-mode profile policy snapshot is not reusable (${evidence.profile_policy_snapshot_status}). ` +
            `${[
                ...evidence.profile_policy_snapshot_violations,
                ...getTaskModeEvidenceViolations(evidence)
            ].join(' ') || 'Snapshot evidence validation failed.'}`
        );
    }
    return null;
}

/** Keep the task's frozen review policy until the operator approves the current proposal. */
function adoptChangedReviewPolicy(
    orchestratorRoot: string,
    taskId: string,
    frozen: TaskProfilePolicySnapshot | null,
    taskProfile: string | null | undefined,
    approvedDigest: string,
    options: PolicyAdoptionOptions
): TaskProfilePolicySnapshot {
    if (!/^[a-f0-9]{64}$/u.test(approvedDigest)) {
        throw new Error('--adopt-changed-review-policy requires the policy digest the navigator showed with the review-policy changes.');
    }
    const adoption = frozen ? readReviewPolicyAdoption(orchestratorRoot, frozen, new Date().toISOString(), taskProfile) : null;
    if (!adoption?.snapshot) {
        throw new Error(`--adopt-changed-review-policy applies only when the review policy frozen for ${taskId} has changed inputs; none changed.`);
    }
    if (adoption.unadoptableChanges.length > 0) {
        throw new Error(`--adopt-changed-review-policy cannot adopt the change for ${taskId} because it alters `
            + `${adoption.unadoptableChanges.join(', ')}. Revert those changes, or ask the operator to reset the task.`);
    }
    const changes = [...adoption.policyChanges, ...adoption.laneChanges].join('; ');
    if (adoption.digest !== approvedDigest) {
        // The operator approved what the navigator showed; a proposal that changed since then was never approved.
        throw new Error(`The review-policy change for ${taskId} differs from the one approved (digest ${approvedDigest}); `
            + `it is now ${changes}. Rerun the navigator, show the operator the current changes and ask again.`);
    }
    validateFreshOperatorConfirmation({
        actionLabel: 'Adopting the changed task review policy',
        confirmed: parseOperatorConfirmationYes(options.operatorConfirmed),
        confirmedAtUtc: String(options.operatorConfirmedAtUtc || '').trim(),
        requireConfirmedAtUtc: true,
        instruction: `Review policy changed for ${taskId} (${changes}). `
            + 'Ask the operator to approve these review-policy changes, or revert them.'
    });
    return adoption.snapshot;
}

/** The review policy pinned by an earlier entry of this task, after any approved adoption of its changes. */
export interface TaskModeEntryPolicy {
    profilesConfigPath: string;
    profilesConfigExists: boolean;
    pinnedSnapshot: TaskProfilePolicySnapshot | null;
    adoption: Record<string, unknown> | null;
    recoveryValidationCarry: ReturnType<typeof capturePolicyValidationCarry>;
}

export function readTaskModeEntryPolicy(input: {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    artifactPath: string;
    taskProfile: string | null | undefined;
    options: PolicyAdoptionOptions;
}): TaskModeEntryPolicy {
    const { repoRoot, orchestratorRoot, taskId, options } = input;
    const profilesConfigPath = path.join(orchestratorRoot, 'live', 'config', 'profiles.json');
    const profilesConfigExists = fs.existsSync(profilesConfigPath) && fs.statSync(profilesConfigPath).isFile();
    const frozenSnapshot = readReusableProfilePolicySnapshot(repoRoot, taskId, input.artifactPath, {
        requireSnapshot: profilesConfigExists
    });
    if (options.adoptChangedReviewPolicy === undefined) {
        return {
            profilesConfigPath, profilesConfigExists, pinnedSnapshot: frozenSnapshot, adoption: null,
            recoveryValidationCarry: capturePolicyValidationCarry(repoRoot, taskId, true)
        };
    }
    const approvedDigest = String(options.adoptChangedReviewPolicy).trim().toLowerCase();
    return {
        profilesConfigPath, profilesConfigExists,
        pinnedSnapshot: adoptChangedReviewPolicy(orchestratorRoot, taskId, frozenSnapshot, input.taskProfile, approvedDigest, options),
        adoption: {
            approved_digest: approvedDigest,
            previous_snapshot_hash: frozenSnapshot?.snapshot_hash,
            validation_carry: capturePolicyValidationCarry(repoRoot, taskId)
        },
        recoveryValidationCarry: null
    };
}

export interface TaskModeEntryProfile {
    artifactFields: Pick<BuildTaskModeArtifactOptions, 'taskProfile' | 'profileSelectionSource' | 'activeProfile'
        | 'profileSource' | 'runtimeActiveProfile' | 'runtimeProfileSource' | 'profilePolicySnapshot'>;
    /** Null when the profile names no usable depth, so the legacy default applies. */
    defaultDepth: number | null;
}

function describeEntryProfile(
    selection: TaskProfileSelectionSummary, depth: number, snapshot: TaskProfilePolicySnapshot
): TaskModeEntryProfile {
    return {
        artifactFields: {
            taskProfile: selection.task_profile,
            profileSelectionSource: selection.profile_selection_source,
            activeProfile: selection.effective_profile,
            profileSource: selection.effective_profile_source,
            runtimeActiveProfile: selection.runtime_active_profile,
            runtimeProfileSource: selection.runtime_profile_source,
            profilePolicySnapshot: snapshot
        },
        defaultDepth: Number.isInteger(depth) && depth >= 1 && depth <= 3 ? depth : null
    };
}

/** Keep the pinned policy snapshot, or build one from the current profile configuration. */
export function resolveTaskModeEntryProfile(input: {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    taskQueueEntries: ReadonlyMap<string, TaskQueueEntry>;
    policy: TaskModeEntryPolicy;
}): TaskModeEntryProfile {
    const { repoRoot, orchestratorRoot, taskId, taskQueueEntries, policy } = input;
    if (policy.pinnedSnapshot) {
        return describeEntryProfile(policy.pinnedSnapshot.source, policy.pinnedSnapshot.depth, policy.pinnedSnapshot);
    }
    const rawTaskProfile = taskQueueEntries.get(taskId)?.profile || null;
    if (policy.profilesConfigExists) {
        const resolvedProfile = resolveTaskProfileSelection(orchestratorRoot, rawTaskProfile);
        const reviewExecutionPolicy = loadReviewExecutionPolicyConfig(repoRoot);
        const fullSuiteValidation = loadFullSuiteValidationConfig(repoRoot);
        const snapshot = buildTaskProfilePolicySnapshot(orchestratorRoot, rawTaskProfile, {
            reviewExecutionPolicyMode: reviewExecutionPolicy.mode,
            reviewExecutionPolicyConfigured: reviewExecutionPolicy.configured,
            fullSuiteValidationEnabled: fullSuiteValidation.enabled,
            fullSuiteValidationPlacement: fullSuiteValidation.placement,
            reviewFollowUpTaskClosurePolicy: resolveTaskModeReviewFollowUpTaskClosurePolicy(
                repoRoot, orchestratorRoot, taskId, taskQueueEntries)
        });
        return describeEntryProfile(resolvedProfile.selection, resolvedProfile.effective_policy.depth, snapshot);
    }
    const missingProfile = String(rawTaskProfile || '').trim();
    if (missingProfile && missingProfile.toLowerCase() !== 'default') {
        throw new Error(
            `Task profile '${missingProfile}' cannot be resolved because profiles config is missing: ${normalizePath(policy.profilesConfigPath)}`
        );
    }
    return { artifactFields: {}, defaultDepth: null };
}
