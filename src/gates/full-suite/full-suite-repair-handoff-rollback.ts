import { createHash } from 'node:crypto';
import * as fs from 'node:fs';

import {
    appendMandatoryTaskEvent
} from '../../gate-runtime/task-events';
import {
    fileSha256,
    joinOrchestratorPath,
    normalizePath
} from '../shared/helpers';
import {
    removePreparedWipCapture,
    rollbackPreparedWipSuspension,
    writeExclusiveCaptureFile
} from './full-suite-repair-capture';
import {
    REPAIR_ARTIFACT_SCHEMA_VERSION,
    stableTimestampSlug,
    writeJson
} from './full-suite-repair-contracts';
import type { FullSuiteRepairTaskMaterializationResult } from './full-suite-repair-contracts';
import {
    readTaskStatusFromControlPlaneSnapshot,
    restoreRepairControlPlane,
    type RepairControlPlaneSnapshots
} from './full-suite-repair-control-plane';
import type { RepairHandoff, RepairTransaction } from './full-suite-repair-handoff-commit';
import { buildBlockedResult } from './full-suite-repair-handoff-results';

function resolveBlockedArtifactPath(artifactPath: string, timestampUtc: string, preserveArtifact: boolean): string {
    if (!preserveArtifact) {
        return artifactPath;
    }
    const failureStem = `${artifactPath}.failure-${stableTimestampSlug(timestampUtc)}`;
    let blockedArtifactPath: string;
    let suffix = 0;
    do {
        blockedArtifactPath = `${failureStem}${suffix === 0 ? '' : `-${suffix}`}.json`;
        suffix += 1;
    } while (fs.existsSync(blockedArtifactPath));
    return blockedArtifactPath;
}

function buildBlockedArtifact(
    handoff: RepairHandoff,
    transaction: RepairTransaction,
    retainedManifestPath: string | null,
    violations: string[]
) {
    const { splitRequired } = transaction.snapshots;
    return {
        schema_version: REPAIR_ARTIFACT_SCHEMA_VERSION,
        status: 'BLOCKED',
        task_id: handoff.taskId,
        child_task_ids: handoff.childTaskIds,
        created_at_utc: transaction.wip.location.timestampUtc,
        proposal: handoff.proposal,
        preflight_path: normalizePath(handoff.preflightPath),
        preflight_sha256: fileSha256(handoff.preflightPath),
        full_suite_artifact_path: normalizePath(handoff.fullSuiteArtifactPath),
        full_suite_artifact_sha256: fileSha256(handoff.fullSuiteArtifactPath),
        wip_manifest_path: retainedManifestPath ? normalizePath(retainedManifestPath) : null,
        wip_manifest_sha256: retainedManifestPath && fs.existsSync(retainedManifestPath)
            ? fileSha256(retainedManifestPath)
            : null,
        split_required_artifact_path: splitRequired.existed ? normalizePath(splitRequired.path) : null,
        split_required_artifact_sha256: splitRequired.content
            ? createHash('sha256').update(splitRequired.content).digest('hex')
            : null,
        task_queue: transaction.queueResult,
        violations
    };
}

function recordBlockedMaterialization(
    handoff: RepairHandoff,
    transaction: RepairTransaction,
    retainedManifestPath: string | null,
    violations: string[]
): FullSuiteRepairTaskMaterializationResult {
    const { repoRoot, taskId, childTaskIds } = handoff;
    const { existed: preserveArtifact } = transaction.snapshots.materializationArtifact;
    const blockedArtifactPath = resolveBlockedArtifactPath(handoff.artifactPath, transaction.wip.location.timestampUtc, preserveArtifact);
    const blockedArtifact = buildBlockedArtifact(handoff, transaction, retainedManifestPath, violations);
    const {
        wip_manifest_path: wipManifestPath,
        split_required_artifact_path: splitRequiredArtifactPath
    } = blockedArtifact;
    try {
        if (preserveArtifact) {
            writeExclusiveCaptureFile(
                repoRoot,
                blockedArtifactPath,
                Buffer.from(`${JSON.stringify(blockedArtifact, null, 2)}\n`, 'utf8'),
                'blocked repair materialization failure artifact'
            );
        } else {
            writeJson(blockedArtifactPath, blockedArtifact);
        }
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(`failed to persist blocked repair materialization artifact: ${message}`);
    }
    try {
        appendMandatoryTaskEvent(
            joinOrchestratorPath(repoRoot, ''),
            taskId,
            'FULL_SUITE_REPAIR_TASK_MATERIALIZED',
            'FAIL',
            'Task-test timeout repair task materialization failed and transactional rollback was attempted.',
            {
                artifact_path: normalizePath(blockedArtifactPath),
                artifact_sha256: fs.existsSync(blockedArtifactPath) ? fileSha256(blockedArtifactPath) : null,
                child_task_ids: childTaskIds,
                wip_manifest_path: wipManifestPath,
                split_required_artifact_path: splitRequiredArtifactPath,
                violations
            },
            { actor: 'orchestrator' }
        );
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(`failed to record blocked repair materialization event: ${message}`);
        if (!preserveArtifact) {
            try {
                writeJson(blockedArtifactPath, { ...blockedArtifact, violations });
            } catch {
                // The primary violation already records that durable failure evidence could not be committed.
            }
        }
    }
    return buildBlockedResult({
        repoRoot,
        taskId,
        artifactPath: blockedArtifactPath,
        action: 'Resolve repair task materialization failures before retrying.',
        violations,
        childTaskIds,
        wipManifestPath,
        splitRequiredArtifactPath,
        legacyDetails: [
            `TaskId: ${taskId}`,
            `ChildTaskIds: ${childTaskIds.join(', ')}`,
            `ArtifactPath: ${normalizePath(blockedArtifactPath)}`
        ]
    });
}

/** The latch recorded SPLIT_REQUIRED; after restoring the queue the timeline must show the original status again. */
function recordRestoredParentStatus(handoff: RepairHandoff, snapshots: RepairControlPlaneSnapshots): string[] {
    const { repoRoot, taskId } = handoff;
    const restoredStatus = readTaskStatusFromControlPlaneSnapshot(snapshots.taskQueue, taskId);
    if (!restoredStatus) {
        return [`failed to record compensating parent status event: original status for ${taskId} is unavailable.`];
    }
    try {
        appendMandatoryTaskEvent(
            joinOrchestratorPath(repoRoot, ''),
            taskId,
            'STATUS_CHANGED',
            'INFO',
            `Task status changed: SPLIT_REQUIRED -> ${restoredStatus}.`,
            {
                previous_status: 'SPLIT_REQUIRED',
                new_status: restoredStatus,
                reason: 'full_suite_repair_materialization_rollback',
                repair_child_task_ids: handoff.childTaskIds
            },
            { actor: 'orchestrator' }
        );
        return [];
    } catch (eventError: unknown) {
        const eventMessage = eventError instanceof Error ? eventError.message : String(eventError);
        return [`failed to record compensating parent status event: ${eventMessage}`];
    }
}

export function rollBackRepairHandoff(
    handoff: RepairHandoff,
    transaction: RepairTransaction,
    failure: string
): FullSuiteRepairTaskMaterializationResult {
    const { repoRoot, taskId } = handoff;
    const { snapshots, wip } = transaction;
    const rollbackViolations = transaction.suspensionStarted && !('keptManifest' in wip)
        ? rollbackPreparedWipSuspension(repoRoot, wip.trackedChanges, wip.capture)
        : [];
    // A changed decomposition at the first queue check stopped the handoff before it wrote the parent row.
    const restoreQueue = transaction.queueResult?.outcome !== 'decomposition_changed';
    rollbackViolations.push(...restoreRepairControlPlane(repoRoot, snapshots, taskId, restoreQueue));
    if (transaction.latchResult?.status_sync.outcome === 'updated') {
        rollbackViolations.push(...recordRestoredParentStatus(handoff, snapshots));
    }
    let retainedManifestPath: string | null = wip.location.manifestPath;
    if (rollbackViolations.length === 0 && !('keptManifest' in wip)) {
        rollbackViolations.push(...removePreparedWipCapture(repoRoot, wip.location.captureRoot));
        if (rollbackViolations.length === 0) {
            retainedManifestPath = null;
        }
    }
    const violations = [`repair materialization transaction failed: ${failure}`, ...rollbackViolations];
    try {
        appendMandatoryTaskEvent(
            joinOrchestratorPath(repoRoot, ''),
            taskId,
            'FULL_SUITE_REPAIR_TASK_MATERIALIZATION_ROLLED_BACK',
            rollbackViolations.length === 0 ? 'BLOCKED' : 'FAIL',
            rollbackViolations.length === 0
                ? 'Task-test repair task materialization rolled back transactionally.'
                : 'Task-test repair task materialization rollback is incomplete.',
            {
                child_task_ids: handoff.childTaskIds,
                wip_manifest_path: retainedManifestPath
                    ? normalizePath(retainedManifestPath)
                    : null,
                task_queue: transaction.queueResult,
                split_required_artifact_path: snapshots.splitRequired.existed
                    ? normalizePath(snapshots.splitRequired.path)
                    : null,
                rollback_violations: rollbackViolations,
                failure
            },
            { actor: 'orchestrator' }
        );
    } catch (eventError: unknown) {
        const eventMessage = eventError instanceof Error ? eventError.message : String(eventError);
        violations.push(`failed to record repair materialization rollback event: ${eventMessage}`);
    }
    return recordBlockedMaterialization(handoff, transaction, retainedManifestPath, violations);
}
