import * as path from 'node:path';
import { cloneFrozenJson, cloneJson } from '../../core/immutable-json';
import { readInvocationPathObservation } from '../../core/invocation-file-observation';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead } from '../../core/invocation-read-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { observeWorkspacePlannedFiles, clearWorkspacePlannedFiles } from '../../core/workspace-planned-files';
import {
    assertValidTaskId,
    readTaskTimelineJsonlEntries,
    taskTimelineAwareFileExists,
    withTaskTimelineReadSnapshot
} from '../../gate-runtime/task-events';
import { readTaskTimelineValidationQuery } from '../../gate-runtime/timeline/task-events-integrity';
import { withTaskTimelineFileReadSnapshot } from '../../gate-runtime/timeline/task-timeline-read-snapshot';
import { isWindowsAclEvidenceUnavailable } from '../../gate-runtime/timeline/windows-acl-batch';
import { fileSha256, normalizePath } from '../shared/helpers';
import { resolveTaskModeArtifactPath } from './task-mode-artifact';
import { type TaskModeEvidenceResult } from './task-mode-contracts';
import {
    applyArtifactIdentity,
    applyArtifactScope,
    applyBoundPlan,
    createEmptyTaskModeEvidence
} from './task-mode-evidence-projection';
import { resolveTaskModeEvidenceStatus } from './task-mode-evidence-status';
import { readTaskModeInvocationText, resolveTaskModeInvocationPath, taskModeInvocationRepoKey } from './task-mode-invocation-observation';
import { applyLegacyTaskModeIdentityBackfill } from './task-mode-legacy-identity';
import {
    getLatestTaskModeTimelineMetadata,
    getTaskTimelinePath,
    projectTaskModeTimelineMetadata,
    type TaskModeTimelineMetadata
} from './task-mode-timeline-metadata';

export { differsFromRecordedEntry, getTaskModeEvidenceViolations } from './task-mode-evidence-status';

function isTrustedTaskModeArtifact(filePath: string): boolean {
    try {
        // Review artifacts accumulate throughout a task. Probe just the two named
        // objects when listing their siblings would cost more than another spawn.
        return taskTimelineAwareFileExists(filePath, 'small-tree');
    } catch (error: unknown) {
        if (isWindowsAclEvidenceUnavailable(error)) throw error;
        return false;
    }
}

const TASK_MODE_EVIDENCE = createInvocationReadMemoKey<TaskModeEvidenceResult>('task-mode-evidence');

/** Read the entry artifact named by a verified task-mode event, never a compatibility-only artifact. */
export function getCurrentTaskModeEvidence(repoRoot: string, taskId: string): TaskModeEvidenceResult {
    const canonicalTaskId = assertValidTaskId(taskId);
    const timelinePath = getTaskTimelinePath(repoRoot, canonicalTaskId);
    return withTaskTimelineReadSnapshot(path.dirname(timelinePath), canonicalTaskId, () => {
        const query = readTaskTimelineValidationQuery(timelinePath, canonicalTaskId, true)?.query;
        const latest = query?.latestTaskMode;
        const entry = latest?.event;
        const binding = latest && entry?.integrity && entry.actor === 'gate' && entry.outcome === 'PASS'
            && !query?.taskModeNormalizationFailed
            ? projectTaskModeTimelineMetadata(entry, latest.ordinal, true) : null;
        if (!binding?.artifact_path || !binding.plan_binding) {
            throw new Error('Required task validation cannot be resolved from current task-entry evidence: a verified TASK_MODE_ENTERED plan binding is missing.');
        }
        return getTaskModeEvidence(repoRoot, canonicalTaskId, binding.artifact_path);
    });
}

interface CapturedTaskModeEvidence {
    readonly evidence: TaskModeEvidenceResult;
    readonly resolvedTaskId: string | null;
    readonly validate: boolean;
    readonly plannedScopeBinding?: unknown;
}

const PLANNED_VISIBILITY_PUBLICATION = createInvocationReadMemoKey<boolean>('task-mode-planned-visibility-publication');

export function getTaskModeEvidence(repoRoot: string, taskId: string | null, artifactPath = ''): TaskModeEvidenceResult {
    const publish = (result: TaskModeEvidenceResult): TaskModeEvidenceResult => {
        if (result.evidence_status === 'PASS' && result.task_id) {
            const entrySha256 = result.evidence_hash;
            if (!entrySha256) throw new Error('Native planned-source visibility requires the task-mode entry digest. Restore the entry evidence before retrying the gate.');
            memoizeInvocationRead(PLANNED_VISIBILITY_PUBLICATION, JSON.stringify([path.resolve(repoRoot), result.task_id, entrySha256]), () => {
                observeWorkspacePlannedFiles(repoRoot, result.task_id!,
                    [...result.planned_changed_files, ...(result.plan?.scope_files ?? [])], result.plan?.plan_sha256, entrySha256);
                return true;
            });
        } else clearWorkspacePlannedFiles(repoRoot, result.task_id);
        return result;
    };
    const active = isInvocationReadObservationActive();
    const build = (prepared?: { resolvedPath: string; timelineMetadata: TaskModeTimelineMetadata }): TaskModeEvidenceResult => {
        const captured = captureTaskModeEvidence(repoRoot, taskId, artifactPath, prepared);
        if (!active) return deriveTaskModeEvidence(captured);
        return Object.freeze(deriveTaskModeEvidence(cloneFrozenJson(captured)));
    };
    if (!active) return publish(build());
    if (!taskId) return publish(cloneJson(build()));
    const resolvedTaskId = assertValidTaskId(taskId);
    const repoKey = taskModeInvocationRepoKey(repoRoot);
    const resolvedPath = resolveTaskModeInvocationPath(
        JSON.stringify(['artifact', repoKey, resolvedTaskId, artifactPath]),
        () => resolveTaskModeArtifactPath(repoRoot, resolvedTaskId, artifactPath));
    readInvocationPathObservation(resolvedPath);
    const timelineMetadata = getLatestTaskModeTimelineMetadata(repoRoot, resolvedTaskId);
    const retained = memoizeInvocationRead(TASK_MODE_EVIDENCE,
        JSON.stringify([repoKey, resolvedTaskId, resolvedPath, timelineMetadata.cycle_key]),
        () => build({ resolvedPath, timelineMetadata })).value;
    return publish(cloneJson(retained));
}

function captureTaskModeEvidence(
    repoRoot: string, taskId: string | null, artifactPath: string,
    prepared?: { resolvedPath: string; timelineMetadata: TaskModeTimelineMetadata }
): CapturedTaskModeEvidence {
    const result = createEmptyTaskModeEvidence(taskId);
    const stop = (status: string): CapturedTaskModeEvidence => {
        result.evidence_status = status;
        return { evidence: result, resolvedTaskId: taskId, validate: false };
    };
    if (!taskId) return stop('TASK_ID_MISSING');

    const resolvedTaskId = assertValidTaskId(taskId);
    const resolvedPath = prepared?.resolvedPath ?? resolveTaskModeArtifactPath(repoRoot, resolvedTaskId, artifactPath);
    result.evidence_path = normalizePath(resolvedPath);
    const timelineMetadata = prepared?.timelineMetadata ?? getLatestTaskModeTimelineMetadata(repoRoot, resolvedTaskId);
    result.timeline_artifact_path = timelineMetadata.artifact_path;
    result.timeline_artifact_sha256 = timelineMetadata.artifact_sha256;
    result.timeline_declares_runtime_identity_metadata = timelineMetadata.declares_runtime_identity_metadata;
    result.timeline_declares_start_banner = timelineMetadata.declares_start_banner;
    result.timeline_start_banner = timelineMetadata.start_banner;
    result.timeline_declares_profile_policy_snapshot = timelineMetadata.declares_profile_policy_snapshot;
    result.timeline_profile_policy_snapshot_hash = timelineMetadata.profile_policy_snapshot_hash;

    if (!isTrustedTaskModeArtifact(resolvedPath)) return stop('EVIDENCE_FILE_MISSING');

    let artifactObject: Record<string, unknown>;
    try {
        artifactObject = JSON.parse(readTaskModeInvocationText(resolvedPath)) as Record<string, unknown>;
    } catch (error: unknown) {
        if (isWindowsAclEvidenceUnavailable(error)) throw error;
        return stop('EVIDENCE_INVALID_JSON');
    }

    result.evidence_hash = fileSha256(resolvedPath);
    applyArtifactIdentity(result, artifactObject);
    applyLegacyTaskModeIdentityBackfill(repoRoot, result);
    const planFailure = applyBoundPlan(result, artifactObject.plan, timelineMetadata.plan_binding);
    if (planFailure) return stop(planFailure);
    applyArtifactScope(result, artifactObject, repoRoot);

    return { evidence: result, resolvedTaskId, validate: true, plannedScopeBinding: timelineMetadata.scope_binding };
}

/** All filesystem-dependent evidence is captured before this pure status derivation. */
function deriveTaskModeEvidence(captured: CapturedTaskModeEvidence): TaskModeEvidenceResult {
    countNextStepWork('derive:task_mode_evidence');
    const result = { ...captured.evidence };
    if (captured.validate) {
        result.evidence_status = resolveTaskModeEvidenceStatus(result, captured.resolvedTaskId, captured.plannedScopeBinding);
    }
    return result;
}

export function collectTaskTimelineEventTypes(timelinePath: string, errors: string[]): Set<string> {
    const eventTypes = new Set<string>();
    const resolvedPath = path.resolve(String(timelinePath || ''));
    return withTaskTimelineFileReadSnapshot(resolvedPath, () => {
        if (!taskTimelineAwareFileExists(resolvedPath)) {
            errors.push(`Task timeline not found: ${normalizePath(resolvedPath)}`);
            return eventTypes;
        }

        for (const timelineEntry of readTaskTimelineJsonlEntries(resolvedPath)) {
            const parsed = timelineEntry.record;
            if (!parsed) {
                errors.push(`Task timeline contains invalid JSON line: ${normalizePath(resolvedPath)}`);
                break;
            }
            try {
                const eventType = String(parsed.event_type || '').trim().toUpperCase();
                if (eventType) {
                    eventTypes.add(eventType);
                }
            } catch {
                errors.push(`Task timeline contains invalid JSON line: ${normalizePath(resolvedPath)}`);
                break;
            }
        }

        return eventTypes;
    });
}
