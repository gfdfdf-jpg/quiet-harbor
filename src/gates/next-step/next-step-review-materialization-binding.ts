import * as path from 'node:path';

import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import type { ReviewFollowUpMaterializationMode } from '../../policy/profile-resolver';
import { readReviewArtifactJsonRecord } from '../review/review-follow-up-history';
import { normalizeSha256, sha256JsonPayload } from '../review/review-follow-up-obligations';
import { joinOrchestratorPath } from '../shared/helpers';
import { fileExists } from './next-step-review-artifact-files';
import { readImmutableTaskTimelineEventWindow } from './next-step-review-timeline-evidence';

export function resolveReviewFollowUpMaterializationMode(
    preflightPayload: Record<string, unknown> | null
): ReviewFollowUpMaterializationMode {
    const snapshot = isPlainRecord(preflightPayload?.profile_policy_snapshot)
        ? preflightPayload.profile_policy_snapshot
        : null;
    const policy = isPlainRecord(snapshot?.review_follow_up_policy)
        ? snapshot.review_follow_up_policy
        : null;
    return policy?.schema_version === 1 && policy.materialization_mode === 'grouped_by_parent'
        ? 'grouped_by_parent'
        : 'per_finding';
}

export interface CurrentReviewFollowUpMaterializationBinding {
    mode: ReviewFollowUpMaterializationMode;
    snapshotHash: string;
    cycleId: string;
    groupFingerprint: string | null;
    preflightPath: string;
    preflightSha256: string;
    compileTimestamp: string;
}

export function resolveCurrentReviewFollowUpMaterializationBinding(
    repoRoot: string,
    reviewsRoot: string,
    parentTaskId: string
): (CurrentReviewFollowUpMaterializationBinding & { authenticatedPreflight: Record<string, unknown> }) | null {
    const preflightPath = path.join(reviewsRoot, `${parentTaskId}-preflight.json`);
    const compileGatePath = path.join(reviewsRoot, `${parentTaskId}-compile-gate.json`);
    const preflight = readReviewArtifactJsonRecord(preflightPath);
    const compileGate = readReviewArtifactJsonRecord(compileGatePath);
    const snapshot = isPlainRecord(preflight?.profile_policy_snapshot)
        ? preflight.profile_policy_snapshot
        : null;
    const policy = isPlainRecord(snapshot?.review_follow_up_policy)
        ? snapshot.review_follow_up_policy
        : null;
    const mode = policy?.schema_version === 1
        && (policy.materialization_mode === 'per_finding' || policy.materialization_mode === 'grouped_by_parent')
        ? policy.materialization_mode
        : null;
    const snapshotHash = normalizeSha256(snapshot?.snapshot_hash);
    const compilePreflightSha256 = normalizeSha256(compileGate?.preflight_hash_sha256);
    const currentPreflightSha256 = fileExists(preflightPath)
        ? readReviewArtifactFileSha256(preflightPath)
        : null;
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    const timelineWindow = readImmutableTaskTimelineEventWindow(eventsRoot, parentTaskId);
    // A bounded tail can still prove the latest compile when that event is retained.
    // Missing compile evidence remains fail-closed below.
    const latestCompileEvent = timelineWindow.invalidJson
        ? null
        : countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:362', countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:362', [...timelineWindow.events]).reverse()).find((event) => (countNextStepWork('visit:next-step-review-artifact-readers:event:362'), (
            String(event.event_type || '').trim().toUpperCase() === 'COMPILE_GATE_PASSED'
            && String((event as unknown as Record<string, unknown>).outcome || '').trim().toUpperCase() === 'PASS'
        ))) || null;
    const compileTimestamp = compileGate?.status === 'PASSED' && compileGate?.task_id === parentTaskId
        ? String(
            (latestCompileEvent as unknown as Record<string, unknown> | null)?.timestamp_utc || ''
        ).trim()
        : '';
    if (
        !preflight
        || !mode
        || !snapshotHash
        || !compileTimestamp
        || !compilePreflightSha256
        || compilePreflightSha256 !== currentPreflightSha256
    ) {
        return null;
    }
    const cycleId = sha256JsonPayload({
        schema_version: 1,
        preflight_sha256: compilePreflightSha256,
        compile_gate_timestamp: compileTimestamp
    });
    return {
        authenticatedPreflight: preflight,
        mode,
        snapshotHash,
        cycleId,
        preflightPath,
        preflightSha256: compilePreflightSha256,
        compileTimestamp,
        groupFingerprint: mode === 'grouped_by_parent'
            ? sha256JsonPayload({
                schema_version: 1,
                parent_task_id: parentTaskId,
                snapshot_hash: snapshotHash,
                cycle_id: cycleId,
                materialization_mode: mode
            })
            : null
    };
}
