import * as path from 'node:path';
import { types } from 'node:util';

import { GitCommandError } from '../../core/git-helpers';
import { InvocationFileObservationChangedError } from '../../core/invocation-file-observation';
import { InvocationGitObservationError, withInvocationGitReadObservation } from '../../core/invocation-git-observation';
import { withInvocationReadObservation } from '../../core/invocation-read-observation';
import { RetryableInvocationError } from '../../core/retryable-invocation-error';
import { withTaskQueueReadSnapshot } from '../../core/task-queue-read';
import { clearWorkspacePlannedFiles, observeWorkspacePlannedFiles } from '../../core/workspace-planned-files';
import { readReviewArtifactFileSha256, withReviewArtifactReadBarrier } from '../../gate-runtime/review-artifacts';
import { withTaskIndexReadSnapshot } from '../../gate-runtime/reviews-index';
import { assertValidTaskId, withTaskTimelineReadSnapshot } from '../../gate-runtime/task-events';
import {
    withDeclaredValidationInspectionInputs,
    type DeclaredValidationInspectionInputs
} from '../project-validation/inspection-observation';
import { resolvePathInsideRepo } from '../shared/helpers';
import { resolveEventsRoot, resolveReviewsRoot } from '../task-audit/task-audit-summary-collectors';
import { getTaskModeEvidence } from '../task-mode/task-mode-evidence';
import { createDeferredWorkspaceSnapshotRequest, type WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import type { NextStepResult } from './next-step';
import { attachNextStepCompositeRecommendationContext } from './next-step-composite-recommendation-context';
import { hasCompletedEntryWithEmptyPlannedScope } from './next-step-empty-planned-scope';
import { attachNextStepHints, buildNextStepHintInputs } from './next-step-hints';
import { withNextStepCommandWorkspaceReadSnapshot } from './next-step-lifecycle-command-builders';
import {
    createNextStepResolutionContext,
    type NextStepOptions,
    type NextStepResolutionContext
} from './next-step-resolution-context';

/** Decides the next step from one resolved context, inside the read snapshots of its invocation. */
type NextStepResolver = (context: NextStepResolutionContext, workspaceRequest: WorkspaceSnapshotRequest) => NextStepResult;

/** An observation of the workspace or of Git that did not hold until the inspection ended. */
export interface RejectedObservation {
    error: Error;
    kind: 'git' | 'invocation';
    /** The declared validation inputs whose file changed. */
    inspection?: DeclaredValidationInspectionInputs;
}

/** Opens the read snapshots of one task, resolves its context in them and attaches the printed hints to the answer. */
export function resolveInReadSnapshots(options: NextStepOptions, resolve: NextStepResolver, readOnly = false): NextStepResult {
    const repoRoot = path.resolve(options.repoRoot || '.');
    const taskId = assertValidTaskId(options.taskId);
    const eventsRoot = resolvePathInsideRepo(
        resolveEventsRoot(repoRoot, options.eventsRoot),
        repoRoot,
        { allowMissing: true }
    );
    if (!eventsRoot) {
        throw new Error('EventsRoot must resolve inside repo root without symlink or junction escape.');
    }
    const reviewsRoot = resolvePathInsideRepo(
        resolveReviewsRoot(repoRoot, options.reviewsRoot),
        repoRoot,
        { allowMissing: true }
    );
    if (!reviewsRoot) {
        throw new Error('ReviewsRoot must resolve inside repo root without symlink or junction escape.');
    }
    return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => (
        withReviewArtifactReadBarrier(reviewsRoot, () => (
            withTaskIndexReadSnapshot(reviewsRoot, taskId, () => {
                // Share verified path resolution with inspection while keeping effect writes outside the observation.
                const context = withInvocationReadObservation(() => createNextStepResolutionContext({
                    ...options,
                    repoRoot,
                    taskId,
                    eventsRoot,
                    reviewsRoot
                }));
                // A completed entry can prove empty visibility directly from the verified timeline.
                // Restore other planned-source views from the task-mode artifact before binding the workspace.
                const workspaceSnapshotRequest = createDeferredWorkspaceSnapshotRequest(repoRoot, () => {
                    const emptyScopeEntrySha256 = context.taskMode && hasCompletedEntryWithEmptyPlannedScope(context)
                        ? readReviewArtifactFileSha256(context.taskModePath) : null;
                    if (emptyScopeEntrySha256) {
                        observeWorkspacePlannedFiles(repoRoot, taskId, [], '', emptyScopeEntrySha256);
                    } else if (context.taskMode) {
                        getTaskModeEvidence(repoRoot, taskId, context.taskModePath);
                    } else clearWorkspacePlannedFiles(repoRoot, taskId);
                });
                const result = withNextStepCommandWorkspaceReadSnapshot(
                    () => resolve(context, workspaceSnapshotRequest), workspaceSnapshotRequest);
                // Printed hints only: computed from already-read state after the route is final; never routing input.
                attachNextStepCompositeRecommendationContext(result, repoRoot,
                    path.relative(resolveEventsRoot(repoRoot), eventsRoot) === ''
                    && path.relative(resolveReviewsRoot(repoRoot), reviewsRoot) === '');
                return attachNextStepHints(result, buildNextStepHintInputs(context));
            })
        ), { readOnly })
    ));
}

/** Inspects without publishing; an observation that did not hold is returned instead of an answer built on it. */
export function inspectInReadSnapshots(
    options: NextStepOptions,
    resolve: NextStepResolver
): { result: NextStepResult } | { rejected: RejectedObservation } {
    const inspectedInputs = new Map<string, DeclaredValidationInspectionInputs>();
    try {
        return { result: withDeclaredValidationInspectionInputs(inspectedInputs, () => withInvocationGitReadObservation(
            () => withInvocationReadObservation(() => withTaskQueueReadSnapshot(() => resolveInReadSnapshots(options, resolve, true))))) };
    } catch (error: unknown) {
        const rejected = findRejectedObservation(error, inspectedInputs);
        if (rejected) return { rejected };
        throw error;
    }
}

function findRejectedObservation(
    error: unknown,
    inspectedInputs: ReadonlyMap<string, DeclaredValidationInspectionInputs>
): RejectedObservation | null {
    let cause: unknown = error;
    let commandFailure: GitCommandError | null = null;
    for (let depth = 0; depth < 8 && cause && typeof cause === 'object' && !types.isProxy(cause); depth++) {
        if (cause instanceof InvocationFileObservationChangedError) {
            const inspection = inspectedInputs.get(cause.filePath);
            if (inspection) return { error: cause, kind: 'invocation', inspection };
            throw cause;
        }
        if (cause instanceof RetryableInvocationError) return { error: cause, kind: 'invocation' };
        if (cause instanceof InvocationGitObservationError) return { error: cause, kind: 'git' };
        if (cause instanceof GitCommandError) commandFailure ??= cause;
        const descriptor = Object.getOwnPropertyDescriptor(cause, 'cause');
        cause = descriptor && 'value' in descriptor ? descriptor.value : null;
    }
    return commandFailure && { error: commandFailure, kind: 'git' };
}
