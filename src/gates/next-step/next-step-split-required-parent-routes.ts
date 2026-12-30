import * as path from 'node:path';

import { isTaskQueueDoneStatus } from '../../core/active-task-state';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { withTaskQueueTransaction } from '../../core/task-queue/task-queue-repository';
import { resolveFullSuiteRepairDecompositionState } from '../full-suite/full-suite-repair-decomposition';
import { readFullSuiteRepairTaskMaterializationEvidence } from '../full-suite/full-suite-repair-task';
import { retireSplitRequiredWip } from '../split-required/split-required-wip';
import type { NextStepCommand } from './next-step';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import { buildCommand, quoteCommandValue, toRepoDisplayPath } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload, TaskQueueTerminalRouteOptions } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import {
    assessReviewCycleContinuationSplitLatchClearance,
    isWorkPackageContractSplitRequiredGuardKind,
    suspendSplitRequiredWipBeforeDecomposition,
    type SplitRequiredLatchEvidence
} from './next-step-split-required-latch';
import {
    TASK_QUEUE_WRITE_RECOVERY,
    extractExplicitLinkedChildTaskIds,
    hasLinkedChildTasks,
    resolveNextUnfinishedChildRoute
} from './next-step-task-queue';
import {
    restoreSplitRequiredParentFromPermanentLatch,
    transitionSplitRequiredParentToDecomposed,
    transitionSplitRequiredParentToReviewCycleContinuation
} from './next-step-task-queue-transitions';
import { collectTrackedChangeFiles } from '../full-suite/full-suite-repair-capture';
import { hasPossibleWorkspaceOwner, waitForProjectOwners } from './next-step-workspace-wait';
import { waitForSplitOwners } from './next-step-split-workspace';
import { resolvePermanentSplitRequiredLatchRoute, resolveSplitRequiredTaskQueueRoute } from './next-step-terminal-status-routing';

/** Returns the queue to SPLIT_REQUIRED from its uncleared latch, then hands linked children their turn. */
export function resolvePermanentLatchRestoreRoute(
    options: TaskQueueTerminalRouteOptions,
    effects: NextStepEffectController,
    latchEvidence: SplitRequiredLatchEvidence
): NextStepDecisionRoutePayload {
    const restoreResult = effects.run({
        kind: 'restore-split-required-parent',
        summary: `Restore ${options.taskId} to SPLIT_REQUIRED from its authenticated permanent latch`,
        input: {
            task_id: options.taskId,
            current_status: options.taskEntry?.status || null,
            latch_artifact_sha256: latchEvidence.artifact_sha256,
            latch_guard_kind: latchEvidence.guard_kind
        },
        preview: () => ({
            outcome: 'updated',
            error_message: null
        } as ReturnType<typeof restoreSplitRequiredParentFromPermanentLatch>),
        execute: () => restoreSplitRequiredParentFromPermanentLatch({
            repoRoot: options.repoRoot,
            eventsRoot: options.eventsRoot,
            taskId: options.taskId,
            latchEvidence
        })
    });

    const childRoute = resolveNextUnfinishedChildRoute(
        options.taskEntries,
        options.taskId,
        new Set<string>(),
        extractExplicitLinkedChildTaskIds
    );
    const hasChildren = hasLinkedChildTasks(options.taskEntries, options.taskId);
    const syncResult = hasChildren && isSuccessfulStatusSync(restoreResult)
        ? suspendParentAndDecompose(options, effects, latchEvidence, childRoute) : null;
    if (syncResult?.wait) return syncResult.wait;
    const latchRoute = resolvePermanentSplitRequiredLatchRoute({
        taskId: options.taskId,
        cliPrefix: options.cliPrefix,
        restoreResult: {
            outcome: restoreResult.outcome,
            errorMessage: restoreResult.error_message
        },
        hasChildren,
        transitionResult: syncResult
            ? {
                outcome: syncResult.outcome,
                errorMessage: syncResult.error_message
            }
            : null,
        childRoute,
        continueChildCommand: buildContinueChildCommand(options.cliPrefix, childRoute),
        materializeChildrenCommand: buildMaterializeLatchChildrenCommand(options.cliPrefix, options.taskId, latchEvidence)
    });
    return {
        status: latchRoute.status,
        nextGate: latchRoute.nextGate,
        title: latchRoute.title,
        reason: appendWarning(latchRoute.reason, syncResult?.warning),
        commands: latchRoute.commands,
        missingArtifacts: [],
        presentArtifacts: options.corePresentArtifacts,
        finalReport: null
    };
}

/** Hands a SPLIT_REQUIRED parent to its accepted continuation, its repaired work or its children. */
export function resolveSplitRequiredParentRoute(
    options: TaskQueueTerminalRouteOptions,
    effects: NextStepEffectController,
    latchEvidence: SplitRequiredLatchEvidence
): NextStepDecisionRoutePayload | null {
    const childRoute = resolveNextUnfinishedChildRoute(
        options.taskEntries,
        options.taskId,
        new Set<string>(),
        extractExplicitLinkedChildTaskIds
    );
    const hasChildren = hasLinkedChildTasks(options.taskEntries, options.taskId);
    if (!hasChildren) {
        const continuation = clearLatchThroughContinuation(options, effects, latchEvidence);
        if (continuation) return continuation.route;
    }
    const repairRestoreRoute = childRoute ? null : resolveCompletedFullSuiteRepairWipRestoreRoute(options);
    if (repairRestoreRoute) return { ...repairRestoreRoute, presentArtifacts: options.corePresentArtifacts };
    const syncResult = latchEvidence.valid && hasChildren
        ? suspendParentAndDecompose(options, effects, latchEvidence, childRoute) : null;
    if (syncResult?.wait) return syncResult.wait;
    const splitRoute = resolveSplitRequiredTaskQueueRoute({
        taskId: options.taskId,
        cliPrefix: options.cliPrefix,
        latchValid: latchEvidence.valid,
        latchInvalidReason: latchEvidence.reason,
        hasChildren,
        transitionResult: syncResult
            ? {
                outcome: syncResult.outcome,
                errorMessage: syncResult.error_message
            }
            : null,
        childRoute,
        continueChildCommand: buildContinueChildCommand(options.cliPrefix, childRoute),
        materializeChildrenCommand: buildMaterializeLatchChildrenCommand(options.cliPrefix, options.taskId, latchEvidence)
    });
    return {
        status: splitRoute.status,
        nextGate: splitRoute.nextGate,
        title: splitRoute.title,
        reason: appendWarning(splitRoute.reason, syncResult?.warning),
        commands: splitRoute.commands,
        missingArtifacts: [],
        presentArtifacts: options.corePresentArtifacts,
        finalReport: null
    };
}

/** Resumes the parent through its accepted review-cycle continuation; null when none clears the latch. */
function clearLatchThroughContinuation(
    options: TaskQueueTerminalRouteOptions,
    effects: NextStepEffectController,
    latchEvidence: SplitRequiredLatchEvidence
): { route: NextStepDecisionRoutePayload | null } | null {
    const continuationClearance = assessReviewCycleContinuationSplitLatchClearance({
        eventsRoot: options.eventsRoot,
        taskId: options.taskId,
        latchEvidence,
        continuationAssessment: options.reviewCycleContinuationAssessment || null
    });
    if (!continuationClearance.valid || !continuationClearance.resume_status) {
        return null;
    }
    const continuationTransition = effects.run({
        kind: 'clear-review-cycle-split-latch',
        summary: `Clear ${options.taskId} review-cycle latch through its authenticated continuation`,
        input: {
            task_id: options.taskId,
            current_status: options.taskEntry?.status || null,
            resume_status: continuationClearance.resume_status,
            latch_artifact_sha256: latchEvidence.artifact_sha256,
            continuation_artifact_sha256:
                options.reviewCycleContinuationAssessment?.artifact_sha256 || null
        },
        preview: () => ({
            outcome: 'updated',
            error_message: null
        } as ReturnType<typeof transitionSplitRequiredParentToReviewCycleContinuation>),
        execute: () => transitionSplitRequiredParentToReviewCycleContinuation({
            repoRoot: options.repoRoot,
            eventsRoot: options.eventsRoot,
            taskId: options.taskId,
            resumeStatus: continuationClearance.resume_status!,
            latchEvidence,
            continuationAssessment: options.reviewCycleContinuationAssessment!
        })
    });
    if (isSuccessfulStatusSync(continuationTransition)) {
        return { route: null };
    }
    return { route: {
        status: 'BLOCKED',
        nextGate: 'task-status-sync',
        title: 'Review-cycle continuation could not clear the split-required latch.',
        reason:
            `${continuationClearance.reason}, but TASK.md status recovery failed with outcome ` +
            `${continuationTransition.outcome}. ${continuationTransition.error_message || ''} ${TASK_QUEUE_WRITE_RECOVERY}`,
        commands: [],
        missingArtifacts: [],
        presentArtifacts: options.corePresentArtifacts,
        finalReport: null
    } };
}

function suspendParentAndDecompose(
    options: TaskQueueTerminalRouteOptions,
    effects: NextStepEffectController,
    latchEvidence: SplitRequiredLatchEvidence,
    childRoute: ReturnType<typeof resolveNextUnfinishedChildRoute>
): DecomposedTransitionResult {
    return effects.run({
        kind: 'transition-split-required-parent-to-decomposed',
        summary: `Suspend ${options.taskId} parent WIP and transition its queue status to DECOMPOSED`,
        input: {
            task_id: options.taskId,
            current_status: options.taskEntry?.status || null,
            latch_artifact_sha256: latchEvidence.artifact_sha256,
            linked_child_ids: childRoute ? [childRoute.taskId] : []
        },
        preview: (): DecomposedTransitionResult => ({ outcome: 'updated', error_message: null }),
        execute: () => transitionSplitRequiredParentAfterWipSuspension({
            repoRoot: options.repoRoot,
            reviewsRoot: options.reviewsRoot,
            eventsRoot: options.eventsRoot,
            taskId: options.taskId,
            latchEvidence
        })
    });
}

/** A parent whose linked test repair children are all DONE resumes from its suspended work first. */
export function resolveCompletedFullSuiteRepairWipRestoreRoute(
    options: TaskQueueTerminalRouteOptions
): NextStepDecisionRoutePayload | null {
    if (!options.fullSuiteArtifactPath) {
        return null;
    }
    const decomposition = resolveFullSuiteRepairDecompositionState(
        options.repoRoot,
        options.taskId,
        { allowCompletedChildren: true }
    );
    const childTaskIds = decomposition.child_task_ids;
    if (
        !decomposition.ready
        || childTaskIds.some((childTaskId) => {
            const childEntry = options.taskEntries.get(childTaskId);
            return !childEntry || !isTaskQueueDoneStatus(childEntry.status);
        })
    ) {
        return null;
    }
    const evidence = readFullSuiteRepairTaskMaterializationEvidence({
        repoRoot: options.repoRoot,
        reviewsRoot: options.reviewsRoot,
        taskId: options.taskId,
        fullSuiteArtifactPath: options.fullSuiteArtifactPath,
        childTaskId: null,
        childTaskIds
    });
    if (!evidence.materialized || !evidence.wip_manifest_path) {
        return null;
    }
    try {
        // Restore needs a clean index and tracked files. Unrelated untracked paths do not prevent it.
        if (hasPossibleWorkspaceOwner(options, childTaskIds)) {
            const wait = waitForProjectOwners(options, collectTrackedChangeFiles(options.repoRoot).all, childTaskIds);
            if (wait) return wait;
        }
    } catch {
        // Preserve the restore gate's diagnostics if Git cannot be read.
    }
    const fullSuiteArtifactPath = toRepoDisplayPath(options.repoRoot, options.fullSuiteArtifactPath);
    const restoreBindingFlags =
        `--task-id "${options.taskId}" ` +
        `--full-suite-artifact-path "${fullSuiteArtifactPath}"`;
    return {
        status: 'BLOCKED',
        nextGate: 'restore-full-suite-repair-wip',
        title: 'Restore suspended task test repair WIP before resuming parent.',
        reason:
            `All linked task test repair children are DONE (${childTaskIds.join(', ')}) and materialized repair evidence is current. ` +
            'Restore the suspended parent WIP before running parent classify, compile, review, task test validation, completion, or final closeout gates. ' +
            'The restore gate validates manifest paths, artifact hashes, stale base, tracked workspace cleanliness, and untracked target conflicts before applying the parent WIP.',
        commands: [
            buildCommand(
                'Dry-run task test repair WIP restore',
                `${options.cliPrefix} gate restore-full-suite-repair-wip ${restoreBindingFlags} --manifest-path "${evidence.wip_manifest_path}" --dry-run --repo-root "."`
            ),
            buildCommand(
                'Restore task test repair WIP and resume parent',
                `${options.cliPrefix} gate restore-full-suite-repair-wip ${restoreBindingFlags} --manifest-path "${evidence.wip_manifest_path}" --repo-root "."`
            )
        ],
        missingArtifacts: [],
        finalReport: null
    };
}

export function buildContinueChildCommand(
    cliPrefix: string,
    childRoute: { taskId: string } | null
): NextStepCommand | null {
    return childRoute
        ? buildCommand(
            'Continue child task',
            `${cliPrefix} next-step "${childRoute.taskId}" --repo-root "."`
        )
        : null;
}

/**
 * A scope-budget or review-cycle latch names no children: the agent writes the root-cause work-package contract, then
 * Garda adds the rows. The command needs that agent-written path, so it is an agent step, never a composite one.
 */
function buildMaterializeLatchChildrenCommand(
    cliPrefix: string,
    taskId: string,
    latchEvidence: SplitRequiredLatchEvidence | null
): NextStepCommand | null {
    return latchEvidence?.valid && isWorkPackageContractSplitRequiredGuardKind(latchEvidence.guard_kind)
        ? attachNextStepCommandExecution(buildCommand('Materialize decomposition child rows',
            `${cliPrefix} gate materialize-decomposition-children --task-id ${quoteCommandValue(taskId)} `
            + '--work-package-contract-path "<root-cause-work-package-contract.json>" --repo-root "."'), 'agent')
        : null;
}

function isSuccessfulStatusSync(summary: { outcome: string }): boolean {
    return summary.outcome === 'updated' || summary.outcome === 'already_synced';
}

type DecomposedTransitionResult = { outcome: string; error_message: string | null; warning?: string; wait?: NextStepDecisionRoutePayload };

function transitionSplitRequiredParentAfterWipSuspension(options: {
    repoRoot: string;
    reviewsRoot: string;
    eventsRoot: string;
    taskId: string;
    latchEvidence: SplitRequiredLatchEvidence;
}): DecomposedTransitionResult {
    const lockFailure = withTaskQueueTransaction<string | null>(
        path.join(options.repoRoot, TASK_QUEUE_FILENAME), (message) => message, () => null
    );
    if (lockFailure) {
        return {
            outcome: 'write_failed',
            error_message: lockFailure
        };
    }
    const wipSuspension = suspendSplitRequiredWipBeforeDecomposition(options);
    if (wipSuspension.status === 'BLOCKED') {
        const wait = waitForSplitOwners(options, wipSuspension.outside_files);
        if (wait) return { outcome: 'waiting', error_message: null, wait };
        return {
            outcome: 'write_failed',
            error_message:
                'Parent WIP could not be captured and suspended before child routing: ' +
                (wipSuspension.violations.join('; ') || 'unknown capture violation')
        };
    }
    const transition = transitionSplitRequiredParentToDecomposed(options);
    if (wipSuspension.status !== 'STALE' || !isSuccessfulStatusSync(transition)) return transition;
    // A stale capture cannot be restored: retire it through the existing retire path; cleanup removes its files later.
    const stale = `${options.taskId} parent WIP ${wipSuspension.manifest_path} is stale `
        + `(captured at ${wipSuspension.base_commit.slice(0, 12)}, HEAD is now ${wipSuspension.head_commit.slice(0, 12)}) `
        + 'and is not restored; child tasks start from the current HEAD.';
    const retired = retireSplitRequiredWip({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        manifestPath: wipSuspension.manifest_path,
        reason: `Stale after HEAD moved from ${wipSuspension.base_commit} to ${wipSuspension.head_commit}; not restored at decomposition.`
    });
    return {
        ...transition,
        warning: retired.status === 'BLOCKED'
            ? `Warning: ${stale} Retiring it failed (${retired.violations.join('; ')}); `
                + 'retire it with the retire-split-required-wip gate.'
            : `Warning: ${stale} It was retired; the cleanup command removes its files.`
    };
}

function appendWarning(reason: string, warning: string | undefined): string {
    return warning ? `${warning} ${reason}` : reason;
}
