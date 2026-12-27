import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { bindContainedDestination } from '../../../../core/contained-filesystem';
import { resolveTaskResetAvailability } from '../../../../core/task-reset-availability';
import {
    prepareTaskResetOneActionAuthority, withTaskResetMutationLock, withTaskResetOneActionAuthority,
    type TaskResetAuthorityAction
} from '../../../../core/task-reset-one-action-authority';
import { assertValidTaskId } from '../../../../gate-runtime/task-events';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { executeTaskReset } from './task-reset-execution';
import {
    assertTaskExistsInTaskMd,
    resolveTaskResetScope,
    type TaskResetArtifact,
    type TaskResetScope,
    type TaskResetTargetStatus
} from './task-reset-scope';
import { fingerprintTaskResetScope } from './task-reset-scope-fingerprint';

export { resolveTaskResetScope } from './task-reset-scope';
export type { TaskResetArtifact, TaskResetScope, TaskResetTargetStatus } from './task-reset-scope';

export type TaskResetOutcome =
    | 'RESET_COMPLETE'
    | 'RESET_INCOMPLETE'
    | 'ONE_ACTION_AUTHORITY_PREPARED'
    | 'ALREADY_RESET'
    | 'TARGET_STATUS_REQUIRED'
    | 'CONFIRMATION_REQUIRED'
    | 'TASK_RESET_DISABLED'
    | 'DRY_RUN';

export interface TaskResetCommandResult {
    outcome: TaskResetOutcome;
    taskId: string;
    previousStatus: string | null;
    targetStatus: TaskResetTargetStatus | null;
    dryRun: boolean;
    artifacts: TaskResetArtifact[];
    aggregateLinesRemoved: number;
    resetReportPath: string | null;
    statusSyncOutcome: string | null;
    outputLines: string[];
    exitCode: number;
    oneActionAuthority?: string;
}

export interface RunTaskResetOptions {
    taskId?: unknown;
    dryRun?: boolean;
    confirm?: boolean;
    toStatus?: unknown;
    reopen?: boolean;
    discard?: boolean;
    repoRoot?: string;
    eventsRoot?: string;
    reviewsRoot?: string;
    asJson?: boolean;
    prepareOneAction?: boolean;
    oneAction?: boolean;
    oneActionAuthority?: unknown;
    operatorConfirmed?: unknown;
    operatorConfirmedAtUtc?: unknown;
}

function resolveRepoRoot(repoRoot: string | undefined): string {
    return path.resolve(String(repoRoot || '.'));
}

function resolveEventsRoot(repoRoot: string, eventsRootOption: string | undefined): string {
    return eventsRootOption
        ? path.resolve(repoRoot, eventsRootOption)
        : gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
}

function resolveReviewsRoot(repoRoot: string, reviewsRootOption: string | undefined): string {
    return reviewsRootOption
        ? path.resolve(repoRoot, reviewsRootOption)
        : gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
}

function normalizeTargetStatus(value: unknown): TaskResetTargetStatus | null {
    const normalized = String(value || '').trim().toUpperCase();
    if (!normalized) {
        return null;
    }
    if (normalized === 'TODO' || normalized === 'DONE') {
        return normalized;
    }
    throw new Error(`Invalid task-reset target status '${String(value)}'. Expected TODO or DONE.`);
}

function normalizeTaskResetTaskId(taskId: string): string {
    return /^t-\d+(?:-\d+)*$/iu.test(taskId) ? taskId.toUpperCase() : taskId;
}

function resolveTaskResetTargetStatus(options: RunTaskResetOptions): TaskResetTargetStatus | null {
    const candidates: Array<{ source: string; status: TaskResetTargetStatus }> = [];
    if (options.reopen === true) {
        candidates.push({ source: '--reopen', status: 'TODO' });
    }
    if (options.discard === true) {
        candidates.push({ source: '--discard', status: 'DONE' });
    }
    if (options.toStatus !== undefined) {
        const status = normalizeTargetStatus(options.toStatus);
        if (status) {
            candidates.push({ source: '--to-status', status });
        }
    }

    const uniqueStatuses = [...new Set(candidates.map((candidate) => candidate.status))];
    if (uniqueStatuses.length > 1) {
        throw new Error(
            `Conflicting task-reset target status flags: ${candidates.map((candidate) => candidate.source).join(', ')}. ` +
            'Use exactly one of --reopen, --discard, or --to-status TODO|DONE.'
        );
    }
    return uniqueStatuses[0] ?? null;
}

/**
 * A discarded task keeps its timeline and review artifacts while one of its generated review follow-ups is open,
 * because that follow-up authenticates its scope from them. Scratch copies are still removed.
 */
function formatOpenFollowUpEvidenceLine(openFollowUpTaskIds: readonly string[]): string {
    return `OpenFollowUpEvidenceKept: ${openFollowUpTaskIds.join(', ')} still read this task's timeline and review artifacts, `
        + 'so discard keeps them. Rerun this discard after those follow-ups are done or discarded to remove them.';
}

function buildOutputLines(
    outcome: TaskResetOutcome,
    taskId: string,
    previousStatus: string | null,
    targetStatus: TaskResetTargetStatus | null,
    dryRun: boolean,
    artifacts: TaskResetArtifact[],
    aggregateLinesRemoved: number,
    resetReportPath: string | null,
    statusSyncOutcome: string | null,
    pendingFollowUpTaskIds: readonly string[] = [],
    preservedFollowUpTaskIds: readonly string[] = [],
    openFollowUpTaskIds: readonly string[] = [],
    cleanupError?: string
): string[] {
    const lines: string[] = [];
    lines.push(outcome);
    lines.push(`TaskId: ${taskId}`);
    if (previousStatus) {
        lines.push(`PreviousStatus: ${previousStatus}`);
    }
    if (targetStatus) {
        lines.push(`TargetStatus: ${targetStatus}`);
    }
    if (dryRun) {
        lines.push('Mode: DRY_RUN');
    }
    if (outcome === 'TARGET_STATUS_REQUIRED') {
        lines.push('Action: Choose reset-for-rerun with --reopen/--to-status TODO, or terminal discard with --discard/--to-status DONE.');
    }
    if (outcome === 'CONFIRMATION_REQUIRED') {
        lines.push('Action: Pass --confirm to execute the reset or --dry-run to preview.');
    }
    if (outcome === 'RESET_INCOMPLETE' && statusSyncOutcome === 'cleanup_failed') {
        lines.push('Cleanup failed: ' + cleanupError);
        lines.push('Action: Resolve the cleanup failure and retry the reset. A one-action reset needs a fresh operator confirmation time.');
    } else if (outcome === 'RESET_INCOMPLETE') {
        lines.push(`Action: The status ${targetStatus} could not be written to TASK.md. Make the file writable, then run the same command `
            + 'again to finish the reset. A one-action reset needs a fresh operator confirmation time.');
    }
    if (outcome === 'ALREADY_RESET') {
        lines.push(`Note: Task already ${targetStatus ?? 'at target status'} with no remaining artifacts.`);
    }
    if (outcome === 'TASK_RESET_DISABLED') {
        lines.push('TaskResetEnabled: false');
        lines.push('Action: Enable confirmed reset mutations with audited command: workflow set --task-reset-enabled true --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>".');
    }
    if (artifacts.length > 0) {
        lines.push(`ArtifactsFound: ${artifacts.length}`);
    }
    if (aggregateLinesRemoved > 0) {
        lines.push(`AggregateLogLinesRemoved: ${aggregateLinesRemoved}`);
    }
    if (targetStatus === 'TODO' && pendingFollowUpTaskIds.length > 0) {
        lines.push(`PendingFollowUpTasksPlannedForRemoval: ${pendingFollowUpTaskIds.join(', ')}`);
    }
    if (preservedFollowUpTaskIds.length > 0) {
        lines.push(`StartedOrTerminalFollowUpTasksPreserved: ${preservedFollowUpTaskIds.join(', ')}`);
    }
    if (targetStatus === 'DONE' && openFollowUpTaskIds.length > 0) {
        lines.push(formatOpenFollowUpEvidenceLine(openFollowUpTaskIds));
    }
    if (resetReportPath) {
        lines.push(`ResetReport: ${gateHelpers.normalizePath(resetReportPath)}`);
    }
    if (statusSyncOutcome) {
        lines.push(`StatusSync: ${statusSyncOutcome}`);
    }
    return lines;
}

function resolveOneActionBinding(options: RunTaskResetOptions): { repoRoot: string; action: TaskResetAuthorityAction } {
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const repoRoot = resolveRepoRoot(options.repoRoot);
    const targetStatus = resolveTaskResetTargetStatus(options);
    if (!targetStatus) throw new Error('One-action task reset requires --reopen, --discard or --to-status.');
    assertTaskExistsInTaskMd(repoRoot, taskId);
    const eventsRoot = resolveEventsRoot(repoRoot, options.eventsRoot);
    const reviewsRoot = resolveReviewsRoot(repoRoot, options.reviewsRoot);
    bindContainedDestination(repoRoot, eventsRoot);
    bindContainedDestination(repoRoot, reviewsRoot);
    const scope = resolveTaskResetScope({ taskId, repoRoot, eventsRoot, reviewsRoot });
    const scopeSha256 = fingerprintTaskResetScope(repoRoot, scope);
    return { repoRoot, action: { taskId, targetStatus, eventsRoot, reviewsRoot, scopeSha256 } };
}

function runOneActionReset(options: RunTaskResetOptions): TaskResetCommandResult {
    const hasAuthority = options.oneActionAuthority !== undefined;
    if ([options.prepareOneAction === true, options.oneAction === true, hasAuthority].filter(Boolean).length !== 1) {
        throw new Error('Use exactly one of --prepare-one-action, --one-action or --one-action-authority.');
    }
    if (options.dryRun || (options.prepareOneAction ? options.confirm : !options.confirm)) {
        throw new Error('Prepare authority without --confirm; execute one-action reset with --confirm. Dry-run does not consume authority.');
    }
    const binding = resolveOneActionBinding(options);
    const authorityId = hasAuthority ? options.oneActionAuthority : prepareTaskResetOneActionAuthority({
        ...binding, operatorConfirmed: options.operatorConfirmed, operatorConfirmedAtUtc: options.operatorConfirmedAtUtc
    });
    if (options.prepareOneAction) {
        return {
            outcome: 'ONE_ACTION_AUTHORITY_PREPARED', taskId: binding.action.taskId,
            previousStatus: null, targetStatus: binding.action.targetStatus, dryRun: false,
            artifacts: [], aggregateLinesRemoved: 0, resetReportPath: null, statusSyncOutcome: null, exitCode: 0,
            oneActionAuthority: String(authorityId),
            outputLines: ['TASK_RESET_ONE_ACTION_AUTHORITY_PREPARED', `OneActionAuthority: ${String(authorityId)}`,
                `TaskId: ${binding.action.taskId}`, `TargetStatus: ${binding.action.targetStatus}`,
                'PermanentTaskResetSetting: unchanged']
        };
    }
    return withTaskResetOneActionAuthority({
        repoRoot: binding.repoRoot, taskId: binding.action.taskId, authorityId,
        action: () => resolveOneActionBinding(options).action
    }, () => runTaskResetWithoutOneAction(options, createHash('sha256').update(String(authorityId)).digest('hex')));
}

export function runTaskResetCommand(options: RunTaskResetOptions): TaskResetCommandResult {
    if (options.prepareOneAction || options.oneAction || options.oneActionAuthority !== undefined) {
        return runOneActionReset(options);
    }
    if (!options.dryRun && options.confirm && resolveTaskResetTargetStatus(options)) {
        return withTaskResetMutationLock(resolveRepoRoot(options.repoRoot),
            assertValidTaskId(String(options.taskId || '').trim()), () => runTaskResetWithoutOneAction(options));
    }
    return runTaskResetWithoutOneAction(options);
}

/** The result of a reset that stopped before changing anything. */
function unchangedReset(result: Pick<TaskResetCommandResult, 'outcome' | 'taskId' | 'targetStatus' | 'outputLines' | 'exitCode'>
    & Partial<TaskResetCommandResult>): TaskResetCommandResult {
    return {
        outcome: result.outcome,
        taskId: result.taskId,
        previousStatus: result.previousStatus ?? null,
        targetStatus: result.targetStatus,
        dryRun: result.dryRun ?? false,
        artifacts: result.artifacts ?? [],
        aggregateLinesRemoved: result.aggregateLinesRemoved ?? 0,
        resetReportPath: null,
        statusSyncOutcome: null,
        outputLines: result.outputLines,
        exitCode: result.exitCode
    };
}

function refuseDisabledReset(repoRoot: string, taskId: string, targetStatus: TaskResetTargetStatus): TaskResetCommandResult | null {
    const taskResetAvailability = resolveTaskResetAvailability(repoRoot);
    if (taskResetAvailability.enabled) return null;
    const outputLines = buildOutputLines(
        'TASK_RESET_DISABLED', taskId, null,
        targetStatus, false, [], 0,
        null, null
    );
    outputLines.push(`ConfigPath: ${gateHelpers.normalizePath(taskResetAvailability.configPath)}`);
    if (taskResetAvailability.disabledReason) {
        outputLines.push(`Reason: ${taskResetAvailability.disabledReason}`);
    }
    outputLines.push('For a single reset with fresh operator approval, see --one-action in gate task-reset --help.');
    return unchangedReset({ outcome: 'TASK_RESET_DISABLED', taskId, targetStatus, outputLines, exitCode: 1 });
}

function requestResetConfirmation(scope: TaskResetScope, targetStatus: TaskResetTargetStatus): TaskResetCommandResult {
    const { taskId, previousStatus, artifacts } = scope;
    const outputLines = [
        'TASK_RESET_CONFIRMATION_REQUIRED',
        `TaskId: ${taskId}`,
        `PreviousStatus: ${previousStatus ?? 'unknown'}`,
        `TargetStatus: ${targetStatus}`,
        `ArtifactsFound: ${artifacts.length}`,
        `AggregateLogLines: ${scope.aggregateLineCount}`,
        'Action: Pass --confirm to execute the reset or --dry-run to preview.'
    ];
    if (targetStatus === 'TODO' && scope.pendingFollowUpTaskIds.length > 0) {
        outputLines.push(`PendingFollowUpTasksPlannedForRemoval: ${scope.pendingFollowUpTaskIds.join(', ')}`);
    }
    if (scope.preservedFollowUpTaskIds.length > 0) {
        outputLines.push(`StartedOrTerminalFollowUpTasksPreserved: ${scope.preservedFollowUpTaskIds.join(', ')}`);
    }
    if (targetStatus === 'DONE' && scope.openFollowUpTaskIds.length > 0) {
        outputLines.push(formatOpenFollowUpEvidenceLine(scope.openFollowUpTaskIds));
    }
    return unchangedReset({ outcome: 'CONFIRMATION_REQUIRED', taskId, previousStatus, targetStatus, artifacts, outputLines, exitCode: 0 });
}

function runTaskResetWithoutOneAction(options: RunTaskResetOptions, oneActionAuthoritySha256?: string): TaskResetCommandResult {
    const taskId = normalizeTaskResetTaskId(assertValidTaskId(String(options.taskId || '').trim()));
    const repoRoot = resolveRepoRoot(options.repoRoot);
    const eventsRoot = resolveEventsRoot(repoRoot, options.eventsRoot);
    const reviewsRoot = resolveReviewsRoot(repoRoot, options.reviewsRoot);
    const dryRun = Boolean(options.dryRun);
    const confirm = Boolean(options.confirm);
    const targetStatus = resolveTaskResetTargetStatus(options);

    assertTaskExistsInTaskMd(repoRoot, taskId);

    if (!dryRun && confirm && targetStatus && !oneActionAuthoritySha256) {
        const refusal = refuseDisabledReset(repoRoot, taskId, targetStatus);
        if (refusal) return refusal;
    }

    const scope = resolveTaskResetScope({ taskId, repoRoot, eventsRoot, reviewsRoot });
    const { previousStatus, artifacts } = scope;
    if (!targetStatus) {
        const outputLines = buildOutputLines(
            'TARGET_STATUS_REQUIRED', taskId, previousStatus,
            null, dryRun, artifacts, scope.aggregateLineCount,
            null, null, scope.pendingFollowUpTaskIds, scope.preservedFollowUpTaskIds
        );
        return unchangedReset({ outcome: 'TARGET_STATUS_REQUIRED', taskId, previousStatus, targetStatus, dryRun, artifacts, outputLines, exitCode: 1 });
    }
    if (previousStatus === targetStatus && !scope.hasAnyArtifacts) {
        const outputLines = buildOutputLines(
            'ALREADY_RESET', taskId, previousStatus,
            targetStatus, false, [], 0, null, null,
            scope.pendingFollowUpTaskIds, scope.preservedFollowUpTaskIds
        );
        return unchangedReset({ outcome: 'ALREADY_RESET', taskId, previousStatus, targetStatus, outputLines, exitCode: 0 });
    }
    if (targetStatus === 'TODO') {
        const started = scope.openFollowUpTaskIds.find(id => scope.preservedFollowUpTaskIds.includes(id));
        if (started) {
            return unchangedReset({ outcome: 'RESET_INCOMPLETE', taskId, previousStatus, targetStatus, dryRun, artifacts, exitCode: 1,
                outputLines: ['RESET_INCOMPLETE', `Cannot reopen '${taskId}' while review follow-up '${started}' needs its evidence. `
                    + `Finish '${started}' or reset it to TODO first. Nothing was changed.`] });
        }
    }
    if (!dryRun && !confirm) return requestResetConfirmation(scope, targetStatus);

    const keptFollowUpTaskIds = targetStatus === 'DONE' ? scope.openFollowUpTaskIds : [];
    if (dryRun) {
        const aggregateLinesRemoved = keptFollowUpTaskIds.length > 0 ? 0 : scope.aggregateLineCount;
        const outputLines = buildOutputLines(
            'DRY_RUN', taskId, previousStatus,
            targetStatus, true, artifacts, aggregateLinesRemoved,
            null, null, scope.pendingFollowUpTaskIds, scope.preservedFollowUpTaskIds, scope.openFollowUpTaskIds
        );
        return unchangedReset({ outcome: 'DRY_RUN', taskId, previousStatus, targetStatus, dryRun, artifacts,
            aggregateLinesRemoved, outputLines, exitCode: 0 });
    }

    const { resetReportPath, statusSyncOutcome, completed, aggregateLinesRemoved, removedPendingFollowUpTaskIds, cleanupError } = executeTaskReset({
        repoRoot, eventsRoot, reviewsRoot, scope, targetStatus, keptFollowUpTaskIds, oneActionAuthoritySha256
    });
    const outcome = completed ? 'RESET_COMPLETE' : 'RESET_INCOMPLETE';
    const outputLines = buildOutputLines(
        outcome, taskId, previousStatus,
        targetStatus, false, artifacts, aggregateLinesRemoved,
        resetReportPath, statusSyncOutcome,
        scope.pendingFollowUpTaskIds, scope.preservedFollowUpTaskIds, keptFollowUpTaskIds, cleanupError
    );
    if (removedPendingFollowUpTaskIds.length > 0) {
        outputLines.push(`PendingFollowUpTasksRemoved: ${removedPendingFollowUpTaskIds.join(', ')}`);
    }
    return {
        outcome,
        taskId,
        previousStatus,
        targetStatus,
        dryRun: false,
        artifacts,
        aggregateLinesRemoved,
        resetReportPath,
        statusSyncOutcome,
        outputLines,
        exitCode: completed ? 0 : 1
    };
}
