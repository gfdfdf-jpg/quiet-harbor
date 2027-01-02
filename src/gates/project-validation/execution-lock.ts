import * as os from 'node:os';
import * as path from 'node:path';
import { assertExistingPathIdentity, bindContainedDestination } from '../../core/contained-filesystem';
import { readValidationFile } from '../../core/project-validation-identity';
import { isPlainRecord } from '../../core/records';
import { inspectFilesystemLock } from '../../gate-runtime/timeline/task-events-locking';
import { isCurrentHostOwner, isProcessLikelyAlive } from '../../gate-runtime/timeline/task-events-locking-metadata';
import { validationPaths } from './authority';
import { writeValidationFact, type readValidationEvents } from './attempt-evidence';

type ValidationEvents = ReturnType<typeof readValidationEvents>;

/** A project check that outlived the Garda process that started it. */
export interface RunningValidationCheck { attemptId: string; pid: number; deadlineUtc: string }

function executionLockPath(repoRoot: string, taskId: string): string {
    return path.join(repoRoot, validationPaths(repoRoot, taskId).attempts, '.execution.lock');
}

/** The lock of a killed owner is replaced on acquisition, so only its directory keeps one identity across the wait. */
export function bindValidationExecutionLock(repoRoot: string, taskId: string): { path: string; assertCurrent: () => void } {
    const lock = bindContainedDestination(repoRoot, executionLockPath(repoRoot, taskId));
    const directory = bindContainedDestination(repoRoot, path.dirname(lock.path));
    return { path: lock.path, assertCurrent: () => {
        assertExistingPathIdentity(directory);
        bindContainedDestination(repoRoot, lock.path);
    } };
}

/** False unless the lock is free or its owner is a dead process of this computer. */
export function isValidationLockOwnerGone(repoRoot: string, taskId: string): boolean {
    const lock = inspectFilesystemLock(executionLockPath(repoRoot, taskId));
    return !lock.exists || lock.metadata.metadata_status === 'ok' && lock.metadata.pid !== null
        && lock.ownerHostMatchesCurrent === true && lock.ownerAlive === false;
}

/** The deadline is when the recipe timeout would have ended the check: a later process with its number may be another program. */
export function recordValidationCheckProcess(repoRoot: string, attemptDirectory: string, pid: number | null, timeoutMs: number): void {
    if (pid) writeValidationFact(repoRoot, `${attemptDirectory}/process.json`, JSON.stringify({ schema_version: 1, pid,
        hostname: os.hostname(), deadline_utc: new Date(Date.now() + timeoutMs).toISOString() }));
}

/** The check process of the latest unfinished attempt while it runs on this computer within its recipe timeout. */
export function findRunningValidationCheck(repoRoot: string, taskId: string, events: ValidationEvents): RunningValidationCheck | null {
    const attemptId = events.filter(event => event.event_type === 'PROJECT_VALIDATION_STARTED').at(-1)?.details?.attempt_id;
    if (typeof attemptId !== 'string' || events.some(event => event.event_type === 'PROJECT_VALIDATION_COMPLETED'
        && event.details?.attempt_id === attemptId)) return null;
    try {
        const recorded: unknown = JSON.parse(readValidationFile(repoRoot,
            `${validationPaths(repoRoot, taskId).attempts}/${attemptId}/process.json`).bytes.toString('utf8'));
        if (!isPlainRecord(recorded) || typeof recorded.pid !== 'number' || typeof recorded.hostname !== 'string'
            || isCurrentHostOwner(recorded.hostname) !== true) return null;
        const deadlineUtc = String(recorded.deadline_utc);
        return Date.now() < Date.parse(deadlineUtc) && isProcessLikelyAlive(recorded.pid) === true
            ? { attemptId, pid: recorded.pid, deadlineUtc } : null;
    } catch { return null; }
}

export function describeRunningValidationCheck(check: RunningValidationCheck): string {
    return `The Garda process that ran attempt "${check.attemptId}" ended, but its check process ${check.pid} is still running `
        + `and may still write reports. No second run starts until it ends or its time limit passes at ${check.deadlineUtc}.`;
}
