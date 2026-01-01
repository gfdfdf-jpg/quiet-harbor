import { countNextStepWork } from '../../core/next-step-measurement';
import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { invalidateIndex } from '../../gate-runtime/reviews-index';
import type { AppendTaskEventResult } from '../../gate-runtime/task-events';
import { publishClosedReviewHistory, type PublishClosedReviewInput } from './review-closed-cycle-storage';

export { makeClosedReviewBinding } from './review-closed-cycle-storage';

/** Deliberate authorized producer invalidation, after the complete native index owner finished. */
export function prepareClosedReviewCurrentIndex(repoRoot: string): void {
    // Native invalidation takes its existing index lock. Absence selects native rebuild parity;
    // it never ignores a pre-existing valid cache omission in a reader.
    invalidateIndex(joinOrchestratorPath(repoRoot, 'runtime/reviews'));
}

export type ClosedReviewGateKind = 'record' | 'reuse' | 'restart' | 'preflight' | 'task-mode';
export interface ClosedReviewGateCaptureRequest { repoRoot: string; taskId: string; kind: ClosedReviewGateKind; sourceEventSha256: string; }
/** Native producer boundary: the canonical verified pass supplies query/append state,
 * plus source authentication via validateClosedReviewOutcome and full gate-only replay.
 * MUST be wired as a required native dependency (not an optional test-only callback).
 * The capture may use an already verified producer prefix, never an unchecked tail.
 */
export type ClosedReviewGateCapture = (request: ClosedReviewGateCaptureRequest) => PublishClosedReviewInput;
/** The native owner has already completed all of its original checks and effects.
 * This boundary contains only NEW optional acceleration work; never wrap native admission in it.
 */
export function publishClosedReviewAfterGate(capture: ClosedReviewGateCapture, request: Omit<ClosedReviewGateCaptureRequest, 'sourceEventSha256'>,
    admitted: AppendTaskEventResult): AppendTaskEventResult | null {
    try {
        const sourceEventSha256 = admitted.integrity?.event_sha256;
        if (!admitted.canonical_committed || !sourceEventSha256) return null;
        const input = capture({ ...request, sourceEventSha256 });
        if (input.repoRoot !== request.repoRoot || input.binding.task_id !== request.taskId || input.query.source.sha256 !== sourceEventSha256)
            throw new Error('Native review-history source capture selected another gate event.');
        const expectedTypes: Record<ClosedReviewGateKind, readonly string[]> = { record: ['REVIEW_RECORDED'], reuse: ['REVIEW_RECORDED'],
            restart: ['REVIEW_CYCLE_RESTARTED', 'COHERENT_CYCLE_RESTARTED'], preflight: ['PREFLIGHT_CLASSIFIED'],
            'task-mode': ['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED'] };
        if (!expectedTypes[request.kind].includes(input.query.sourceEventType)) throw new Error('Native history source event has wrong kind.');
        const published = publishClosedReviewHistory(input);
        prepareClosedReviewCurrentIndex(request.repoRoot);
        return published;
    } catch {
        // Storage retains its transaction rollback and canonical append preconditions.
        // No proof/result is fabricated: current query/file/HMAC checks decide any future read.
        countNextStepWork('closed-review-summary:publication-unavailable');
        return null;
    }
}
