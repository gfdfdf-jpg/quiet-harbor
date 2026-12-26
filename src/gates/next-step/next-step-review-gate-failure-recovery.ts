import * as fs from 'node:fs';

import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { getReviewExecutionDependencies, type EffectiveReviewExecutionPolicyMode } from '../../core/review-execution-policy';
import { findLostReviewGateEvidence } from '../review/review-artifact-recovery';
import type { ReviewCoverageContract } from '../review/review-coverage-ledger';
import { getReviewOutputTerminalCaseViolations } from '../review/validation-terminal';
import type { ReviewArtifactState } from './next-step-review-artifact-types';
import {
    getIndexedLatestReviewEventSequence,
    getLatestReviewContextReuseAcceptedSequence,
    readReviewTimelineEvents
} from './next-step-review-event-sequences';
import { reviewStateHasSatisfiedEvidence } from './next-step-review-state-evidence';
import {
    getLatestTaskSequenceForEventTypes,
    getTimelineEventTaskSequence,
    readImmutableTaskTimelineEventLikes,
    withNextStepReviewEvidenceSnapshot
} from './next-step-review-timeline-evidence';

/** The inputs a refused review gate is judged on. */
interface ReviewGateFailureInputs {
    repoRoot: string;
    eventsRoot: string;
    taskId: string;
    requiredReviewTypes: string[];
    requiredReviews: Record<string, boolean>;
    policyMode: EffectiveReviewExecutionPolicyMode;
    reviewStates: readonly ReviewArtifactState[];
    preflight?: Record<string, unknown> | null;
}

/** What the recorded refusal of the review gate needs before the gate can run again. */
type ReviewGateFailureRecovery = { kind: 'dependency-order'; violation: string } | {
    kind: 'lost-review-evidence'; violation: string; reviewType: string | null;
} | {
    kind: 'review-output-terminal'; violation: string; reviewType: string;
} | {
    kind: 'stale-upstream'; downstreamReviewType: string; upstreamState: ReviewArtifactState; upstreamReviewType: string;
    latestReviewGateFailureSequence: number;
};

export function findReviewGateStaleUpstreamRecovery(params: ReviewGateFailureInputs): ReviewGateFailureRecovery | null {
    const { eventsRoot, taskId } = params;
    return withNextStepReviewEvidenceSnapshot(eventsRoot, taskId, () => {
        const failureSequence = getOpenReviewGateFailureSequence(eventsRoot, taskId);
        if (failureSequence == null) {
            return null;
        }
        const failure = readImmutableTaskTimelineEventLikes(eventsRoot, taskId, 'REVIEW_GATE_FAILED', 'trimmed')
            .find(event => getTimelineEventTaskSequence(event) === failureSequence);
        // The dependency validator checks all phases since the cycle boundary. Rebinding either context cannot
        // remove an earlier invalid launch order; only a fresh ordered cycle can recover lost upstream evidence.
        const failureDetails = isPlainRecord(failure?.details) ? failure.details : {};
        const orderViolation = getStringArrayField(failureDetails.violations).find(violation =>
            /^Required review '[^']+' started before upstream review '[^']+' completed\. Downstream review dependency order is invalid\.$/u.test(violation));
        if (orderViolation) return { kind: 'dependency-order', violation: orderViolation };
        const lostEvidence = findLostReviewGateEvidence(getStringArrayField(failureDetails.violations));
        if (lostEvidence) {
            return resolveLostReviewEvidenceRecovery(params, lostEvidence, failureSequence);
        }
        if (latestReviewGateFailureIsAuthorshipAttestationOnly(eventsRoot, taskId, failureSequence)) {
            return null;
        }
        return findTerminalReviewOutputRecovery(params) ?? findStaleUpstreamRecovery(params, failureSequence);
    });
}

/** The latest refusal of the review gate, unless a later gate pass or compile already replaced it. */
function getOpenReviewGateFailureSequence(eventsRoot: string, taskId: string): number | null {
    const failureSequence = getLatestTaskSequenceForEventTypes(eventsRoot, taskId, ['REVIEW_GATE_FAILED']);
    if (failureSequence == null) {
        return null;
    }
    const passSequence = getLatestTaskSequenceForEventTypes(
        eventsRoot, taskId, ['REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE']
    );
    if (passSequence != null && passSequence > failureSequence) {
        return null;
    }
    const compileSequence = getLatestTaskSequenceForEventTypes(eventsRoot, taskId, ['COMPILE_GATE_PASSED']);
    return compileSequence == null || failureSequence <= compileSequence ? null : failureSequence;
}

function resolveLostReviewEvidenceRecovery(
    { eventsRoot, taskId, requiredReviewTypes }: Pick<ReviewGateFailureInputs, 'eventsRoot' | 'taskId' | 'requiredReviewTypes'>,
    lostEvidence: string,
    failureSequence: number
): ReviewGateFailureRecovery | null {
    // Match the generated filename, not a lane prefix or a similarly named ancestor directory.
    const reviewType = requiredReviewTypes.find(reviewType => {
        const prefix = `${taskId}-${reviewType}-`;
        if (lostEvidence.includes(`${prefix}review-context.json'.`)
            || lostEvidence.includes(`${prefix}findings-disposition.json' `)) return true;
        return lostEvidence.split(`${prefix}findings-disposition-`).slice(1)
            .some(suffix => /^[0-9a-f]{64}\.json' /u.test(suffix));
    }) ?? null;
    const events = readReviewTimelineEvents(eventsRoot, taskId);
    // An evidence-only restart retains compile. A replacement result must be validated by the review gate,
    // rather than applying the old gate refusal to that new result and restarting the lane forever.
    if (reviewType && (getIndexedLatestReviewEventSequence(events, 'REVIEW_RECORDED', reviewType) ?? -1)
        > failureSequence) return null;
    return { kind: 'lost-review-evidence', violation: lostEvidence, reviewType };
}

/**
 * A recorded terminal review whose own output leaves its case obligations open cannot be repaired by
 * rebinding another lane; read it with the gate's own check before guessing a stale upstream binding.
 */
function findTerminalReviewOutputRecovery(
    { repoRoot, requiredReviewTypes, reviewStates, preflight }:
        Pick<ReviewGateFailureInputs, 'repoRoot' | 'requiredReviewTypes' | 'reviewStates' | 'preflight'>
): ReviewGateFailureRecovery | null {
    if (!preflight) return null;
    for (const state of reviewStates) {
        // A review whose scope is no longer current is repeated by its own stale-scope route, not named here.
        if (!requiredReviewTypes.includes(state.reviewType) || !state.artifactExists || !state.contextExists
            || !state.ready || !state.domainScopeCurrent) continue;
        let violations: string[];
        try {
            const context = JSON.parse(fs.readFileSync(state.contextPath, 'utf8')) as Record<string, unknown>;
            violations = getReviewOutputTerminalCaseViolations({ repoRoot, preflight,
                reviewType: state.reviewType, coverageContract: context.coverage_contract as ReviewCoverageContract | undefined,
                content: fs.readFileSync(state.artifactPath, 'utf8') });
        } catch { continue; }
        if (violations.length) return { kind: 'review-output-terminal', reviewType: state.reviewType,
            violation: violations.join(' ') };
    }
    return null;
}

/** A finished review whose finished upstream review was not accepted again since the gate refused. */
function findStaleUpstreamRecovery(
    params: Omit<ReviewGateFailureInputs, 'preflight'>,
    failureSequence: number
): ReviewGateFailureRecovery | null {
    const { repoRoot, eventsRoot, taskId } = params;
    const timelineEvents = readReviewTimelineEvents(eventsRoot, taskId);
    const stateByReviewType = new Map(params.reviewStates.map((state) => (countNextStepWork('visit:next-step-review-evidence:500'), [state.reviewType, state])));
    for (const downstreamReviewType of params.requiredReviewTypes) {
        countNextStepWork('visit:next-step-review-evidence:501');
        const downstreamState = stateByReviewType.get(downstreamReviewType);
        if (!downstreamState || !reviewStateHasSatisfiedEvidence(repoRoot, eventsRoot, taskId, downstreamState)) {
            continue;
        }
        const upstreamReviewTypes = getReviewExecutionDependencies(
            downstreamReviewType,
            params.requiredReviews,
            params.policyMode
        );
        for (const upstreamReviewType of upstreamReviewTypes) {
            countNextStepWork('visit:next-step-review-evidence:511');
            const upstreamState = stateByReviewType.get(upstreamReviewType);
            if (
                !upstreamState
                || !upstreamState.ready
                || !upstreamState.domainScopeCurrent
                || upstreamState.reusedExistingReview
                || !reviewStateHasSatisfiedEvidence(repoRoot, eventsRoot, taskId, upstreamState)
            ) {
                continue;
            }
            const acceptedContextSequence = getLatestReviewContextReuseAcceptedSequence(timelineEvents, upstreamState);
            if (acceptedContextSequence != null && acceptedContextSequence > failureSequence) {
                continue;
            }
            return {
                kind: 'stale-upstream',
                downstreamReviewType,
                upstreamState,
                upstreamReviewType,
                latestReviewGateFailureSequence: failureSequence
            };
        }
    }
    return null;
}

function getStringArrayField(value: unknown): string[] {
    return Array.isArray(value)
        ? value.map((entry) => (countNextStepWork('visit:next-step-review-evidence:250'), String(entry || '').trim())).filter(Boolean)
        : [];
}

function latestReviewGateFailureIsAuthorshipAttestationOnly(
    eventsRoot: string,
    taskId: string,
    latestReviewGateFailureSequence: number
): boolean {
    const event = readImmutableTaskTimelineEventLikes(eventsRoot, taskId, 'REVIEW_GATE_FAILED', 'trimmed')
        .find((candidate) => (countNextStepWork('visit:next-step-review-evidence:259'), (
            String(candidate.event_type || '').trim() === 'REVIEW_GATE_FAILED'
            && getTimelineEventTaskSequence(candidate) === latestReviewGateFailureSequence
        )));
    if (!event || !isPlainRecord(event.details)) {
        return false;
    }
    const details = event.details;
    const attestation = isPlainRecord(details.review_authorship_attestation)
        ? details.review_authorship_attestation
        : null;
    if (!attestation) {
        return false;
    }
    const status = String(attestation.status || '').trim().toUpperCase();
    if (!status || ['PASSED', 'NOT_REQUIRED'].includes(status)) {
        return false;
    }
    const violations = [
        ...getStringArrayField(details.violations),
        ...getStringArrayField(attestation.violations)
    ];
    return violations.length > 0
        && violations.every((violation) => (countNextStepWork('visit:next-step-review-evidence:283'), /\bReview authorship attestation\b/i.test(violation)));
}
