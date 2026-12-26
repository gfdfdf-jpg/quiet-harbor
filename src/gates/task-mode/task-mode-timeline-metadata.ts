import * as path from 'node:path';
import { cloneFrozenJson } from '../../core/immutable-json';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead } from '../../core/invocation-read-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { normalizeOrchestratorStartBanner } from '../../core/orchestrator-start-banner';
import {
    readTaskTimelineJsonlEntries,
    taskTimelineAwareFileExists,
    withTaskTimelineReadSnapshot
} from '../../gate-runtime/task-events';
import { readTaskTimelineValidationQuery } from '../../gate-runtime/timeline/task-events-integrity';
import { joinOrchestratorPath, normalizePath } from '../shared/helpers';
import { declaresRuntimeIdentityMetadata, type TaskModePlanBinding } from './task-mode-evidence-projection';
import { resolveTaskModeInvocationPath, taskModeInvocationRepoKey } from './task-mode-invocation-observation';

export function getTaskTimelinePath(repoRoot: string, taskId: string): string {
    return resolveTaskModeInvocationPath(JSON.stringify(['timeline', taskModeInvocationRepoKey(repoRoot), taskId]),
        () => joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`)));
}

export interface TaskModeTimelineMetadata {
    artifact_path: string | null;
    artifact_sha256: string | null;
    declares_runtime_identity_metadata: boolean;
    declares_start_banner: boolean;
    start_banner: string | null;
    declares_profile_policy_snapshot: boolean;
    profile_policy_snapshot_hash: string | null;
    plan_binding: TaskModePlanBinding | null;
    cycle_key: string;
    scope_binding: unknown;
}

function missingTaskModeTimelineMetadata(): TaskModeTimelineMetadata {
    return {
        artifact_path: null, artifact_sha256: null,
        cycle_key: 'missing',
        declares_runtime_identity_metadata: false,
        declares_start_banner: false,
        start_banner: null,
        declares_profile_policy_snapshot: false,
        profile_policy_snapshot_hash: null,
        plan_binding: null, scope_binding: undefined
    };
}

export function projectTaskModeTimelineMetadata(
    parsed: Readonly<Record<string, unknown>>, index: number, authenticated = false
): TaskModeTimelineMetadata | null {
    try {
        if (String(parsed.event_type || '').trim().toUpperCase() !== 'TASK_MODE_ENTERED') {
            return null;
        }
        const details = parsed.details && typeof parsed.details === 'object' && !Array.isArray(parsed.details)
            ? parsed.details as Record<string, unknown>
            : null;
        const artifactPath = String(details?.artifact_path || details?.artifactPath || '').trim();
        const declaresStartBanner = Object.prototype.hasOwnProperty.call(details || {}, 'start_banner');
        const profilePolicySnapshotHash = String(details?.profile_policy_snapshot_hash || '').trim().toLowerCase();
        const validProfilePolicySnapshotHash = /^[a-f0-9]{64}$/u.test(profilePolicySnapshotHash)
            ? profilePolicySnapshotHash
            : null;
        const planRequiresValidation = details?.plan_has_required_validation_commands;
        return {
            artifact_path: artifactPath ? normalizePath(artifactPath) : null,
            artifact_sha256: typeof details?.artifact_sha256 === 'string' ? details.artifact_sha256 : null,
            cycle_key: JSON.stringify([index, parsed.integrity]),
            scope_binding: details?.planned_source_visibility_sha256,
            declares_runtime_identity_metadata: declaresRuntimeIdentityMetadata(details || {}),
            declares_start_banner: declaresStartBanner,
            start_banner: normalizeOrchestratorStartBanner(details?.start_banner),
            declares_profile_policy_snapshot: details?.profile_policy_snapshot_required === true
                || validProfilePolicySnapshotHash !== null,
            profile_policy_snapshot_hash: validProfilePolicySnapshotHash,
            plan_binding: ['plan_guided', 'plan_path', 'plan_sha256'].some(key => (
                Object.prototype.hasOwnProperty.call(details || {}, key)
            )) ? {
                guided: details?.plan_guided, path: details?.plan_path, sha256: details?.plan_sha256,
                ...(authenticated && parsed.integrity && parsed.actor === 'gate' && parsed.outcome === 'PASS'
                    && typeof planRequiresValidation === 'boolean'
                    ? { has_required_validation_commands: planRequiresValidation } : {})
            } : null
        };
    } catch {
        return null;
    }
}

const TASK_MODE_TIMELINE_METADATA = createInvocationReadMemoKey<TaskModeTimelineMetadata>('task-mode-timeline-metadata');

export function getLatestTaskModeTimelineMetadata(repoRoot: string, taskId: string): TaskModeTimelineMetadata {
    return memoizeInvocationRead(TASK_MODE_TIMELINE_METADATA, JSON.stringify([taskModeInvocationRepoKey(repoRoot), taskId]),
        () => {
            const metadata = captureLatestTaskModeTimelineMetadata(repoRoot, taskId);
            return isInvocationReadObservationActive() ? cloneFrozenJson(metadata) : metadata;
        }).value;
}

function captureLatestTaskModeTimelineMetadata(repoRoot: string, taskId: string): TaskModeTimelineMetadata {
    const timelinePath = getTaskTimelinePath(repoRoot, taskId);
    return withTaskTimelineReadSnapshot(path.dirname(timelinePath), taskId, () => {
        if (!taskTimelineAwareFileExists(timelinePath)) return missingTaskModeTimelineMetadata();

        // Standalone task-mode keeps its original permissive legacy reader.
        // Only an observed command such as next-step can reuse this already-authenticated projection.
        const projection = isInvocationReadObservationActive() ? readTaskTimelineValidationQuery(timelinePath, taskId) : null;
        // Authenticated absence is a result too. A cold startup must not scan the
        // same verified history again just because no task entry exists yet.
        if (projection && !projection.query.taskModeNormalizationFailed && !projection.query.latestTaskMode) {
            return missingTaskModeTimelineMetadata();
        }
        if (projection && !projection.query.taskModeNormalizationFailed && projection.query.latestTaskMode) {
            const latest = projection.query.latestTaskMode;
            const metadata = projectTaskModeTimelineMetadata(latest.event, latest.ordinal, true);
            if (metadata) return metadata;
        }
        const entries = readTaskTimelineJsonlEntries(timelinePath);
        for (let index = entries.length - 1; index >= 0; index -= 1) {
            countNextStepWork('visit:task_mode_timeline_event');
            const parsed = entries[index].record;
            if (!parsed) {
                continue;
            }
            const metadata = projectTaskModeTimelineMetadata(parsed, index);
            if (!metadata) continue;
            const details = parsed.details as Readonly<Record<string, unknown>> | undefined;
            if (!projection && typeof details?.plan_has_required_validation_commands === 'boolean') {
                // Preserve legacy reads, but never let unverified entry text establish an opt-out.
                const verified = readTaskTimelineValidationQuery(timelinePath, taskId, true)?.query;
                const latest = verified?.latestTaskMode;
                if (latest?.ordinal === index && !verified?.taskModeNormalizationFailed) {
                    return projectTaskModeTimelineMetadata(latest.event, index, true) ?? metadata;
                }
            }
            return metadata;
        }

        return missingTaskModeTimelineMetadata();
    });
}
