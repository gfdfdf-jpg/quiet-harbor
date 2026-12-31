import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomically } from '../../../../core/filesystem';
import { withFilesystemLock } from '../../../../gate-runtime/task-events-locking';
import { reconcileTimelineSummaryForTask } from '../../../../gate-runtime/timeline-summary';
import type { CloseoutRecoveryEventSignature } from '../../../../gates/completion/completion-linkage-recovery';
import {
    buildSnapshotRestoredContent,
    captureFileSnapshot,
    getAppendedRawLinesSinceSnapshot,
    readCurrentSnapshotContent,
    restoreFileSnapshot,
    type FileSnapshot
} from './completion-file-snapshots';

export type RollbackEventSignature = CloseoutRecoveryEventSignature;

interface AggregateRollbackOptions {
    taskId: string;
    aggregateSnapshot: FileSnapshot;
}

interface TaskEventRollbackOptions {
    taskEventsRoot: string;
    taskId: string;
    timelineSnapshot: FileSnapshot;
    aggregateSnapshot: FileSnapshot;
    expectedRollbackEventSequences: RollbackEventSignature[][];
}

interface TaskEventRollbackResult {
    errors: string[];
    timeline_restored: boolean;
    aggregate_reconciled: boolean;
    summary_reconciled: boolean;
}

interface RollbackEventIdentity {
    task_id: string;
    task_sequence: number;
    event_sha256: string;
}

function rawLineLooksLikeTaskId(rawLine: string, taskId: string): boolean {
    const escapedTaskId = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`"task_id"\\s*:\\s*"${escapedTaskId}"`).test(rawLine);
}

function shouldKeepAppendedAggregateLogLineForTaskIds(rawLine: string, taskIds: ReadonlySet<string>): boolean {
    try {
        const parsed = JSON.parse(rawLine) as Record<string, unknown>;
        return !taskIds.has(String(parsed.task_id || '').trim());
    } catch {
        return ![...taskIds].some((taskId) => rawLineLooksLikeTaskId(rawLine, taskId));
    }
}

function parseRollbackEventIdentity(rawLine: string): RollbackEventIdentity | null {
    try {
        const parsed = JSON.parse(rawLine) as Record<string, unknown>;
        const integrity = parsed.integrity && typeof parsed.integrity === 'object' && !Array.isArray(parsed.integrity)
            ? parsed.integrity as Record<string, unknown>
            : null;
        const taskId = String(parsed.task_id || '').trim();
        const taskSequence = Number(integrity?.task_sequence);
        const eventSha256 = String(integrity?.event_sha256 || '').trim().toLowerCase();
        if (!taskId || !Number.isSafeInteger(taskSequence) || taskSequence < 1 || !/^[a-f0-9]{64}$/u.test(eventSha256)) {
            return null;
        }
        return {
            task_id: taskId,
            task_sequence: taskSequence,
            event_sha256: eventSha256
        };
    } catch {
        return null;
    }
}

function getRollbackEventIdentityKey(identity: RollbackEventIdentity): string {
    return `${identity.task_id}\u0000${identity.task_sequence}\u0000${identity.event_sha256}`;
}

function getTransactionOwnedRollbackEventIdentities(rawLines: readonly string[]): RollbackEventIdentity[] {
    const identities = rawLines.map((line) => parseRollbackEventIdentity(line));
    if (identities.some((identity) => identity == null)) {
        throw new Error('transaction-owned task-event suffix is missing valid integrity identity');
    }
    return identities as RollbackEventIdentity[];
}

function rollbackAggregateTransactionEventsAfterRewriteUnsafe(options: {
    aggregateSnapshot: FileSnapshot;
    transactionEventIdentities: readonly RollbackEventIdentity[];
}): void {
    if (options.transactionEventIdentities.length === 0) {
        return;
    }
    const aggregatePath = options.aggregateSnapshot.path;
    const currentContent = readCurrentSnapshotContent(options.aggregateSnapshot);
    const transactionIdentityKeys = new Set(
        options.transactionEventIdentities.map((identity) => getRollbackEventIdentityKey(identity))
    );
    let removedCount = 0;
    const keptLines = currentContent
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .filter((line) => {
            const identity = parseRollbackEventIdentity(line);
            if (!identity || !transactionIdentityKeys.has(getRollbackEventIdentityKey(identity))) {
                return true;
            }
            removedCount += 1;
            return false;
        });
    if (removedCount === 0) {
        return;
    }
    const restoredContent = keptLines.length > 0 ? `${keptLines.join('\n')}\n` : '';
    if (!options.aggregateSnapshot.existed && restoredContent.length === 0) {
        fs.rmSync(aggregatePath, { force: true });
        return;
    }
    writeFileAtomically(aggregatePath, restoredContent, { encoding: 'utf8' });
}

export function rollbackAggregateTaskEntriesForTaskIdsUnsafe(options: {
    taskIds: readonly string[];
    aggregateSnapshot: FileSnapshot;
    transactionEventIdentities?: readonly RollbackEventIdentity[];
}): void {
    const taskIds = new Set(options.taskIds);
    const aggregatePath = options.aggregateSnapshot.path;
    const baselineContent = options.aggregateSnapshot.existed ? (options.aggregateSnapshot.content || '') : '';
    const currentContent = readCurrentSnapshotContent(options.aggregateSnapshot);
    if (!currentContent.startsWith(baselineContent) && options.transactionEventIdentities) {
        rollbackAggregateTransactionEventsAfterRewriteUnsafe({
            aggregateSnapshot: options.aggregateSnapshot,
            transactionEventIdentities: options.transactionEventIdentities
        });
        return;
    }
    const appendedTailLines = getAppendedRawLinesSinceSnapshot(options.aggregateSnapshot)
        .filter((line) => shouldKeepAppendedAggregateLogLineForTaskIds(line, taskIds));
    const restoredContent = buildSnapshotRestoredContent(options.aggregateSnapshot, appendedTailLines);
    if (!options.aggregateSnapshot.existed && restoredContent.length === 0) {
        if (fs.existsSync(aggregatePath)) {
            fs.rmSync(aggregatePath, { force: true });
        }
        return;
    }
    writeFileAtomically(aggregatePath, restoredContent, { encoding: 'utf8' });
}

function rollbackAggregateTaskEntriesUnsafe(
    options: AggregateRollbackOptions,
    transactionEventIdentities: readonly RollbackEventIdentity[]
): void {
    rollbackAggregateTaskEntriesForTaskIdsUnsafe({
        taskIds: [options.taskId],
        aggregateSnapshot: options.aggregateSnapshot,
        transactionEventIdentities
    });
}

function normalizeRollbackDetailValue(value: unknown): string {
    if (value == null) {
        return '';
    }
    return String(value).trim();
}

export function buildRollbackEventSignature(
    eventType: string,
    detailSubset: Record<string, unknown> = {}
): RollbackEventSignature {
    const normalizedDetailSubset: Record<string, string> = {};
    for (const [key, value] of Object.entries(detailSubset)) {
        normalizedDetailSubset[key] = normalizeRollbackDetailValue(value);
    }
    return {
        event_type: String(eventType || '').trim().toUpperCase(),
        detail_subset: normalizedDetailSubset
    };
}

function getRollbackEventSignatures(rawLines: readonly string[]): RollbackEventSignature[] {
    const eventSignatures: RollbackEventSignature[] = [];
    for (const rawLine of rawLines) {
        try {
            const parsed = JSON.parse(rawLine) as Record<string, unknown>;
            const details = parsed.details && typeof parsed.details === 'object' && !Array.isArray(parsed.details)
                ? parsed.details as Record<string, unknown>
                : {};
            const normalizedDetails: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(details)) {
                normalizedDetails[key] = value;
            }
            eventSignatures.push(buildRollbackEventSignature(
                String(parsed.event_type || ''),
                normalizedDetails
            ));
        } catch {
            eventSignatures.push(buildRollbackEventSignature('<UNPARSEABLE>'));
        }
    }
    return eventSignatures;
}

function formatRollbackEventSignature(signature: RollbackEventSignature): string {
    const detailEntries = Object.entries(signature.detail_subset);
    if (detailEntries.length === 0) {
        return signature.event_type || '<UNKNOWN>';
    }
    return `${signature.event_type}(${detailEntries.map(([key, value]) => `${key}=${value}`).join(', ')})`;
}

function formatAllowedRollbackEventSequences(sequences: readonly RollbackEventSignature[][]): string {
    return sequences
        .map((sequence) => sequence.length === 0 ? '<none>' : sequence.map((signature) => formatRollbackEventSignature(signature)).join(' -> '))
        .join(' | ');
}

function rollbackEventSignatureMatches(actual: RollbackEventSignature, expected: RollbackEventSignature): boolean {
    if (actual.event_type !== expected.event_type) {
        return false;
    }
    return Object.entries(expected.detail_subset).every(([key, value]) => (
        normalizeRollbackDetailValue(actual.detail_subset[key]) === value
    ));
}

function assertNoUnexpectedSameTaskAppend(options: TaskEventRollbackOptions): string[] {
    const appendedRawLines = getAppendedRawLinesSinceSnapshot(options.timelineSnapshot);
    const appendedEventSignatures = getRollbackEventSignatures(appendedRawLines);
    const allowedSequences = options.expectedRollbackEventSequences;
    const rollbackTailIsAllowed = allowedSequences.some((sequence) => (
        sequence.length === appendedEventSignatures.length
        && sequence.every((signature, index) => rollbackEventSignatureMatches(appendedEventSignatures[index], signature))
    ));
    if (!rollbackTailIsAllowed) {
        throw new Error(
            `same-task concurrent append detected before rollback: appended_events=${appendedEventSignatures.map((signature) => formatRollbackEventSignature(signature)).join(' -> ') || '<none>'}; `
            + `allowed_sequences=${formatAllowedRollbackEventSequences(allowedSequences)}`
        );
    }
    return appendedRawLines;
}

export function rollbackTaskEventArtifacts(options: TaskEventRollbackOptions): TaskEventRollbackResult {
    const rollbackResult: TaskEventRollbackResult = {
        errors: [],
        timeline_restored: false,
        aggregate_reconciled: false,
        summary_reconciled: false
    };
    const taskLockPath = path.join(options.taskEventsRoot, `.${options.taskId}.lock`);
    const aggregateLockPath = path.join(options.taskEventsRoot, '.all-tasks.lock');
    try {
        withFilesystemLock(taskLockPath, {}, () => {
            const appendedRawLines = assertNoUnexpectedSameTaskAppend(options);
            const transactionEventIdentities = getTransactionOwnedRollbackEventIdentities(appendedRawLines);
            restoreFileSnapshot(options.timelineSnapshot);
            rollbackResult.timeline_restored = true;
            // Global lock order: nested completion rollback always acquires task before aggregate.
            withFilesystemLock(aggregateLockPath, {}, () => {
                rollbackAggregateTaskEntriesUnsafe({
                    taskId: options.taskId,
                    aggregateSnapshot: options.aggregateSnapshot
                }, transactionEventIdentities);
            });
            rollbackResult.aggregate_reconciled = true;
            reconcileTimelineSummaryForTask(options.taskEventsRoot, options.taskId, undefined, { recoverMalformedIndex: true });
            rollbackResult.summary_reconciled = true;
        });
    } catch (rollbackError: unknown) {
        rollbackResult.errors.push(
            `task-event rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`
        );
    }
    return rollbackResult;
}

/** Restore only the matching append, preserving concurrent aggregate events from other tasks. */
export function prepareTaskEventAppendRollback(eventsRoot: string, taskId: string, eventType: string, details: Record<string, unknown>) {
    const timelineSnapshot = captureFileSnapshot(path.join(eventsRoot, taskId + '.jsonl'));
    const aggregateSnapshot = captureFileSnapshot(path.join(eventsRoot, 'all-tasks.jsonl'));
    const signature = buildRollbackEventSignature(eventType, details);
    return {
        signature,
        restore() {
            if (readCurrentSnapshotContent(timelineSnapshot) === (timelineSnapshot.content || '')) return;
            const result = rollbackTaskEventArtifacts({ taskEventsRoot: eventsRoot, taskId, timelineSnapshot, aggregateSnapshot,
                expectedRollbackEventSequences: [[signature]] });
            if (result.errors.length) throw new Error(result.errors.join(' '));
        }
    };
}
