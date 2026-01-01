import * as fs from 'node:fs';
import * as path from 'node:path';

import type { TaskQueueStatusSyncResult } from '../../cli/commands/gate-flows/task/task-queue-sync';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readTaskQueueEntries } from '../../core/task-queue-read';
import { readTaskQueueStatusToken } from '../../core/task-queue/task-queue-status';
import { fileSha256, normalizePath } from '../shared/helpers';
import type { SplitRequiredWipCaptureResult } from '../split-required/split-required-wip';
import { resolveWipRoot } from '../split-required/split-required-wip-contracts';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import type { SplitRequiredGuardKind } from './next-step-split-required-latch-artifact';
import { matchLatchArtifact, readRecordedStatusToken, readSplitTimeline } from './next-step-split-required-latch-evidence';
import { SPLIT_REQUIRED_STATUS } from './next-step-task-queue';

interface SplitLatchTask {
    repoRoot: string;
    eventsRoot: string;
    taskId: string;
    guardKind: SplitRequiredGuardKind;
}

/** What an earlier attempt left behind when this one starts. */
export interface ExistingSplitLatch {
    artifact: Record<string, unknown> | null;
    artifactSha256: string;
    taskStatus: string | null;
    /** The artifact belongs to this task, guard and preflight. */
    current: boolean;
    /** The artifact is complete and both mandatory events name it, even if the preflight changed since. */
    transitionBound: boolean;
}

/** What one latch has published so far. A recovery attempt continues from it. */
export interface SplitLatchProgress {
    statusCheckpointPending: boolean;
    artifactSha256: string;
    statusEventRecorded: boolean;
    latchEventRecorded: boolean;
    wipCapture: SplitRequiredWipCaptureResult | null;
}

export function readExistingSplitLatch(task: SplitLatchTask, artifactPath: string, preflightSha256: string): ExistingSplitLatch {
    const artifact = safeReadJson(artifactPath);
    const artifactSha256 = fileSha256(artifactPath) || '';
    const taskStatus = readTaskQueueStatusToken(
        readTaskQueueEntries(task.repoRoot).get(task.taskId)?.status || null
    );
    const sameGuard = artifact?.task_id === task.taskId
        && artifact?.status === SPLIT_REQUIRED_STATUS
        && artifact?.guard_kind === task.guardKind;
    const recordedEvents = readRecordedLatchEvents(task, artifactPath, artifactSha256,
        isPlainRecord(artifact?.status_sync) ? readRecordedStatusToken(artifact.status_sync.previous_status) : null);
    return {
        artifact,
        artifactSha256,
        taskStatus,
        current: sameGuard && artifact?.preflight_sha256 === preflightSha256,
        transitionBound: Boolean(
            artifactSha256
            && sameGuard
            && artifact?.materialization_phase === 'complete'
            && recordedEvents.latchEventRecorded
            && recordedEvents.statusEventRecorded
        )
    };
}

/** The status change and the progress that a retry keeps after its own status sync succeeded. */
export function resumeSplitLatch(
    task: SplitLatchTask,
    artifactPath: string,
    preflightSha256: string,
    existing: ExistingSplitLatch,
    currentStatusSync: TaskQueueStatusSyncResult
): { statusSync: TaskQueueStatusSyncResult; progress: SplitLatchProgress } {
    const persistedStatusSync = currentStatusSync.outcome === 'already_synced'
        && (existing.current || existing.transitionBound)
        ? readPersistedSuccessfulStatusSync(existing.artifact, currentStatusSync)
        : null;
    const statusSync = persistedStatusSync || currentStatusSync;
    const wipCapture = persistedStatusSync
        ? readPersistedWipCapture(existing.artifact, task, preflightSha256)
        : null;
    const artifactSha256 = persistedStatusSync
        && existing.current
        && String(existing.artifact?.materialization_phase || '') === 'complete'
        ? existing.artifactSha256
        : '';
    return {
        statusSync,
        progress: {
            statusCheckpointPending: !persistedStatusSync,
            artifactSha256,
            wipCapture,
            ...readRecordedLatchEvents(task, artifactPath, artifactSha256, statusSync.previous_status)
        }
    };
}

function readPersistedSuccessfulStatusSync(
    artifact: Record<string, unknown> | null,
    currentStatusSync: TaskQueueStatusSyncResult
): TaskQueueStatusSyncResult | null {
    if (!artifact) {
        return null;
    }
    const phase = String(artifact.materialization_phase || '').trim();
    const persisted = isPlainRecord(artifact.status_sync) ? artifact.status_sync : null;
    const outcome = String(persisted?.outcome || '').trim();
    const previousStatus = readRecordedStatusToken(persisted?.previous_status);
    const hasRecoverablePreviousStatus = previousStatus === 'IN_PROGRESS'
        || previousStatus === 'IN_REVIEW';
    const hasRecoverablePendingTransition = phase === 'pending_status_sync'
        && outcome === 'pending'
        && currentStatusSync.outcome === 'already_synced'
        && hasRecoverablePreviousStatus;
    const hasRecoverableFailedRollback = phase === 'status_sync_failed'
        && outcome === 'write_failed'
        && currentStatusSync.outcome === 'already_synced'
        && hasRecoverablePreviousStatus;
    if (
        !hasRecoverablePendingTransition
        && !hasRecoverableFailedRollback
        && (
            (phase !== 'status_synced' && phase !== 'complete')
            || (outcome !== 'updated' && outcome !== 'already_synced')
        )
    ) {
        return null;
    }
    if (String(persisted?.next_status || '').trim() !== SPLIT_REQUIRED_STATUS) {
        return null;
    }
    if (!hasRecoverablePreviousStatus) {
        return null;
    }
    const errorMessage = persisted?.error_message == null
        ? null
        : String(persisted.error_message);
    const recoveredOutcome: 'updated' | 'already_synced' = hasRecoverablePendingTransition
        || hasRecoverableFailedRollback
        || outcome === 'updated'
        ? 'updated'
        : 'already_synced';
    return {
        ...currentStatusSync,
        outcome: recoveredOutcome,
        previous_status: previousStatus,
        next_status: SPLIT_REQUIRED_STATUS,
        error_message: errorMessage
    };
}

function readPersistedWipCapture(
    artifact: Record<string, unknown> | null,
    task: SplitLatchTask,
    preflightSha256: string
): SplitRequiredWipCaptureResult | null {
    if (!artifact || String(artifact.materialization_phase || '') !== 'complete') {
        return null;
    }
    const persisted = isPlainRecord(artifact.wip_capture) ? artifact.wip_capture : null;
    const status = String(persisted?.status || '').trim();
    const manifestPathValue = typeof persisted?.manifest_path === 'string'
        ? persisted.manifest_path.trim()
        : '';
    const manifestSha256 = typeof persisted?.manifest_sha256 === 'string'
        ? persisted.manifest_sha256.trim().toLowerCase()
        : '';
    if (
        (status !== 'CAPTURED' && status !== 'ALREADY_CAPTURED')
        || !manifestPathValue
        || !manifestSha256
    ) {
        return null;
    }
    const manifestPath = path.resolve(manifestPathValue);
    let canonicalManifestPath: string;
    let canonicalWipRoot: string;
    try {
        canonicalManifestPath = fs.realpathSync.native(manifestPath);
        canonicalWipRoot = fs.realpathSync.native(resolveWipRoot(task.repoRoot, task.taskId));
    } catch {
        return null;
    }
    if (
        !fs.lstatSync(manifestPath).isFile()
        || (
            canonicalManifestPath !== canonicalWipRoot
            && !canonicalManifestPath.startsWith(`${canonicalWipRoot}${path.sep}`)
        )
        || fileSha256(canonicalManifestPath) !== manifestSha256
    ) {
        return null;
    }
    const manifest = safeReadJson(canonicalManifestPath);
    if (
        !isPlainRecord(manifest)
        || manifest.kind !== 'split_required_wip'
        || manifest.status !== 'suspended'
        || manifest.task_id !== task.taskId
        || manifest.guard_kind !== task.guardKind
        || manifest.preflight_sha256 !== preflightSha256
    ) {
        return null;
    }
    const toStringList = (value: unknown): string[] => Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === 'string')
        : [];
    return {
        status,
        checkout_state: 'suspended',
        manifest_path: normalizePath(canonicalManifestPath),
        manifest_sha256: manifestSha256,
        tracked_files: toStringList(persisted?.tracked_files),
        untracked_files: toStringList(persisted?.untracked_files),
        violations: toStringList(persisted?.violations)
    } as SplitRequiredWipCaptureResult;
}

/** Whether the timeline already holds the latch event and the status event of exactly this artifact. */
export function readRecordedLatchEvents(
    task: SplitLatchTask,
    artifactPath: string,
    artifactSha256: string,
    previousStatus: string | null
): { latchEventRecorded: boolean; statusEventRecorded: boolean } {
    if (!artifactSha256) {
        return { latchEventRecorded: false, statusEventRecorded: false };
    }
    const timelineErrors: string[] = [];
    const timeline = readSplitTimeline(task.eventsRoot, task.taskId, timelineErrors);
    if (timelineErrors.length > 0) {
        return { latchEventRecorded: false, statusEventRecorded: false };
    }
    const namesArtifact = matchLatchArtifact({
        artifact_path: artifactPath, artifact_sha256: artifactSha256, guard_kind: task.guardKind
    });
    return {
        latchEventRecorded: timeline.some((event) => (countNextStepWork('visit:next-step-split-required-latch:event:340'), (
            event.event_type === 'SPLIT_REQUIRED_LATCHED'
            && String(event.details?.status || '') === SPLIT_REQUIRED_STATUS
            && namesArtifact(event.details || {})
        ))),
        statusEventRecorded: timeline.some((event) => (countNextStepWork('visit:next-step-split-required-latch:event:345'), (
            event.event_type === 'STATUS_CHANGED'
            && String(event.details?.previous_status || '') === previousStatus
            && String(event.details?.new_status || '') === SPLIT_REQUIRED_STATUS
            && String(event.details?.reason || '') === 'auto_split_guard_latched'
            && namesArtifact(event.details || {})
        )))
    };
}
