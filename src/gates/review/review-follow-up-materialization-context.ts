import * as fs from 'node:fs';
import * as path from 'node:path';

import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { isPlainRecord } from '../../core/records';
import {
    buildLegacyReviewFollowUpTaskClosurePolicySnapshot,
    getReviewFollowUpTaskClosurePolicySnapshotViolations,
    type ReviewFollowUpTaskClosurePolicySnapshot
} from '../../core/review-follow-up-task-closure-policy';
import { parseCanonicalActiveTaskQueue } from '../../core/task-md-table';
import { readCurrentCompileGateEvidence } from '../review-context/review-context-validation-evidence';
import { fileSha256 } from '../shared/helpers';
import { normalizeText, readJsonFile } from './review-follow-up-input-files';
import { normalizeSha256, sha256JsonPayload } from './review-follow-up-obligations';
import type { FollowUpMaterializationContext } from './review-follow-up-queue-rows';

function resolveParentTaskProfile(repoRoot: string, taskId: string): string | null {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    if (!fs.existsSync(taskPath) || !fs.statSync(taskPath).isFile()) {
        return null;
    }
    const parsed = parseCanonicalActiveTaskQueue(fs.readFileSync(taskPath, 'utf8'));
    return parsed.rows.find((row) => row.taskId === taskId)?.profile?.trim().toLowerCase() || null;
}

function resolveFollowUpTaskProfileContext(
    parentProfile: string | null,
    snapshot: Record<string, unknown> | null
): Pick<FollowUpMaterializationContext, 'parent_profile' | 'task_profile' | 'task_profile_source' | 'diagnostics'> {
    const assignment = snapshot && isPlainRecord(snapshot.review_follow_up_task_profile_assignment)
        ? snapshot.review_follow_up_task_profile_assignment
        : null;
    const assignedParent = assignment ? normalizeText(assignment.parent_profile).toLowerCase() : '';
    const assignedProfile = assignment ? normalizeText(assignment.profile).toLowerCase() : '';
    const source = assignment ? normalizeText(assignment.source).toLowerCase() : '';
    if (
        assignedParent
        && assignedProfile
        && ['one_level_lighter', 'inherit_parent', 'by_severity', 'fixed_profile', 'safe_inherit_parent'].includes(source)
    ) {
        return {
            parent_profile: assignedParent,
            task_profile: assignedProfile,
            task_profile_source: source,
            diagnostics: parentProfile && parentProfile !== assignedParent
                ? [
                    `Current TASK.md parent profile '${parentProfile}' differs from frozen profile '${assignedParent}'; ` +
                    (source === 'by_severity' ? 'the frozen assignment rule still applies.'
                        : `follow-up profile remains frozen as '${assignedProfile}'.`)
                ]
                : []
        };
    }
    return {
        parent_profile: parentProfile,
        task_profile: parentProfile,
        task_profile_source: 'legacy_safe_inherit_parent',
        diagnostics: [
            'Legacy or missing follow-up task profile assignment inherited the parent TASK.md profile.'
        ]
    };
}

function resolveClosurePolicyContext(value: unknown): Pick<
    FollowUpMaterializationContext,
    'review_follow_up_task_closure_policy' | 'review_follow_up_task_closure_policy_source' | 'diagnostics'
> {
    if (getReviewFollowUpTaskClosurePolicySnapshotViolations(value).length > 0) {
        return {
            review_follow_up_task_closure_policy: buildLegacyReviewFollowUpTaskClosurePolicySnapshot(),
            review_follow_up_task_closure_policy_source: 'legacy_default',
            diagnostics: [
                'Preflight closure-policy snapshot is missing or invalid; descendant materialization uses legacy fail-closed defaults.'
            ]
        };
    }
    const policy = value as ReviewFollowUpTaskClosurePolicySnapshot;
    return {
        review_follow_up_task_closure_policy: { ...policy, diagnostics: [...policy.diagnostics] },
        review_follow_up_task_closure_policy_source: 'preflight_profile_policy_snapshot',
        diagnostics: []
    };
}

/** The compile that currently covers the preflight. cycleId stays null unless a passed compile is bound to its bytes. */
function resolveCompileCycle(
    repoRoot: string, reviewsRoot: string, taskId: string, preflightPath: string
): { preflightSha256: string | null; compileTimestamp: string | null; cycleId: string | null } {
    const compileGate = readJsonFile(path.join(reviewsRoot, `${taskId}-compile-gate.json`), 'Compile gate artifact').value;
    const evidence = readCurrentCompileGateEvidence(repoRoot, taskId);
    const compileTimestamp = compileGate?.status === 'PASSED' && normalizeText(compileGate.task_id) === taskId
        ? normalizeText(evidence.timeline_timestamp_utc || evidence.artifact_timestamp_utc) || null
        : null;
    const preflightSha256 = normalizeSha256(compileGate?.preflight_hash_sha256);
    const currentPreflightSha256 = fs.existsSync(preflightPath) ? fileSha256(preflightPath) : null;
    return {
        preflightSha256,
        compileTimestamp,
        cycleId: compileTimestamp && preflightSha256 && preflightSha256 === currentPreflightSha256
            ? sha256JsonPayload({
                schema_version: 1,
                preflight_sha256: preflightSha256,
                compile_gate_timestamp: compileTimestamp
            })
            : null
    };
}

export function resolveFollowUpMaterializationContext(
    repoRoot: string,
    reviewsRoot: string,
    taskId: string
): FollowUpMaterializationContext {
    const preflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
    const parentProfile = resolveParentTaskProfile(repoRoot, taskId);
    const preflight = readJsonFile(preflightPath, 'Preflight artifact').value;
    const snapshot = isPlainRecord(preflight?.profile_policy_snapshot) ? preflight.profile_policy_snapshot : null;
    const taskProfile = resolveFollowUpTaskProfileContext(parentProfile, snapshot);
    const closurePolicy = resolveClosurePolicyContext(snapshot?.review_follow_up_task_closure_policy);
    const diagnostics = [...taskProfile.diagnostics, ...closurePolicy.diagnostics];
    const policy = isPlainRecord(snapshot?.review_follow_up_policy) ? snapshot.review_follow_up_policy : null;
    const mode = policy?.schema_version === 1
        && (policy.materialization_mode === 'per_finding' || policy.materialization_mode === 'grouped_by_parent')
        ? policy.materialization_mode
        : null;
    if (!mode) {
        return {
            mode: 'per_finding',
            ...resolveFollowUpTaskProfileContext(parentProfile, null),
            snapshot_hash: null,
            cycle_id: null,
            preflight_sha256: null,
            compile_gate_timestamp: null,
            group_fingerprint: null,
            ...closurePolicy,
            diagnostics: [
                ...diagnostics,
                'Legacy or missing profile snapshot review_follow_up_policy defaulted to per_finding.'
            ]
        };
    }
    const snapshotHash = normalizeSha256(snapshot?.snapshot_hash);
    const cycle = resolveCompileCycle(repoRoot, reviewsRoot, taskId, preflightPath);
    const unboundGroup = mode === 'grouped_by_parent' && (!snapshotHash || !cycle.cycleId);
    return {
        mode,
        ...taskProfile,
        snapshot_hash: snapshotHash,
        cycle_id: unboundGroup ? null : cycle.cycleId,
        preflight_sha256: cycle.preflightSha256,
        compile_gate_timestamp: cycle.compileTimestamp,
        group_fingerprint: mode === 'grouped_by_parent' && !unboundGroup
            ? sha256JsonPayload({
                schema_version: 1,
                parent_task_id: taskId,
                snapshot_hash: snapshotHash,
                cycle_id: cycle.cycleId,
                materialization_mode: mode
            })
            : null,
        ...closurePolicy,
        diagnostics: unboundGroup
            ? [
                ...diagnostics,
                'Grouped follow-up policy requires snapshot_hash and a current preflight-bound compile cycle; materialization is blocked.'
            ]
            : diagnostics
    };
}
