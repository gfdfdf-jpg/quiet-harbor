import * as path from 'node:path';

import {
    syncTaskQueueStatusDetailed,
    type TaskQueueStatusSyncResult
} from '../../cli/commands/gate-flows/task/task-queue-sync';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import {
    parseParentCompletionPolicy,
    readParentAuditEnabled,
    resolveParentCompletionPolicy,
    type ParentCompletionPolicy
} from '../../core/parent-completion-policy';
import type { ReviewCycleGuardEvaluation } from '../../core/review-cycle-guard';
import type { ScopeBudgetGuardEvaluation } from '../../core/scope-budget-guard';
import { withTaskQueueTransaction } from '../../core/task-queue/task-queue-repository';
import { buildTaskQueueStatusContract } from '../../core/task-queue-status-contract';
import { appendMandatoryTaskEvent } from '../../gate-runtime/task-events';
import { isParentAuditFollowUp } from '../parent-audit/parent-audit-queue';
import { fileSha256, normalizePath } from '../shared/helpers';
import {
    canCaptureSplitRequiredWip,
    captureAndSuspendSplitRequiredWip,
    type SplitRequiredWipCaptureResult
} from '../split-required/split-required-wip';
import { reuseRetainedWipForDecomposition, type StaleRetainedWipResult } from '../split-required/split-required-wip-decomposition';
import {
    createSplitRequiredArtifactWriter,
    readWipCaptureCheckoutState,
    type SplitRequiredArtifactWriter,
    type SplitRequiredGuardKind
} from './next-step-split-required-latch-artifact';
import { resolveSplitRequiredArtifactPath, type SplitRequiredLatchEvidence } from './next-step-split-required-latch-evidence';
import {
    readExistingSplitLatch,
    readRecordedLatchEvents,
    resumeSplitLatch,
    type ExistingSplitLatch,
    type SplitLatchProgress
} from './next-step-split-required-latch-resume';
import { SPLIT_REQUIRED_STATUS } from './next-step-task-queue';

export { readCurrentSplitPublicationSource } from './next-step-split-publication-source';
export type { SplitRequiredGuardKind } from './next-step-split-required-latch-artifact';
export {
    hasCompletedDecomposedParentAfterSplitRequiredClear,
    hasFullSuiteRepairRestoreClearedEvidence,
    hasGateOwnedDecomposedParentCompletionEvidence,
    hasSplitRequiredClearedEvidence
} from './next-step-split-required-latch-clearance';
export {
    assessReviewCycleContinuationSplitLatchClearance,
    hasReviewCycleContinuationClearedEvidence,
    type ReviewCycleContinuationSplitLatchClearance
} from './next-step-split-required-latch-continuation';
export {
    readSplitRequiredLatchEvidence,
    resolveSplitRequiredArtifactPath,
    type SplitRequiredLatchEvidence
} from './next-step-split-required-latch-evidence';

export type SplitRequiredLatchFaultBoundary =
    | 'after_status_sync'
    | 'after_wip_capture'
    | 'after_latch_artifact'
    | 'after_latch_event'
    | 'after_status_event';

export interface SplitRequiredLatchResult {
    artifact_path: string;
    artifact_sha256: string;
    status_sync: TaskQueueStatusSyncResult;
    status_event_recorded: boolean;
    latch_event_recorded: boolean;
    wip_capture: SplitRequiredWipCaptureResult | null;
}

export type SplitRequiredDecompositionWipSuspensionResult = SplitRequiredWipCaptureResult | StaleRetainedWipResult | {
    status: 'NOT_REQUIRED';
    manifest_path: null;
    manifest_sha256: null;
    tracked_files: string[];
    untracked_files: string[];
    violations: string[];
};

function getOrchestratorRootFromEventsRoot(eventsRoot: string): string {
    return path.resolve(eventsRoot, '..', '..');
}

/** Latch kinds whose child rows come from an agent-written root-cause work-package contract. */
export function isWorkPackageContractSplitRequiredGuardKind(guardKind: string | null | undefined): boolean {
    return guardKind === 'scope_budget' || guardKind === 'review_cycle';
}

export function isSuccessfulSplitRequiredStatusSync(result: TaskQueueStatusSyncResult): boolean {
    return result.outcome === 'updated' || result.outcome === 'already_synced';
}

function shouldCaptureGenericSplitRequiredWip(guardKind: string | null): guardKind is 'scope_budget' | 'review_cycle' {
    return guardKind === 'scope_budget' || guardKind === 'review_cycle';
}

export function suspendSplitRequiredWipBeforeDecomposition(params: {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    latchEvidence: SplitRequiredLatchEvidence;
}): SplitRequiredDecompositionWipSuspensionResult {
    const guardKind = params.latchEvidence.guard_kind;
    if (
        !params.latchEvidence.valid
        || !shouldCaptureGenericSplitRequiredWip(guardKind)
        || !canCaptureSplitRequiredWip(params.repoRoot)
    ) {
        return {
            status: 'NOT_REQUIRED',
            manifest_path: null,
            manifest_sha256: null,
            tracked_files: [],
            untracked_files: [],
            violations: []
        };
    }

    const retained = reuseRetainedWipForDecomposition({
        repoRoot: params.repoRoot,
        taskId: params.taskId,
        preflightPath: path.join(params.reviewsRoot, `${params.taskId}-preflight.json`),
        guardKind
    });
    if (retained) return retained;

    return captureAndSuspendSplitRequiredWip({
        repoRoot: params.repoRoot,
        taskId: params.taskId,
        preflightPath: path.join(params.reviewsRoot, `${params.taskId}-preflight.json`),
        guardKind,
        reuseExistingCapture: false,
        guardReason:
            `The active ${guardKind} split-required latch requires parent WIP to remain suspended before child execution.`
    });
}

export function sanitizeScopeBudgetGuardSummary(evaluation: ScopeBudgetGuardEvaluation): string {
    if (evaluation.violations.length === 0) {
        return evaluation.summary_line;
    }
    const metrics = evaluation.violations
        .filter((violation) => violation.severity === 'BLOCK')
        .map((violation) => violation.metric)
        .join(', ');
    return `Scope budget guard: BLOCK (configured blocking budget exceeded: ${metrics || 'unknown'})`;
}

export function sanitizeReviewCycleAutoSplitSummary(evaluation: ReviewCycleGuardEvaluation): string {
    if (evaluation.violations.length === 0) {
        return evaluation.summary_line;
    }
    const metrics = evaluation.violations.map((violation) => violation.metric).join(', ');
    return `Review cycle guard: ${evaluation.action} (configured review-cycle limit exceeded: ${metrics})`;
}

export interface MaterializeSplitRequiredLatchParams {
    repoRoot: string;
    eventsRoot: string;
    reviewsRoot: string;
    taskId: string;
    guardKind: SplitRequiredGuardKind;
    guardReason: string;
    rawGuardSummary: string;
    preflightPath: string;
    guardDetails: Record<string, unknown>;
    faultInjection?: (boundary: SplitRequiredLatchFaultBoundary) => void;
}

/** One latch while its transaction publishes it. */
interface SplitLatchPublication {
    params: MaterializeSplitRequiredLatchParams;
    artifactPath: string;
    preflightSha256: string;
    statusSync: TaskQueueStatusSyncResult;
    writeArtifact: SplitRequiredArtifactWriter;
}

export function materializeSplitRequiredLatch(
    params: MaterializeSplitRequiredLatchParams
): SplitRequiredLatchResult {
    const artifactPath = resolveSplitRequiredArtifactPath(params.reviewsRoot, params.taskId);
    const preflightSha256 = fileSha256(params.preflightPath) || '';
    const taskPath = path.join(params.repoRoot, TASK_QUEUE_FILENAME);
    return withTaskQueueTransaction(taskPath, (message) => {
        const statusSync: TaskQueueStatusSyncResult = {
            outcome: 'write_failed',
            task_path: normalizePath(taskPath),
            task_id: params.taskId,
            previous_status: null,
            next_status: SPLIT_REQUIRED_STATUS,
            error_message: message,
            status_contract: buildTaskQueueStatusContract(params.taskId)
        };
        return buildUnpublishedLatchResult(artifactPath, fileSha256(artifactPath) || '', statusSync);
    }, () => latchTaskInQueueTransaction(params, artifactPath, preflightSha256));
}

function latchTaskInQueueTransaction(
    params: MaterializeSplitRequiredLatchParams, artifactPath: string, preflightSha256: string
): SplitRequiredLatchResult {
    const existing = readExistingSplitLatch(params, artifactPath, preflightSha256);
    const alreadyLatched = existing.current && existing.taskStatus === SPLIT_REQUIRED_STATUS;
    const writeArtifact = createSplitRequiredArtifactWriter(artifactPath, {
        taskId: params.taskId,
        guardKind: params.guardKind,
        guardReason: params.guardReason,
        rawGuardSummary: params.rawGuardSummary,
        preflightPath: params.preflightPath,
        preflightSha256,
        guardDetails: params.guardDetails,
        timestampUtc: alreadyLatched && typeof existing.artifact?.timestamp_utc === 'string'
            ? existing.artifact.timestamp_utc
            : new Date().toISOString(),
        parentCompletionPolicy: resolveLatchParentCompletionPolicy(params, existing)
    });
    if (!alreadyLatched) {
        writeArtifact('pending_status_sync', {
            outcome: 'pending',
            previous_status: existing.taskStatus,
            next_status: SPLIT_REQUIRED_STATUS,
            error_message: null
        }, null);
    }
    const currentStatusSync = syncTaskQueueStatusDetailed(params.repoRoot, params.taskId, SPLIT_REQUIRED_STATUS);
    if (!isSuccessfulSplitRequiredStatusSync(currentStatusSync)) {
        const failedArtifactSha256 = writeArtifact('status_sync_failed', currentStatusSync, null);
        return buildUnpublishedLatchResult(artifactPath, failedArtifactSha256, currentStatusSync);
    }
    const { statusSync, progress } = resumeSplitLatch(params, artifactPath, preflightSha256, existing, currentStatusSync);
    return completeSplitLatch({ params, artifactPath, preflightSha256, statusSync, writeArtifact }, progress, params.faultInjection);
}

/** A latch keeps the policy it was created with; only a new one reads the configuration. */
function resolveLatchParentCompletionPolicy(
    { repoRoot, taskId }: MaterializeSplitRequiredLatchParams, existing: ExistingSplitLatch
): ParentCompletionPolicy | undefined {
    if (existing.current || existing.transitionBound) {
        const recorded = existing.artifact?.parent_completion_policy;
        return recorded === undefined ? undefined : parseParentCompletionPolicy(recorded);
    }
    return resolveParentCompletionPolicy('runtime', readParentAuditEnabled(repoRoot) && !isParentAuditFollowUp(repoRoot, taskId));
}

function buildUnpublishedLatchResult(
    artifactPath: string, artifactSha256: string, statusSync: TaskQueueStatusSyncResult
): SplitRequiredLatchResult {
    return buildLatchResult(artifactPath, statusSync,
        { artifactSha256, statusEventRecorded: false, latchEventRecorded: false, wipCapture: null });
}

function buildLatchResult(
    artifactPath: string, statusSync: TaskQueueStatusSyncResult, progress: Omit<SplitLatchProgress, 'statusCheckpointPending'>
): SplitRequiredLatchResult {
    return {
        artifact_path: normalizePath(artifactPath),
        artifact_sha256: progress.artifactSha256,
        status_sync: statusSync,
        status_event_recorded: progress.statusEventRecorded,
        latch_event_recorded: progress.latchEventRecorded,
        wip_capture: progress.wipCapture
    };
}

/** Publishes the latch and recovers forward once when the failed attempt left something worth finishing. */
function completeSplitLatch(
    latch: SplitLatchPublication,
    progress: SplitLatchProgress,
    faultInjection: MaterializeSplitRequiredLatchParams['faultInjection'],
    priorErrorMessage: string | null = null
): SplitRequiredLatchResult {
    let injectedFaultBoundary: SplitRequiredLatchFaultBoundary | null = null;
    const injectFault = (boundary: SplitRequiredLatchFaultBoundary): void => {
        try {
            faultInjection?.(boundary);
        } catch (error: unknown) {
            injectedFaultBoundary = boundary;
            throw error;
        }
    };
    try {
        publishSplitLatch(latch, progress, injectFault);
    } catch (error: unknown) {
        const currentErrorMessage = error instanceof Error ? error.message : String(error);
        const errorMessage = priorErrorMessage
            ? `${priorErrorMessage}; forward recovery failed: ${currentErrorMessage}`
            : currentErrorMessage;
        if (injectedFaultBoundary === 'after_status_event') {
            return buildLatchResult(latch.artifactPath, latch.statusSync, progress);
        }
        const { wipCapture } = progress;
        const checkoutOwnedByCapture = Boolean(
            wipCapture?.manifest_path
            && readWipCaptureCheckoutState(wipCapture) === 'suspended'
        );
        const reusableWipCapture = wipCapture?.status === 'CAPTURED'
            || wipCapture?.status === 'ALREADY_CAPTURED';
        if (
            priorErrorMessage === null
            && (injectedFaultBoundary || (checkoutOwnedByCapture && reusableWipCapture))
        ) {
            return completeSplitLatch(latch, progress, undefined, errorMessage);
        }
        return recordSplitLatchFailure(latch, progress, checkoutOwnedByCapture, errorMessage);
    }
    return buildLatchResult(latch.artifactPath, latch.statusSync, progress);
}

function publishSplitLatch(
    latch: SplitLatchPublication,
    progress: SplitLatchProgress,
    injectFault: (boundary: SplitRequiredLatchFaultBoundary) => void
): void {
    const { params, artifactPath, statusSync, writeArtifact } = latch;
    if (progress.statusCheckpointPending) {
        writeArtifact('status_synced', statusSync, null);
        progress.statusCheckpointPending = false;
    }
    injectFault('after_status_sync');
    captureLatchedWip(params, progress);
    injectFault('after_wip_capture');
    progress.artifactSha256 = writeArtifact('complete', statusSync, progress.wipCapture);
    const recordedEvents = readRecordedLatchEvents(params, artifactPath, progress.artifactSha256, statusSync.previous_status);
    progress.latchEventRecorded = recordedEvents.latchEventRecorded;
    progress.statusEventRecorded = recordedEvents.statusEventRecorded;
    injectFault('after_latch_artifact');
    if (!progress.latchEventRecorded) {
        appendLatchEvent(latch, progress);
        progress.latchEventRecorded = true;
    }
    injectFault('after_latch_event');
    if (statusSync.outcome === 'updated' && !progress.statusEventRecorded) {
        appendLatchStatusEvent(latch, progress.artifactSha256);
        progress.statusEventRecorded = true;
    }
    injectFault('after_status_event');
}

function captureLatchedWip(
    { repoRoot, taskId, preflightPath, guardKind, guardReason }: MaterializeSplitRequiredLatchParams,
    progress: SplitLatchProgress
): void {
    if (
        progress.wipCapture
        || !shouldCaptureGenericSplitRequiredWip(guardKind)
        || !canCaptureSplitRequiredWip(repoRoot)
    ) {
        return;
    }
    const wipCapture = captureAndSuspendSplitRequiredWip({ repoRoot, taskId, preflightPath, guardKind, guardReason });
    // A blocked capture stays recorded: the failure artifact and the rollback advice depend on it.
    progress.wipCapture = wipCapture;
    if (wipCapture.status === 'BLOCKED') {
        throw new Error(
            `split-required WIP capture failed: ${wipCapture.violations.join('; ') || 'unknown violation'}`
        );
    }
}

function appendLatchEvent(
    { params, artifactPath, preflightSha256, statusSync }: SplitLatchPublication,
    { artifactSha256, wipCapture }: SplitLatchProgress
): void {
    appendMandatoryTaskEvent(
        getOrchestratorRootFromEventsRoot(params.eventsRoot),
        params.taskId,
        'SPLIT_REQUIRED_LATCHED',
        'BLOCKED',
        'Auto-split guard latched the parent task.',
        {
            status: SPLIT_REQUIRED_STATUS,
            guard_kind: params.guardKind,
            guard_reason: params.guardReason,
            artifact_path: normalizePath(artifactPath),
            artifact_sha256: artifactSha256,
            preflight_path: normalizePath(params.preflightPath),
            preflight_sha256: preflightSha256,
            status_sync_outcome: statusSync.outcome,
            wip_manifest_path: wipCapture?.manifest_path || null,
            wip_manifest_sha256: wipCapture?.manifest_sha256 || null,
            wip_capture_status: wipCapture?.status || null
        },
        { actor: 'orchestrator' }
    );
}

function appendLatchStatusEvent({ params, artifactPath, statusSync }: SplitLatchPublication, artifactSha256: string): void {
    appendMandatoryTaskEvent(
        getOrchestratorRootFromEventsRoot(params.eventsRoot),
        params.taskId,
        'STATUS_CHANGED',
        'INFO',
        `Task status changed: ${statusSync.previous_status || 'UNKNOWN'} -> ${SPLIT_REQUIRED_STATUS}.`,
        {
            previous_status: statusSync.previous_status || 'UNKNOWN',
            new_status: SPLIT_REQUIRED_STATUS,
            reason: 'auto_split_guard_latched',
            guard_kind: params.guardKind,
            artifact_path: normalizePath(artifactPath),
            artifact_sha256: artifactSha256
        },
        { actor: 'orchestrator' }
    );
}

/** Rolls the status back unless the suspended checkout still belongs to this latch, then records the failure. */
function recordSplitLatchFailure(
    latch: SplitLatchPublication,
    progress: SplitLatchProgress,
    checkoutOwnedByCapture: boolean,
    errorMessage: string
): SplitRequiredLatchResult {
    const { params, statusSync } = latch;
    const rollbackMessage = checkoutOwnedByCapture ? null : rollBackLatchedStatus(params, statusSync, progress.wipCapture);
    const recoverableErrorMessage = checkoutOwnedByCapture
        ? `${errorMessage}; preserved SPLIT_REQUIRED status and task-owned suspended WIP for recoverable retry`
        : errorMessage;
    const failureStatusSync: TaskQueueStatusSyncResult = {
        ...statusSync,
        outcome: 'write_failed',
        error_message: rollbackMessage
            ? `${recoverableErrorMessage}; ${rollbackMessage}`
            : recoverableErrorMessage
    };
    try {
        progress.artifactSha256 = latch.writeArtifact('status_sync_failed', failureStatusSync, progress.wipCapture);
    } catch {
        // The result then names the last artifact that was written.
    }
    return buildLatchResult(latch.artifactPath, failureStatusSync, progress);
}

function rollBackLatchedStatus(
    params: MaterializeSplitRequiredLatchParams,
    statusSync: TaskQueueStatusSyncResult,
    wipCapture: SplitRequiredWipCaptureResult | null
): string | null {
    if (statusSync.outcome !== 'updated' || !statusSync.previous_status) {
        return null;
    }
    const rollback = syncTaskQueueStatusDetailed(params.repoRoot, params.taskId, statusSync.previous_status);
    const rollbackMessage = `rollback=${rollback.outcome}${rollback.error_message ? ` (${rollback.error_message})` : ''}`;
    return wipCapture?.status === 'BLOCKED' && ['updated', 'already_synced'].includes(rollback.outcome)
        ? `${rollbackMessage}. Resolve the listed workspace blockers, then rerun next-step to retry the same split and WIP capture. Keep staged work and review evidence intact.`
        : rollbackMessage;
}
