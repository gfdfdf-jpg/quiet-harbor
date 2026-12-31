import * as fs from 'node:fs';
import * as path from 'node:path';

import { readValidationFile } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { writeContainedFile } from '../../core/contained-filesystem';
import { withLifecycleRuntimeMutationGenerationForPath } from '../../lifecycle/runtime-mutation-generation';
import { joinOrchestratorPath, normalizePath } from '../shared/helpers';
import { withImplementationOwnershipLock } from '../workspace/active-implementation-ownership';
import { resolveTaskModeArtifactPath } from './task-mode-artifact';

/**
 * Where the exact bytes of a task entry are kept beside its artifact, or null for an artifact at a custom path.
 * The copy grants nothing by itself: only a signed TASK_MODE_ENTERED event that records its digest does.
 */
export function taskModeCopyPath(repoRoot: string, taskId: string, artifactPath: string, sha256: string): string | null {
    const canonicalPath = resolveTaskModeArtifactPath(repoRoot, taskId, '');
    return path.relative(canonicalPath, artifactPath) === '' ? canonicalPath.replace(/\.json$/u, `-${sha256}.json`) : null;
}

export interface RestorableTaskMode {
    artifactPath: string;
    sha256: string;
    /** The digest of the bytes the restore replaces; null when the artifact is missing. */
    damagedSha256: string | null;
    bytes: Buffer;
}

/**
 * After these events the latest entry pins nothing any more. TASK_MODE_ENTRY_FAILED invalidates the entry it follows,
 * unless it names a refused attempt: that attempt published nothing, so the earlier entry still stands.
 */
function endsRecordedEntry({ event_type: type, details }: Readonly<Record<string, unknown>>): boolean {
    return type === 'TASK_RESET' || type === 'TASK_DISCARDED'
        || type === 'TASK_MODE_ENTRY_FAILED' && !(isPlainRecord(details) && typeof details.attempt_id === 'string');
}

/** The digest the latest signed entry recorded for its artifact, unless a later event ended that entry. */
function readRecordedTaskModeSha256(repoRoot: string, taskId: string, artifactPath: string): string | null {
    let entry: Readonly<Record<string, unknown>> | null = null;
    const inspection = inspectTaskEventFile(joinOrchestratorPath(repoRoot, `runtime/task-events/${taskId}.jsonl`), taskId, {
        onIntegrityEvent: event => {
            if (event.event_type === 'TASK_MODE_ENTERED') entry = event;
            else if (endsRecordedEntry(event)) entry = null;
        }
    });
    const latest = entry as Readonly<Record<string, unknown>> | null;
    const details = latest?.actor === 'gate' && latest.outcome === 'PASS' && isPlainRecord(latest.details) ? latest.details : null;
    return isAuthenticatedTaskHistoryStatus(inspection.status) && typeof details?.artifact_path === 'string'
        && path.relative(artifactPath, path.resolve(repoRoot, details.artifact_path)) === ''
        && typeof details.artifact_sha256 === 'string' && /^[a-f0-9]{64}$/u.test(details.artifact_sha256)
        ? details.artifact_sha256 : null;
}

/** The recorded entry bytes, when the artifact is lost or differs from them and the kept copy still matches the signed history. */
export function readRestorableTaskMode(repoRoot: string, taskId: string): RestorableTaskMode | null {
    const artifactPath = resolveTaskModeArtifactPath(repoRoot, taskId, '');
    const sha256 = readRecordedTaskModeSha256(repoRoot, taskId, artifactPath);
    const copyPath = sha256 && taskModeCopyPath(repoRoot, taskId, artifactPath, sha256);
    if (!sha256 || !copyPath) return null;
    const read = (file: string) => readValidationFile(repoRoot, normalizePath(path.relative(repoRoot, file)));
    let damagedSha256: string | null = null;
    try {
        damagedSha256 = read(artifactPath).identity.sha256;
    } catch {
        // Missing is recoverable; an unsafe existing path must retain its ordinary refusal.
        if (fs.lstatSync(artifactPath, { throwIfNoEntry: false })) return null;
    }
    if (damagedSha256 === sha256) return null;
    try {
        const copy = read(copyPath);
        return copy.identity.sha256 === sha256 ? { artifactPath, sha256, damagedSha256, bytes: copy.bytes } : null;
    } catch {
        return null;
    }
}

/** Put the recorded bytes back. The lock of task entry keeps a concurrent entry from being mistaken for a damaged one. */
export function restoreTaskMode(
    repoRoot: string, taskId: string, expected: Pick<RestorableTaskMode, 'sha256' | 'damagedSha256'>
): boolean {
    return withImplementationOwnershipLock(repoRoot, () => {
        const current = readRestorableTaskMode(repoRoot, taskId);
        if (current?.sha256 !== expected.sha256 || current.damagedSha256 !== expected.damagedSha256) return false;
        withLifecycleRuntimeMutationGenerationForPath(current.artifactPath, 'review-artifact-write',
            () => writeContainedFile(repoRoot, current.artifactPath, current.bytes));
        return true;
    });
}
