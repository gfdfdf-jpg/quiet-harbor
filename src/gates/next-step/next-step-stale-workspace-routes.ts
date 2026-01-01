import {
    attachClassifyChangeExecution,
    attachNextStepCommandExecution,
    attachReturnedReviewOperation,
    type NextStepCommandOperation,
    type NextStepReviewerBookkeepingOperation
} from './next-step-command-execution';
import { buildCommand } from './next-step-command-formatters';
import type { NextStepPreGuardRoutingOptions, NextStepPreReviewRoute } from './next-step-pre-review-routing';

/** A recorded failed review whose fix changed the workspace. */
export interface FailedReviewRemediationRestart {
    reviewType: string;
    verdictToken: string;
    restartReviewCycleCommand: string;
    closedCycleRestart?: {
        boundary: string;
        command: string;
        requiresApproval?: boolean;
    } | null;
    expandedNonTestFiles?: string[];
}

/** The workspace changed after REVIEW_GATE_PASSED without an authenticated remediation transition. */
export interface WriteAfterReviewGate {
    changedFiles: readonly string[];
    detail: string;
    approvedRestartCommand: string;
    /** restart-review-cycle when a passed review baseline measures the change, else the coherent restart. */
    approvedRestartGate?: 'restart-review-cycle' | 'restart-coherent-cycle';
    originReviewType?: string;
}

export interface WorkspaceRefreshRecovery {
    nextGate: string;
    reason: string;
    command: string;
    title?: string;
    label?: string;
    operation?: NextStepCommandOperation | null;
    /** Set when the recovery first records a finished review. */
    returnedReview?: NextStepReviewerBookkeepingOperation | null;
    /** Commands that are already bound to their typed step. */
    commands?: NextStepPreReviewRoute['commands'];
}

/** Restarts the review cycle, or the coherent cycle once this one crossed a closed review boundary. */
export function buildFailedReviewRemediationRestartRoute(
    remediation: FailedReviewRemediationRestart,
    staleReason: string
): NextStepPreReviewRoute {
    if (remediation.closedCycleRestart) {
        return {
            status: 'BLOCKED',
            nextGate: 'restart-coherent-cycle',
            title: 'Restart the closed coherent task cycle.',
            reason:
                `${staleReason} ` +
                `The stale scope follows a recorded failed '${remediation.reviewType}' review verdict ` +
                `'${remediation.verdictToken}', but the current cycle already crossed ` +
                `${remediation.closedCycleRestart.boundary}. restart-review-cycle cannot reopen that closed boundary; ` +
                'restart the coherent cycle from task entry before rebuilding compile and review evidence.'
                + (remediation.closedCycleRestart.requiresApproval
                    ? ' That new review cycle runs only after the user approves it: tell the user, and fill in the approval '
                        + 'time only after the user says yes.' : ''),
            commands: [
                buildCommand('Restart coherent cycle', remediation.closedCycleRestart.command)
            ]
        };
    }
    return {
        status: 'BLOCKED',
        nextGate: 'restart-review-cycle',
        title: `Restart failed '${remediation.reviewType}' review remediation cycle.`,
        reason:
            `${staleReason} ` +
            `The stale scope follows a recorded failed '${remediation.reviewType}' review verdict '${remediation.verdictToken}'. ` +
            ((remediation.expandedNonTestFiles || []).length > 0
                ? `The fix expands non-test scope: ${remediation.expandedNonTestFiles?.join(', ')}. ` +
                    'restart-review-cycle binds the expanded scope and requires every review in FULL. '
                : '') +
            'Use restart-review-cycle as the cheapest valid recovery path: it preserves the current task-mode authorization, ' +
            'runs any missing startup diagnostics before refreshing preflight, reloads POST_PREFLIGHT rules, reruns compile, ' +
            'and rebuilds the affected review context before downstream reviewers. This avoids a standalone classify-change ' +
            'that would refresh preflight after REVIEW_PHASE_STARTED and only later be rejected by coherent-cycle ordering. ' +
            'The current cycle has not crossed a closed review boundary, so this command is directly executable.',
        commands: [
            buildCommand('Restart failed-review remediation cycle', remediation.restartReviewCycleCommand)
        ]
    };
}

/**
 * Operator decision: a write after the reviews passed does not start a new review cycle by itself.
 * The task is almost finished; the agent reverts and keeps closing, or asks the user to approve a restart.
 */
export function buildWriteAfterReviewGateRoute(write: WriteAfterReviewGate): NextStepPreReviewRoute {
    const measured = write.approvedRestartGate === 'restart-review-cycle';
    return {
        status: 'BLOCKED',
        nextGate: measured ? 'restart-review-cycle' : 'restart-coherent-cycle',
        decision: 'agent',
        title: 'Revert the change made after the reviews passed, then continue closing.',
        reason:
            'Files changed after the required reviews passed (REVIEW_GATE_PASSED)'
            + (write.changedFiles.length ? `; files in the current diff: ${write.changedFiles.join(', ')}` : '')
            + `. ${write.detail} The task is almost finished: revert that change and rerun next-step to continue closing. `
            + (measured
                ? 'Keeping it starts a new review cycle, measured against the authenticated '
                    + `'${write.originReviewType}' review baseline like a change before the review gate: a review the change `
                    + 'does not reach keeps its result, a small fix inside a review\'s scope repeats it in DELTA, a large fix in '
                    + 'FULL, documents repeat nothing, and a change that cannot be authenticated or classified repeats every '
                    + 'review in FULL. '
                : 'Keeping it starts a new review cycle in which every required review runs again, which is very expensive. ')
            + 'If the change is truly necessary, tell the user and ask for approval; run the command below only after the user '
            + 'approves, with the time of that approval. Do not fill in the approval yourself.',
        commands: [buildCommand('Only after the user approves a new review cycle', write.approvedRestartCommand)]
    };
}

/** Routes a changed workspace that neither a failed review nor a passed review gate owns to its preflight refresh. */
export function resolveWorkspaceRefreshRoute(options: Pick<NextStepPreGuardRoutingOptions,
    'workspaceReadiness' | 'workspaceRefreshCommand' | 'workspaceRefreshArguments' | 'workspaceRefreshRecovery'
    | 'coherentCycleReadiness' | 'expectedRedTestFirst'>
): NextStepPreReviewRoute {
    const { workspaceReadiness, workspaceRefreshRecovery: recovery, coherentCycleReadiness: coherentCycle } = options;
    if (recovery) {
        return {
            status: 'BLOCKED',
            nextGate: recovery.nextGate,
            title: recovery.title || 'Prepare the diagnostic sequence before refreshing workspace scope.',
            reason: `${recovery.reason} ${workspaceReadiness.reason}`,
            commands: recovery.commands ?? [buildWorkspaceRecoveryCommand(recovery)]
        };
    }

    if (!coherentCycle.ready && !coherentCycle.pendingRedPreflightSuperseded) {
        return {
            status: 'BLOCKED',
            nextGate: 'restart-coherent-cycle',
            title: 'Restore the coherent cycle before refreshing workspace scope.',
            reason: `${coherentCycle.reason} ${workspaceReadiness.reason}`,
            commands: coherentCycle.command ? [buildCommand('Restart coherent cycle', coherentCycle.command)] : []
        };
    }

    if (workspaceReadiness.awaitingMaterializedPlannedScope) {
        const expectedRed = options.expectedRedTestFirst;
        return {
            status: 'BLOCKED',
            nextGate: 'materialize-planned-scope',
            title: expectedRed?.title ?? 'Materialize planned task changes before refreshing preflight.',
            reason: expectedRed?.reason ?? workspaceReadiness.reason,
            commands: expectedRed ? [expectedRed.command] : []
        };
    }

    return {
        status: 'BLOCKED',
        nextGate: 'classify-change',
        title: 'Refresh preflight for the current workspace.',
        reason: workspaceReadiness.reason,
        commands: [
            attachClassifyChangeExecution(
                buildCommand('Refresh preflight', options.workspaceRefreshCommand), options.workspaceRefreshArguments
            )
        ]
    };
}

function buildWorkspaceRecoveryCommand(recovery: WorkspaceRefreshRecovery): NextStepPreReviewRoute['commands'][number] {
    const command = buildCommand(recovery.label || 'Refresh current task cycle', recovery.command);
    const { operation } = recovery;
    return attachReturnedReviewOperation(
        operation ? attachNextStepCommandExecution(command, 'mechanical', operation) : command, recovery.returnedReview
    );
}
