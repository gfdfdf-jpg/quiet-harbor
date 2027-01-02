import * as fs from 'node:fs';
import * as path from 'node:path';

import { endsProtectedTaskContinuation, PROTECTED_TASK_CONTINUATION_END_TYPES } from '../../core/auth/protected-task-continuation';
import { isTaskQueueActiveStatus } from '../../core/active-task-state';
import { readTaskQueueStatusToken } from '../../core/task-queue/task-queue-status';
import { isPlainRecord } from '../../core/records';
import { readTaskQueueEntries, type TaskQueueEntry } from '../../core/task-queue-read';
import { parseOperatorConfirmationYes, validateFreshOperatorConfirmation } from '../../core/operator-confirmation';
import { inspectTaskEventFile, readTaskTimelineJsonlEntries } from '../../gate-runtime/task-events';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { verifiedEventPosition } from '../../gate-runtime/timeline/task-verified-event-index';
import { acquireFilesystemLock, releaseFilesystemLock, type LockHandle } from '../../gate-runtime/task-events-locking';
import { isPathRealpathInsideRoot, joinOrchestratorPath } from '../shared/helpers';
import { getNoOpEvidence, getCurrentNoOpEventSha256 } from '../task-mode/no-op';
import type { DirtyWorkspaceBaseline } from './dirty-worktree-protection';
import { findFilesOfFinishedTasks } from './finished-task-files';
import { describeFileOrder, orderFileWaits, rememberFileWait } from './task-file-wait';
import {
    findScopeOverlap,
    listDeclaredPaths,
    readEarlierClaimTimes,
    readImplementationTaskMode,
    readNeighbourTaskMode,
    readTaskFileClaims
} from './task-file-claims';
import { findOwnersOfFiles, findUnfinishedTaskConflicts, ownerAwaitingScope, waitForScopeMessage, type UnfinishedTaskConflict } from './unfinished-task-files';

export { readImplementationTaskMode } from './task-file-claims';

export interface ActiveTaskApproval {
    operator_confirmed_at_utc: string;
    owners: Record<string, string>;
    /** Files of the owners that this task works on as well, by owner. They need a new approval when that owner enters again. */
    shared_files?: Record<string, string[]>;
}

/**
 * Written at entry when the files of the unfinished tasks were separate. It says what Garda decided by itself and is no
 * permission: later gates compare the files again.
 */
export interface SeparateFilesStart {
    basis: 'automatic_separate_files';
    operator_confirmed: false;
    /** The task-mode hash of every unfinished task; null when its entry evidence could not be read. */
    unfinished_tasks: Record<string, string | null>;
    /** Those that name no files or whose entry cannot be read. */
    unknown_scope: string[];
}

/** What an entry beside unfinished tasks rests on: the operator's approval, separate files, or both for different tasks. */
export interface UnfinishedTasksEntry {
    approval: ActiveTaskApproval | null;
    separateFiles: SeparateFilesStart | null;
    /** When this task first declared the files it declares again; between two tasks the earlier claim counts. */
    claimedSince: Record<string, string>;
}

const ACTIVE_TASK_APPROVAL_END_TYPES = [...PROTECTED_TASK_CONTINUATION_END_TYPES, 'COMPLETION_GATE_PASSED'];

function endsActiveTaskApproval(event: Readonly<Record<string, unknown>>): boolean {
    return event.event_type === 'COMPLETION_GATE_PASSED'
        || endsProtectedTaskContinuation(String(event.event_type), event.details);
}

/** The details of the entry an active task still runs on; null once it ended, or when its evidence or history is damaged. */
function readRunningEntry(repoRoot: string, taskId: string, artifactPath = '',
    entries: ReadonlyMap<string, TaskQueueEntry> = readTaskQueueEntries(repoRoot)): Record<string, unknown> | null {
    if (!isTaskQueueActiveStatus(entries.get(taskId)?.status ?? null)) return null;
    const mode = readImplementationTaskMode(repoRoot, taskId, artifactPath);
    if (mode.evidence_status !== 'PASS' || !mode.evidence_hash) return null;
    const timelinePath = joinOrchestratorPath(repoRoot, `runtime/task-events/${taskId}.jsonl`);
    const inspection = inspectTaskEventFile(timelinePath, taskId);
    if (inspection.status !== 'PASS' && inspection.status !== 'PASS_WITH_LEGACY_PREFIX') return null;
    const index = readInvocationVerifiedEventIndex(timelinePath, taskId);
    let event: Readonly<Record<string, unknown>> | null | undefined;
    if (index) {
        const entryPosition = index.lastIndexByType.TASK_MODE_ENTERED;
        if (entryPosition === undefined) return null;
        // Use physical journal order, as the legacy scan does, even when timestamps are out of order.
        for (const type of ACTIVE_TASK_APPROVAL_END_TYPES) {
            const candidates = index.byType[type] ?? [];
            for (let i = candidates.length - 1; i >= 0; i--) {
                const candidate = candidates[i];
                if (verifiedEventPosition(candidate)! <= entryPosition) break;
                if (endsActiveTaskApproval(candidate)) return null;
            }
        }
        event = index.events[entryPosition];
    } else {
        const timelineEntries = readTaskTimelineJsonlEntries(timelinePath);
        let eventIndex = timelineEntries.length - 1;
        while (eventIndex >= 0 && timelineEntries[eventIndex].record?.event_type !== 'TASK_MODE_ENTERED') eventIndex--;
        if (timelineEntries.slice(eventIndex + 1).some(entry => entry.record && endsActiveTaskApproval(entry.record))) return null;
        event = timelineEntries[eventIndex]?.record;
    }
    if (!isPlainRecord(event?.details)) return null;
    const details = event.details;
    // A record of the unfinished tasks belongs to exactly one task-mode artifact.
    const records = [details.active_task_approval, details.unfinished_tasks_alongside].filter(isPlainRecord);
    return records.every(record => record.task_mode_sha256 === mode.evidence_hash) ? details : null;
}

function readActiveTaskApproval(details: Record<string, unknown> | null): ActiveTaskApproval | null {
    const approval = details?.active_task_approval as ActiveTaskApproval | null | undefined;
    if (!approval || typeof approval.operator_confirmed_at_utc !== 'string'
        || !Number.isFinite(Date.parse(approval.operator_confirmed_at_utc))
        || !approval.owners || typeof approval.owners !== 'object' || Array.isArray(approval.owners)) return null;
    return { operator_confirmed_at_utc: approval.operator_confirmed_at_utc, owners: approval.owners,
        ...(isPlainRecord(approval.shared_files) ? { shared_files: approval.shared_files } : {}) };
}

function previousApprovalCoversCurrentOwners(
    repoRoot: string, owners: string[], approval: ActiveTaskApproval | null
): approval is ActiveTaskApproval {
    if (!approval) return false;
    return owners.every(owner => {
        const mode = readNeighbourTaskMode(repoRoot, owner);
        return mode.evidence_status === 'PASS' && !!mode.evidence_hash && approval.owners[owner] === mode.evidence_hash;
    });
}

/**
 * Unfinished tasks this one may not simply work beside: their files meet, or its own files are not declared yet. Separate
 * files need no approval, and no stored record is trusted for that: they are compared on every call.
 */
export function findUnapprovedActiveImplementationOwners(
    repoRoot: string, taskId: string, entries?: ReadonlyMap<string, TaskQueueEntry>
): string[] {
    const owners = findOtherActiveImplementationOwners(repoRoot, taskId, entries);
    if (owners.length === 0) return [];
    if (!readRunningEntry(repoRoot, taskId, '', entries)) return owners;
    // A bound classification already identifies this writer. A reservation alone does not.
    if (!readImplementationTaskMode(repoRoot, taskId).planned_changed_files.length) {
        const scope = readTaskFileClaims(repoRoot, taskId);
        if (!scope.claims.some(claim => claim.proven && claim.kind === 'classified')) return owners;
    }
    return findUnfinishedTaskConflicts(repoRoot, taskId, owners, { entered: true }).length === 0 ? [] : owners;
}

/**
 * Changed files that belong to another task and stay out of this one: an unfinished task holds them, or a task that
 * finished meanwhile left them exactly like this. A file this task declared is always its own.
 */
export function findFilesOfOtherTasks(repoRoot: string, taskId: string, changedFiles: readonly string[]): string[] {
    if (!taskId || changedFiles.length === 0) return [];
    const unfinished = findOwnersOfFiles(repoRoot, taskId, findOtherActiveImplementationOwners(repoRoot, taskId), changedFiles);
    const finished = findFilesOfFinishedTasks(repoRoot, taskId, changedFiles.filter(file => !unfinished.has(file)));
    const own = finished.size > 0
        ? findScopeOverlap(repoRoot, [...finished.keys()], readTaskFileClaims(repoRoot, taskId).claims.map(claim => claim.path)) : [];
    return changedFiles.filter(file => unfinished.has(file) || (finished.has(file) && !own.includes(file)));
}

/** Conflicts of the files an entered or a new task wants to declare. */
export function findRequestedFileConflicts(
    repoRoot: string, taskId: string, requestedFiles: readonly string[], entries?: ReadonlyMap<string, TaskQueueEntry>,
    workspace?: DirtyWorkspaceBaseline
): UnfinishedTaskConflict[] {
    if (requestedFiles.length === 0) return [];
    const owners = findOtherActiveImplementationOwners(repoRoot, taskId, entries);
    const entered = owners.length > 0 && !!readRunningEntry(repoRoot, taskId, '', entries);
    return findUnfinishedTaskConflicts(repoRoot, taskId, owners, { entered, requestedFiles, workspace });
}

/** Conflicts of the files an entered task already has: it grew into the files of another one. */
export function findCurrentFileConflicts(
    repoRoot: string, taskId: string, entries?: ReadonlyMap<string, TaskQueueEntry>
): UnfinishedTaskConflict[] {
    return readRunningEntry(repoRoot, taskId, '', entries) ? findUnfinishedTaskConflicts(repoRoot, taskId,
        findOtherActiveImplementationOwners(repoRoot, taskId, entries), { entered: true }) : [];
}

/** A scheduling recommendation never changes ownership or grants a shared-file approval. */
export function resolveFileOrder(
    repoRoot: string, taskId: string, conflicts: readonly UnfinishedTaskConflict[],
    entries: ReadonlyMap<string, TaskQueueEntry> = readTaskQueueEntries(repoRoot)
) {
    return orderFileWaits(repoRoot, taskId, conflicts, entries, id => findCurrentFileConflicts(repoRoot, id, entries));
}

export function findTaskToContinueFirst(
    repoRoot: string, taskId: string, conflicts: readonly UnfinishedTaskConflict[], entries?: ReadonlyMap<string, TaskQueueEntry>
): string | null {
    if (!conflicts.length) return null;
    const order = resolveFileOrder(repoRoot, taskId, conflicts, entries);
    return order.cycle.length ? null : order.first;
}

/** True when the entry gate takes these files with the operator's approval: a file another task planned is never shared. */
export function canOperatorApproveSharedWork(repoRoot: string, owners: readonly string[], plannedFiles: readonly string[]): boolean {
    return plannedFiles.length > 0 && owners.every(owner => {
        const scope = readTaskFileClaims(repoRoot, owner);
        return !!scope.taskModeSha256 && findScopeOverlap(repoRoot, plannedFiles, scope.planned).length === 0;
    });
}

function describeConflicts(conflicts: readonly UnfinishedTaskConflict[]): string {
    return conflicts.map(conflict => `Task scope overlaps unfinished task ${conflict.taskId}: ${conflict.files.join(', ')}.`).join(' ');
}

function activeTaskConfirmationMessage(taskId: string, owners: string[]): string {
    return `Unfinished tasks in this worktree: ${owners.join(', ')}. Work on separate files needs no question: run next-step "${taskId}" `
        + 'for the way on. Only work on files they changed needs approval now. '
        + `Ask the operator to confirm starting ${taskId} while preserving existing changes. `
        + `After approval, re-enter task mode with ${owners.map(owner => `--allow-active-task "${owner}"`).join(' ')} `
        + '--operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>" and an explicit planned file scope. '
        + 'This task-specific approval preserves dirty-workspace protection and is reused by later gates.';
}

export function buildConflictError(
    repoRoot: string, taskId: string, conflicts: readonly UnfinishedTaskConflict[],
    entries: ReadonlyMap<string, TaskQueueEntry> = readTaskQueueEntries(repoRoot)
): Error {
    if (isTaskQueueActiveStatus(entries.get(taskId)?.status ?? null)) rememberFileWait(repoRoot, taskId, conflicts);
    const order = resolveFileOrder(repoRoot, taskId, conflicts, entries);
    const owners = findOtherActiveImplementationOwners(repoRoot, taskId, entries);
    const alternative = canOperatorApproveSharedWork(repoRoot, owners, conflicts.flatMap(c => c.files))
        ? ' Only for intentional concurrent edits to the same files: ' + activeTaskConfirmationMessage(taskId, owners) : '';
    return new Error(`${describeConflicts(conflicts)} ` + describeFileOrder(order)
        + `Or choose disjoint task-owned files. Rerun next-step "${taskId}" after the handoff. No reset is needed.` + alternative);
}

/** Admits an entry whose files are separate without a question and names the way on for any other one. */
function resolveSeparateFilesStart(
    repoRoot: string, taskId: string, owners: string[], files: readonly string[], entries: ReadonlyMap<string, TaskQueueEntry>,
    workspace: DirtyWorkspaceBaseline | undefined
): SeparateFilesStart {
    if (files.length === 0) {
        throw new Error(`task-mode entry refused for ${taskId}: unfinished tasks in this worktree: ${owners.join(', ')}. `
            + `Name the files ${taskId} will change with an explicit --planned-changed-file "<path>" for each one and enter again. `
            + 'When they are separate from the files of the unfinished tasks, no operator confirmation is needed.');
    }
    const conflicts = findRequestedFileConflicts(repoRoot, taskId, files, entries, workspace);
    if (conflicts.length > 0) throw buildConflictError(repoRoot, taskId, conflicts, entries);
    const ownerFiles = owners.map(owner => readTaskFileClaims(repoRoot, owner));
    if (readTaskQueueStatusToken(entries.get(taskId)?.status ?? null) === 'TODO') {
        const pending = ownerAwaitingScope(repoRoot, ownerFiles, workspace);
        if (pending) throw new Error(waitForScopeMessage(pending));
    }
    return {
        basis: 'automatic_separate_files', operator_confirmed: false,
        unfinished_tasks: Object.fromEntries(ownerFiles.map(owner => [owner.taskId, owner.taskModeSha256])),
        unknown_scope: ownerFiles.filter(owner => !owner.taskModeSha256 || !owner.claims.some(claim => claim.kind === 'declared' && !claim.wide)).map(owner => owner.taskId)
    };
}

/** What the approval of this entry shares: the files it already shared, as far as they are still declared, and the new ones. */
function collectSharedFiles(
    repoRoot: string, files: readonly string[], previous: ActiveTaskApproval | null, conflicts: readonly UnfinishedTaskConflict[]
): Record<string, string[]> | null {
    const shared = Object.entries(previous?.shared_files ?? {}).map(([owner, earlier]) =>
        [owner, findScopeOverlap(repoRoot, earlier, files)] as const);
    const byOwner = new Map<string, string[]>();
    for (const [owner, ownerFiles] of [...shared, ...conflicts.map(conflict => [conflict.taskId, conflict.files] as const)]) {
        if (ownerFiles.length > 0) byOwner.set(owner, [...new Set([...byOwner.get(owner) ?? [], ...ownerFiles])].sort());
    }
    return byOwner.size > 0 ? Object.fromEntries(byOwner) : null;
}

/** An entry that asks nothing repeats what the operator let this task share, for every owner that has not entered again. */
function keepSharedFiles(
    repoRoot: string, owners: readonly string[], files: readonly string[], previous: ActiveTaskApproval | null
): ActiveTaskApproval | null {
    const approved = previous ? owners.filter(owner => previousApprovalCoversCurrentOwners(repoRoot, [owner], previous)) : [];
    const shared = Object.entries(collectSharedFiles(repoRoot, files, previous, []) ?? {}).filter(([owner]) => approved.includes(owner));
    return previous && shared.length > 0 ? {
        operator_confirmed_at_utc: previous.operator_confirmed_at_utc,
        owners: Object.fromEntries(shared.map(([owner]) => [owner, previous.owners[owner]])),
        shared_files: Object.fromEntries(shared)
    } : null;
}

export function resolveActiveTaskEntryApproval(input: {
    repoRoot: string;
    taskId: string;
    artifactPath: string;
    entries: ReadonlyMap<string, TaskQueueEntry>;
    allowedActiveTasks?: unknown;
    operatorConfirmed?: unknown;
    operatorConfirmedAtUtc?: unknown;
    plannedChangedFiles: string[];
    /** Files the attached plan names; the task owns them as well. */
    planScopeFiles?: readonly string[];
    /** The workspace the entry has captured. */
    workspace?: DirtyWorkspaceBaseline;
}): UnfinishedTasksEntry | null {
    const owners = findOtherActiveImplementationOwners(input.repoRoot, input.taskId, input.entries);
    if (owners.length === 0) return null;
    const files = input.plannedChangedFiles.length === 0 ? [] : listDeclaredPaths(input.plannedChangedFiles, input.planScopeFiles);
    const claimedSince = readEarlierClaimTimes(input.repoRoot, input.taskId, 'declared', files);
    // Re-entry of the same task (for example restart-coherent-cycle after a
    // review fix added files) keeps the operator's grant while every current
    // owner was approved with unchanged task-mode evidence. The new scope is
    // still checked for overlap below; a new or restarted owner needs fresh consent.
    const previous = readActiveTaskApproval(readRunningEntry(input.repoRoot, input.taskId, input.artifactPath, input.entries));
    const reusableApproval = previousApprovalCoversCurrentOwners(input.repoRoot, owners, previous) ? previous : null;
    if (input.allowedActiveTasks === undefined && !reusableApproval) {
        return { approval: keepSharedFiles(input.repoRoot, owners, files, previous), claimedSince,
            separateFiles: resolveSeparateFilesStart(input.repoRoot, input.taskId, owners, files, input.entries, input.workspace) };
    }
    const requested = Array.isArray(input.allowedActiveTasks)
        ? [...new Set(input.allowedActiveTasks.map(value => String(value).trim()))].sort()
        : reusableApproval ? owners : [];
    if (JSON.stringify(requested) !== JSON.stringify(owners)) {
        throw new Error(`task-mode entry refused for ${input.taskId}: ` + activeTaskConfirmationMessage(input.taskId, owners));
    }
    const confirmationSupplied = input.allowedActiveTasks !== undefined
        || String(input.operatorConfirmed ?? '').trim() !== ''
        || String(input.operatorConfirmedAtUtc ?? '').trim() !== '';
    const receiver = reusableApproval ? readImplementationTaskMode(input.repoRoot, input.taskId, input.artifactPath) : null;
    const baselineFiles = receiver?.dirty_workspace_baseline?.changed_files || [];
    const newlyClaimedBaseline = receiver && findScopeOverlap(input.repoRoot, baselineFiles, input.plannedChangedFiles)
        .some(file => findScopeOverlap(input.repoRoot, [file], receiver.planned_changed_files).length === 0);
    const conflicts = findRequestedFileConflicts(input.repoRoot, input.taskId, files, input.entries, input.workspace);
    // An approval given earlier does not cover files that were not in conflict then.
    if (!confirmationSupplied && conflicts.length > 0) {
        throw buildConflictError(input.repoRoot, input.taskId, conflicts, input.entries);
    }
    const reuseConsent = !!reusableApproval && !confirmationSupplied && !newlyClaimedBaseline;
    if (!reuseConsent) {
        validateFreshOperatorConfirmation({
            actionLabel: 'Starting work alongside unfinished tasks',
            confirmed: parseOperatorConfirmationYes(input.operatorConfirmed),
            confirmedAtUtc: String(input.operatorConfirmedAtUtc || '').trim(),
            requireConfirmedAtUtc: true,
            instruction: activeTaskConfirmationMessage(input.taskId, owners)
        });
    }
    if (input.plannedChangedFiles.length === 0) {
        throw new Error('Working alongside unfinished tasks requires an explicit --planned-changed-file scope.');
    }
    const ownerHashes = owners.map(owner => {
        const scope = readTaskFileClaims(input.repoRoot, owner);
        if (!scope.taskModeSha256) {
            throw new Error(`Cannot approve unfinished task ${owner}: its task-mode evidence is invalid.`);
        }
        const overlappingFiles = findScopeOverlap(input.repoRoot, input.plannedChangedFiles, scope.planned);
        if (overlappingFiles.length > 0) {
            throw new Error(`Task scope overlaps unfinished task ${owner}: ${overlappingFiles.join(', ')}. Choose disjoint task-owned files.`);
        }
        return [owner, scope.taskModeSha256];
    });
    const confirmedAtUtc = reuseConsent && reusableApproval
        ? reusableApproval.operator_confirmed_at_utc
        : String(input.operatorConfirmedAtUtc).trim();
    const sharedFiles = collectSharedFiles(input.repoRoot, files, previous, conflicts);
    return { claimedSince, separateFiles: null, approval: { operator_confirmed_at_utc: confirmedAtUtc,
        owners: Object.fromEntries(ownerHashes), ...(sharedFiles ? { shared_files: sharedFiles } : {}) } };
}

export function withImplementationOwnershipLock<T>(repoRoot: string, operation: (lock: LockHandle) => T): T {
    const lockPath = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-queue-locks', 'active-implementation.lock'));
    if (!isPathRealpathInsideRoot(lockPath, repoRoot, { allowMissing: true })) {
        throw new Error('Implementation ownership lock must remain inside the worktree.');
    }
    const { handle } = acquireFilesystemLock(lockPath, {
        ownerLabel: 'active-implementation-owner',
        requireKnownDeadOwner: true,
        allowForeignHostStaleRecovery: false
    });
    try {
        return operation(handle);
    } finally {
        releaseFilesystemLock(handle);
    }
}

/** An active queue row owns implementation only after it has entered task mode. */
export function findOtherActiveImplementationOwners(
    repoRoot: string,
    taskId: string,
    entries: ReadonlyMap<string, TaskQueueEntry> = readTaskQueueEntries(repoRoot)
): string[] {
    const owners: string[] = [];
    for (const entry of entries.values()) {
        if (entry.taskId === taskId || !isTaskQueueActiveStatus(entry.status)) {
            continue;
        }
        const taskMode = readNeighbourTaskMode(repoRoot, entry.taskId);
        if (
            taskMode.evidence_status === 'EVIDENCE_FILE_MISSING'
            && !taskMode.timeline_artifact_path
            && (!taskMode.evidence_path || !fs.existsSync(taskMode.evidence_path))
        ) {
            // Queue-only rows have no implementation claim (for example, a waiting parent).
            continue;
        }
        if (taskMode.evidence_status === 'PASS') {
            const noOp = getNoOpEvidence(repoRoot, entry.taskId);
            if (getCurrentNoOpEventSha256(repoRoot, entry.taskId, noOp)) {
                continue;
            }
        }
        owners.push(entry.taskId);
    }
    return owners.sort();
}

export function assertSingleActiveImplementationOwner(
    repoRoot: string,
    taskId: string,
    gate: 'task-mode entry' | 'compile gate',
    entries?: ReadonlyMap<string, TaskQueueEntry>
): void {
    const owners = findUnapprovedActiveImplementationOwners(repoRoot, taskId, entries);
    if (owners.length > 0) {
        throw new Error(
            [`${gate} refused for ${taskId}:`, describeConflicts(findCurrentFileConflicts(repoRoot, taskId, entries)),
                activeTaskConfirmationMessage(taskId, owners)].filter(Boolean).join(' ')
        );
    }
}
