import * as path from 'node:path';

import { countNextStepWork } from '../../core/next-step-measurement';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { readTaskTimelineJsonlEntries } from '../../gate-runtime/timeline/task-events-helpers';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { evaluateHiddenReviewTimingTrust, stripReviewTimingProvenanceTimestamps } from '../review/review-timing-trust';
import {
    validateStrictReusedReviewEvidence,
    type ReviewReuseTelemetryEventLike
} from '../review-reuse/review-reuse-telemetry';
import { fileExists } from './next-step-review-artifact-files';
import type { ReviewArtifactState } from './next-step-review-artifact-types';
import { getIndexedLatestReviewEventSequence, readReviewTimelineEvents } from './next-step-review-event-sequences';
import { timelineHasDelegatedReviewInvocationAttestation } from './next-step-review-invocation-evidence';
import {
    getLatestTaskSequenceForEventTypes,
    getTimelineEventTaskSequence,
    readImmutableTaskTimelineEventLikes,
    withNextStepReviewEvidenceSnapshot
} from './next-step-review-timeline-evidence';

export function timelineHasReviewReuseRecordedAfterCompile(
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState
): boolean {
    return withNextStepReviewEvidenceSnapshot(
        eventsRoot,
        taskId,
        () => validateStrictReviewReuseForState(eventsRoot, taskId, state).valid
    );
}

export function readCompleteReviewTimelineEvidence(eventsRoot: string, taskId: string): {
    events: readonly ReviewReuseTelemetryEventLike[];
    latestCompileSequence: number | null;
} | null {
    // Reuse references historical proof and invocation timing outside the recent tail.
    // The authenticated snapshot reader bounds bytes and parsed structure for the full history.
    const file = path.join(eventsRoot, `${taskId}.jsonl`);
    const indexed = readInvocationVerifiedEventIndex(file, taskId);
    if (indexed) {
        return { events: indexed.events, latestCompileSequence: indexed.latestCompileSequence };
    }
    const events: ReviewReuseTelemetryEventLike[] = [];
    let latestCompileSequence: number | null = null;
    for (const entry of readTaskTimelineJsonlEntries(file)) {
        countNextStepWork('visit:next-step-review-evidence:63');
        if (!entry.record) return null;
        events.push(entry.record);
        if (entry.record.event_type === 'COMPILE_GATE_PASSED') {
            const sequence = getTimelineEventTaskSequence(entry.record);
            if (sequence != null) latestCompileSequence = Math.max(latestCompileSequence ?? 0, sequence);
        }
    }
    return { events, latestCompileSequence };
}

function validateStrictReviewReuseForState(
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState
): ReturnType<typeof validateStrictReusedReviewEvidence> {
    if (
        !state.reusedExistingReview
        || !state.receiptExists
        || !state.contextExists
        || (!state.contextCurrent && !state.domainScopeCurrent)
        || !state.artifactExists
    ) {
        return { valid: false, reason: 'reused review evidence is not current or complete' };
    }
    const reviewContextSha256 = readReviewArtifactFileSha256(state.contextPath);
    const reviewArtifactSha256 = readReviewArtifactFileSha256(state.artifactPath);
    if (!reviewContextSha256 || !reviewArtifactSha256) {
        return { valid: false, reason: 'reused review evidence cannot be bound to current compile telemetry' };
    }
    const repoRoot = path.resolve(eventsRoot, '..', '..', '..');
    const timeline = readCompleteReviewTimelineEvidence(eventsRoot, taskId);
    if (!timeline) {
        return { valid: false, reason: 'reused review timeline contains malformed historical JSON' };
    }
    if (timeline.latestCompileSequence == null) {
        return { valid: false, reason: 'reused review evidence cannot be bound to current compile telemetry' };
    }
    return validateStrictReusedReviewEvidence({
        repoRoot,
        taskId,
        reviewType: state.reviewType,
        events: timeline.events,
        receiptPath: state.receiptPath,
        reviewContextSha256,
        reviewContextReuseSha256: state.receiptReviewContextReuseSha256,
        reviewTreeStateSha256: state.receiptReviewTreeStateSha256,
        reviewScopeSha256: state.receiptReviewScopeSha256,
        codeScopeSha256: state.receiptCodeScopeSha256,
        reviewArtifactSha256,
        reusedFromReceiptPath: state.reusedFromReceiptPath,
        reusedFromReceiptSha256: state.reusedFromReceiptSha256,
        reusedFromReviewContextSha256: state.reusedFromReviewContextSha256,
        reusedFromReviewContextReuseSha256: state.reusedFromReviewContextReuseSha256,
        reusedFromReviewTreeStateSha256: state.reusedFromReviewTreeStateSha256,
        reusedFromReviewScopeSha256: state.reusedFromReviewScopeSha256,
        reusedFromCodeScopeSha256: state.reusedFromCodeScopeSha256,
        reviewerExecutionMode: state.reviewerProvenance?.reviewer_execution_mode || null,
        reviewerIdentity: state.reviewerIdentity,
        reviewerProvenance: state.reviewerProvenance as unknown as Record<string, unknown> | null,
        latestCompileTaskSequence: timeline.latestCompileSequence
    });
}

function getStrictReusedReviewRecordedDetailsForTimingTrust(
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState
): Record<string, unknown> | null {
    const validation = validateStrictReviewReuseForState(eventsRoot, taskId, state);
    return validation.valid ? validation.historicalReviewRecordedDetails : null;
}

/**
 * The result gate writes the review files first and its event last. A process stopped in between leaves complete files
 * that no downstream gate accepts, so the lane is recorded again instead of counting as finished.
 */
export function isReviewResultRecordingInterrupted(eventsRoot: string, taskId: string, state: ReviewArtifactState): boolean {
    // Only the result gate writes the receipt copy named by its digest.
    const receiptSha256 = readReviewArtifactFileSha256(state.receiptPath);
    if (!receiptSha256 || !fileExists(state.receiptPath.replace(/\.json$/u, `-${receiptSha256}.json`))) return false;
    const { reviewType } = state;
    const events = readReviewTimelineEvents(eventsRoot, taskId);
    const completed = getIndexedLatestReviewEventSequence(events, 'REVIEWER_LAUNCH_COMPLETED', reviewType);
    return completed != null && completed > (getIndexedLatestReviewEventSequence(events, 'REVIEW_RECORDED', reviewType) ?? -1);
}

export function reviewStateHasSatisfiedEvidence(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState
): boolean {
    return withNextStepReviewEvidenceSnapshot(eventsRoot, taskId, () => {
        if (!state.ready) {
            return false;
        }
        if (getHiddenReviewTimingTrustRemediation(eventsRoot, taskId, state)) {
            return false;
        }
        if (
            state.reviewFindingsDisposition
            && state.reviewFindingsDisposition.counts_by_action.create_follow_up > 0
            && !state.reviewFindingsFollowUpSatisfied
            && state.reviewFollowUpMaterializationMode !== 'grouped_by_parent'
        ) {
            return false;
        }
        if (state.reusedExistingReview) {
            return timelineHasReviewReuseRecordedAfterCompile(eventsRoot, taskId, state);
        }
        if (state.domainScopeCurrent && !state.contextCurrent) {
            return false;
        }
        return !isReviewResultRecordingInterrupted(eventsRoot, taskId, state)
            && timelineHasDelegatedReviewInvocationAttestation(repoRoot, eventsRoot, taskId, state);
    });
}

export function getHiddenReviewTimingTrustRemediation(
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState
): string | null {
    return withNextStepReviewEvidenceSnapshot(eventsRoot, taskId, () => {
        const completeTimeline = state.reusedExistingReview
            ? readCompleteReviewTimelineEvidence(eventsRoot, taskId)
            : null;
        const timelineEvents = completeTimeline?.events
            ?? readImmutableTaskTimelineEventLikes(eventsRoot, taskId, 'REVIEWER_INVOCATION_ATTESTED', 'normalized');
        const latestCompileSequence = completeTimeline
            ? completeTimeline.latestCompileSequence
            : getLatestTaskSequenceForEventTypes(eventsRoot, taskId, ['COMPILE_GATE_PASSED']);
        const strictReusedReviewRecordedDetails = state.reusedExistingReview
            ? getStrictReusedReviewRecordedDetailsForTimingTrust(eventsRoot, taskId, state)
            : null;
        if (state.reusedExistingReview && !strictReusedReviewRecordedDetails) {
            return null;
        }
        const timingTrust = evaluateHiddenReviewTimingTrust({
            reviewType: state.reviewType,
            reusedExistingReview: state.reusedExistingReview,
            reviewerProvenance: stripReviewTimingProvenanceTimestamps(state.reviewerProvenance),
            reviewResultRecordedAtUtc: state.reviewResultRecordedAtUtc,
            recordedAtUtc: state.recordedAtUtc,
            reviewOutputSourceMtimeUtc: state.reviewOutputSourceMtimeUtc,
            strictReusedReviewRecordedDetails,
            timelineEvents,
            latestCompileSequence
        });
        return timingTrust.trusted ? null : timingTrust.message;
    });
}

function isReviewFailTokenViolation(state: ReviewArtifactState, violation: string): boolean {
    return Boolean(
        state.failed
        && state.failToken
        && violation.includes(`review artifact contains fail token '${state.failToken}'`)
    );
}

function isFailedReviewOutcomeViolation(state: ReviewArtifactState, violation: string): boolean {
    return isReviewFailTokenViolation(state, violation)
        || Boolean(
            state.failed
            && violation.includes('review artifact contains active findings in findings JSON')
        )
        || Boolean(
            state.failed
            && violation.includes('review findings validation artifact contains active findings')
        )
        || Boolean(
            state.failed
            && violation.includes('review findings validation artifact contains fix_now findings or residual risks')
        )
        || Boolean(
            state.failed
            && violation.includes('review findings validation artifact is rejected')
        );
}

export function reviewStateHasCurrentRecordedEvidence(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState
): boolean {
    return withNextStepReviewEvidenceSnapshot(eventsRoot, taskId, () => {
        if (!state.contextExists || !state.artifactExists || !state.receiptExists) {
            return false;
        }
        const nonVerdictViolations = state.violations.filter(
            (violation) => (countNextStepWork('visit:next-step-review-evidence:358'), !isFailedReviewOutcomeViolation(state, violation))
        );
        if (nonVerdictViolations.length > 0) {
            return false;
        }
        if (getHiddenReviewTimingTrustRemediation(eventsRoot, taskId, state)) {
            return false;
        }
        if (state.reusedExistingReview) {
            return timelineHasReviewReuseRecordedAfterCompile(eventsRoot, taskId, state);
        }
        if (state.domainScopeCurrent && !state.contextCurrent && !state.failed) {
            return false;
        }
        return !isReviewResultRecordingInterrupted(eventsRoot, taskId, state)
            && timelineHasDelegatedReviewInvocationAttestation(repoRoot, eventsRoot, taskId, state);
    });
}
