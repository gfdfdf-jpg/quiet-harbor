import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import {
    findRestorableReviewContexts,
    findReviewContextRecoveryCandidates,
    restoreReviewContextCopy
} from '../review/review-artifact-recovery';
import { buildCommand } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { NextStepEffectPlanStaleError, type NextStepEffectController } from './next-step-effects';
import { buildPendingNextStepEffectRoute } from './next-step-pending-effect-route';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';

/** What the timeline still proves about review contexts whose files are damaged or lost. */
export interface ReviewContextRecovery {
    /** Authenticated digests of the damaged contexts, by review type. */
    recordedSha256: ReadonlyMap<string, string>;
    /** Reviews whose launch was already prepared on that recorded context. */
    preparedAttempts: ReadonlySet<string>;
    /** An authenticated copy will be restored, so routing has to run again on it. */
    scheduled: boolean;
}

/**
 * Register recovery after earlier planned effects and stop at their shared barrier. A restored file is
 * published only after the read snapshot closes, then navigation inspects the original checks again.
 */
export function scheduleReviewContextRecovery(
    { repoRoot, eventsRoot, taskId }: NextStepResolutionContext,
    effects: NextStepEffectController,
    reviewStates: readonly ReviewArtifactState[]
): ReviewContextRecovery {
    const recordedSha256 = new Map<string, string>();
    const preparedAttempts = new Set<string>();
    let scheduled = false;
    const damaged = reviewStates.filter(state => !state.contextCurrent || (state.receiptExists && !state.receiptContractCurrent)
        || (!state.receiptExists && state.contextExists));
    const candidates = damaged.length
        ? findReviewContextRecoveryCandidates({ repoRoot, eventsRoot, taskId, states: damaged }) : [];
    for (const { state, sha256, copyAvailable, launchPrepared } of candidates) {
        recordedSha256.set(state.reviewType, sha256);
        if (launchPrepared) preparedAttempts.add(state.reviewType);
        if (!copyAvailable) continue;
        scheduled = true;
        const damagedSha256 = readReviewArtifactFileSha256(state.contextPath);
        effects.run({
            kind: 'restore-review-context-copy',
            summary: `Restore the authenticated ${state.reviewType} review context`,
            input: { task_id: taskId, review_type: state.reviewType, context_sha256: sha256, damaged_sha256: damagedSha256 },
            preview: () => false,
            executeAfterReadBarrier: true,
            execute: () => {
                const current = findRestorableReviewContexts({ repoRoot, eventsRoot, taskId, states: [state] });
                if (!current.some(candidate => candidate.sha256 === sha256)
                    || !restoreReviewContextCopy({ repoRoot, taskId, reviewType: state.reviewType, contextPath: state.contextPath },
                        sha256, damagedSha256)) {
                    throw new NextStepEffectPlanStaleError('Review-context recovery evidence changed. Rerun next-step inspection.');
                }
                return true;
            }
        });
    }
    return { recordedSha256, preparedAttempts, scheduled };
}

/** Planned effects, a scheduled recovery among them, run before any later decision reads the state they change. */
export function resolvePlannedEffectRoute(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    { scheduled }: ReviewContextRecovery,
    navigatorCommand: string
): NextStepDecisionRoutePayload | null {
    return buildPendingNextStepEffectRoute(context, effects)
        ?? (scheduled ? buildRestoredContextRecheckRoute(navigatorCommand) : null);
}

function buildRestoredContextRecheckRoute(navigatorCommand: string): NextStepDecisionRoutePayload {
    return { status: 'BLOCKED', nextGate: 'next-step',
        title: 'Recheck the restored review context.', reason: 'The guarded recovery is ready to publish.',
        commands: [buildCommand('Rerun next-step', navigatorCommand)] };
}
