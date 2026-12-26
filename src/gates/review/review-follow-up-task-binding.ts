import * as path from 'node:path';

import {
    failClosedReviewFollowUpTaskClosurePolicy,
    type ReviewFollowUpTaskClosurePolicySnapshot
} from '../../core/review-follow-up-task-closure-policy';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { isPathRealpathInsideRoot, normalizePath, toPlainRecord } from '../shared/helpers';
import { getReviewFindingsDispositionArtifactSnapshotPath } from './review-findings-disposition-artifact';
import { normalizeNonEmptyPath, readJsonRecord } from './review-findings-evidence-checks';
import {
    extractParentFollowUpArtifactPaths,
    REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE
} from './review-follow-up-artifact-identity';
import { checkGroupedPublicationRegistry, latestPublishedLanes } from './review-follow-up-lineage';
import { normalizeSha256, sha256JsonPayload } from './review-follow-up-obligations';

export interface FollowUpTaskRowBinding {
    mode: unknown;
    groupFingerprint: string | null;
    groupedLaneBindingPrefix: string | null;
}

/** What the notes of a follow-up task row must carry for the materialized items of one lane. */
export function resolveFollowUpTaskRowBinding(
    materializationPolicy: Record<string, unknown> | null,
    reviewType: string,
    fingerprints: readonly string[]
): FollowUpTaskRowBinding {
    return {
        mode: materializationPolicy?.mode,
        groupFingerprint: normalizeSha256(materializationPolicy?.group_fingerprint),
        groupedLaneBindingPrefix: materializationPolicy?.mode === 'grouped_by_parent'
            ? `review_follow_up_lane_binding=${reviewType}:${fingerprints.length}:${sha256JsonPayload([...fingerprints].sort())}:`
            : null
    };
}

/** A follow-up task row is bound to a materialized item by its grouped lane binding or its per-finding fingerprint. */
export function followUpTaskNotesBindItem(
    taskNotes: string,
    item: Record<string, unknown> | null,
    { mode, groupFingerprint, groupedLaneBindingPrefix }: FollowUpTaskRowBinding
): boolean {
    if (mode === 'grouped_by_parent') {
        return !!groupFingerprint && taskNotes.includes(`review_follow_up_group_fingerprint=${groupFingerprint}`)
            && !!groupedLaneBindingPrefix && taskNotes.includes(groupedLaneBindingPrefix);
    }
    const fingerprint = normalizeSha256(item?.fingerprint);
    return !!fingerprint && taskNotes.includes(`review_follow_up_fingerprint=${fingerprint}`);
}

export function isMaterializedFollowUpItem(item: Record<string, unknown> | null): boolean {
    return item?.action === 'create_follow_up'
        && (item.materialization_status === 'created' || item.materialization_status === 'already_materialized')
        && typeof item.task_id === 'string'
        && item.task_id.trim().length > 0;
}

/**
 * Task-mode entry confirms a review follow-up task only when a parent record that names it points to a
 * follow-up artifact in runtime/reviews whose materialized items bind this task row. A hand-written row whose
 * parent note names a missing or foreign artifact is not confirmed. The artifact must also match the evidence it was
 * published from: a grouped lane its authenticated publication, a per-finding lane its source disposition file.
 */
export function isReviewFollowUpTaskMaterializationConfirmed(options: {
    repoRoot: string;
    orchestratorRoot: string;
    parentTaskId: string;
    parentNotes: string | null;
    taskId: string;
    taskNotes: string | null;
}): boolean {
    const reviewsRoot = path.resolve(options.orchestratorRoot, 'runtime', 'reviews');
    const artifactPaths = extractParentFollowUpArtifactPaths(options.parentNotes || '', options.taskId);
    // Parent notes are append-only while a lane artifact is rewritten on re-materialization, so one matching
    // reference confirms the task.
    return artifactPaths.some((relativePath) => {
        const artifactPath = path.resolve(options.repoRoot, relativePath);
        const relativeToReviews = path.relative(reviewsRoot, artifactPath);
        if (!relativeToReviews || path.isAbsolute(relativeToReviews) || relativeToReviews.startsWith('..')
            || /[\\/]/u.test(relativeToReviews)
            || !isPathRealpathInsideRoot(artifactPath, reviewsRoot, { allowMissing: false })) return false;
        const artifact = readJsonRecord(artifactPath, 'Review findings follow-up artifact', []);
        if (!artifact || artifact.artifact_type !== REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE
            || artifact.task_id !== options.parentTaskId || typeof artifact.review_type !== 'string'
            || (artifact.status !== 'MATERIALIZED' && artifact.status !== 'ALREADY_MATERIALIZED')) return false;
        const policy = toPlainRecord(artifact.materialization_policy);
        const items = (Array.isArray(artifact.items) ? artifact.items : [])
            .map((item) => toPlainRecord(item)).filter(isMaterializedFollowUpItem);
        const ownItems = items.filter((item) => String(item?.task_id).trim() === options.taskId);
        if (!isFollowUpArtifactPublicationBound(options.repoRoot, options.parentTaskId, reviewsRoot, artifactPath, artifact,
            policy?.mode)) return false;
        const binding = resolveFollowUpTaskRowBinding(
            policy, artifact.review_type, items.map((item) => normalizeSha256(item?.fingerprint) || ''));
        return ownItems.length > 0 && ownItems.every((item) => followUpTaskNotesBindItem(options.taskNotes || '', item, binding));
    });
}

/**
 * The closure-policy snapshot of a review follow-up task stands only when its parent's follow-up artifact really
 * materialized it; TASK.md text alone is not enough. Task-mode entry and the task report read it the same way.
 */
export function confirmReviewFollowUpTaskClosurePolicy(
    snapshot: ReviewFollowUpTaskClosurePolicySnapshot,
    options: { repoRoot: string; orchestratorRoot: string; taskId: string; readTaskNotes: (taskId: string) => string | null }
): ReviewFollowUpTaskClosurePolicySnapshot {
    if (!snapshot.eligible || !snapshot.valid) return snapshot;
    const parentTaskId = options.taskId.replace(/-F[1-9][0-9]*$/u, '');
    return isReviewFollowUpTaskMaterializationConfirmed({
        repoRoot: options.repoRoot, orchestratorRoot: options.orchestratorRoot, parentTaskId, taskId: options.taskId,
        parentNotes: options.readTaskNotes(parentTaskId),
        taskNotes: options.readTaskNotes(options.taskId)
    }) ? snapshot : failClosedReviewFollowUpTaskClosurePolicy(snapshot,
        'Review follow-up provenance is not backed by the parent follow-up artifact that materialized this task; '
        + 'closure controls fail closed.');
}

function isFollowUpArtifactPublicationBound(
    repoRoot: string,
    parentTaskId: string,
    reviewsRoot: string,
    artifactPath: string,
    artifact: Record<string, unknown>,
    materializationMode: unknown
): boolean {
    if (materializationMode === 'grouped_by_parent') {
        const registry = checkGroupedPublicationRegistry(repoRoot, parentTaskId);
        const published = registry
            ? latestPublishedLanes(registry).get(normalizePath(path.relative(repoRoot, artifactPath)))
            : undefined;
        return !!published && published.review_type === artifact.review_type
            && sha256JsonPayload(artifact) === published.artifact_sha256;
    }
    const sourceDisposition = toPlainRecord(artifact.source_disposition);
    const dispositionPath = normalizeNonEmptyPath(sourceDisposition?.artifact_path);
    const expectedSha256 = normalizeSha256(sourceDisposition?.artifact_sha256);
    if (!dispositionPath || !expectedSha256) return false;
    const resolvedDispositionPath = path.resolve(repoRoot, dispositionPath);
    // A later review of the same type rewrites the live disposition file; its immutable snapshot keeps the bound bytes.
    return [resolvedDispositionPath, getReviewFindingsDispositionArtifactSnapshotPath(resolvedDispositionPath, expectedSha256)]
        .some((candidatePath) => {
            if (!isPathRealpathInsideRoot(candidatePath, reviewsRoot, { allowMissing: false })) return false;
            try {
                return readReviewArtifactFileSha256(candidatePath) === expectedSha256;
            } catch {
                return false;
            }
        });
}
