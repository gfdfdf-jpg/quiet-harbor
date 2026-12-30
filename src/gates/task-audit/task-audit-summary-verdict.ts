import * as path from 'node:path';
import { readInvocationPathObservation } from '../../core/invocation-file-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { PROJECT_MEMORY_IMPACT_ASSESSED_EVENT, type ProjectMemoryImpactLifecycleEvidence } from '../project-memory-impact';
import type { BlockerEntry, FinalCloseoutReviewIntegrityAttestation, GateOutcome } from './task-audit-summary-collectors';
import type { AuditTimeline } from './task-audit-summary-cycle';
import type { PointInTimeSnapshot, TaskAuditSummaryResult } from './task-audit-summary-types';

type AuditStatus = TaskAuditSummaryResult['status'];

export interface AuditVerdictFacts {
    /** Shared with the result: settling the status completes this list. */
    blockers: BlockerEntry[];
    completionPassed: boolean;
    pointInTimeSnapshot: PointInTimeSnapshot;
    supportingGateGaps: readonly string[];
    reviewIntegrityBlocker: BlockerEntry | null;
}

const SUPPORTING_LIFECYCLE_ANCHOR_EVENTS = new Set([
    'HANDSHAKE_DIAGNOSTICS_RECORDED',
    'SHELL_SMOKE_PREFLIGHT_RECORDED',
    'PREFLIGHT_CLASSIFIED',
    'COMPILE_GATE_PASSED',
    'REVIEW_PHASE_STARTED',
    'REVIEW_GATE_PASSED',
    'REVIEW_GATE_PASSED_WITH_OVERRIDE',
    'DOC_IMPACT_ASSESSED',
    PROJECT_MEMORY_IMPACT_ASSESSED_EVENT
]);

/** Gates other than completion that lack a PASS although the timeline proves the lifecycle started. */
function collectSupportingGateGaps(
    timeline: AuditTimeline,
    gates: readonly GateOutcome[],
    reviewsRequired: boolean,
    reviewsAttested: boolean
): string[] {
    const { navigationQuery, ordered } = timeline;
    const required = navigationQuery?.ordered ? navigationQuery.hasSupportingLifecycleAnchor : ordered.events.some((event) =>
        (countNextStepWork('visit:task-audit-summary:825'), SUPPORTING_LIFECYCLE_ANCHOR_EVENTS.has(String(event.event_type || '')))
    );
    if (!required) return [];
    return gates
        .filter((gate) => {
            countNextStepWork('visit:task-audit-summary:829');
            if (gate.gate === 'completion-gate') {
                return false;
            }
            if (!reviewsRequired && gate.gate === 'review-phase') {
                return false;
            }
            if (gate.gate === 'required-reviews-check' && reviewsRequired && reviewsAttested) {
                return false;
            }
            return gate.status !== 'PASS';
        })
        .map((gate) => (countNextStepWork('visit:task-audit-summary:829'), gate.gate));
}

export function collectVerdictFacts(options: Pick<AuditVerdictFacts, 'blockers' | 'completionPassed' | 'pointInTimeSnapshot'> & {
    timeline: AuditTimeline;
    gates: readonly GateOutcome[];
    requiredReviews: Record<string, boolean>;
    reviewIntegrityAttestation: FinalCloseoutReviewIntegrityAttestation;
}): AuditVerdictFacts {
    const { blockers, completionPassed, pointInTimeSnapshot, requiredReviews, reviewIntegrityAttestation: integrity } = options;
    const reviewsRequired = Object.keys(requiredReviews).some((reviewType) => (countNextStepWork('visit:task-audit-summary:810'), requiredReviews[reviewType]));
    return {
        blockers,
        completionPassed,
        pointInTimeSnapshot,
        supportingGateGaps: collectSupportingGateGaps(options.timeline, options.gates, reviewsRequired,
            integrity.completion_allowed === true && integrity.completion_review_attested === true),
        reviewIntegrityBlocker: completionPassed && integrity.completion_allowed === false
            ? { gate: 'review-integrity', reason: integrity.reason } : null
    };
}

export function resolveProjectMemoryBlocker(options: {
    repoRoot: string;
    artifactPath: string;
    observedAbsenceSuffices: boolean;
    readEvidence: () => ProjectMemoryImpactLifecycleEvidence;
}): BlockerEntry | null {
    // No current PASS and an observably absent artifact already prove missing evidence.
    // Only navigation may avoid the irrelevant document assessment in this case; explicit
    // audits, existing/uncertain artifacts and completion retain the complete assessment.
    // Both audit views report the same observed refusal. A document assessment cannot
    // turn an absent required artifact into acceptable evidence.
    const missingReason = 'Project memory impact evidence is MISSING. Project memory impact artifact is missing: '
        + options.artifactPath + '.';
    const observed = options.observedAbsenceSuffices
        ? readInvocationPathObservation(path.resolve(options.repoRoot, options.artifactPath)) : null;
    if (observed && 'error' in observed.stat && (observed.stat.error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { gate: 'project-memory-impact', reason: missingReason };
    }
    const evidence = options.readEvidence();
    return evidence.evidence_status === 'CURRENT' ? null : {
        gate: 'project-memory-impact', reason: evidence.evidence_status === 'MISSING' ? missingReason
            : `Project memory impact evidence is ${evidence.evidence_status}. ${evidence.visible_summary_line}`
    };
}

export function settleAuditStatus(facts: AuditVerdictFacts, options: {
    gates: readonly GateOutcome[];
    integrityFailed: boolean;
    pendingGroupedLanes: readonly string[];
}): AuditStatus {
    const { blockers, reviewIntegrityBlocker } = facts;
    const failedGateNames = options.gates.filter((g) => (countNextStepWork('visit:task-audit-summary:758'), g.status === 'FAIL')).map((g) => (countNextStepWork('visit:task-audit-summary:758'), g.gate));
    const hasNonCompletionFailure = failedGateNames.some((gateName) => (countNextStepWork('visit:task-audit-summary:759'), gateName !== 'completion-gate'));
    const finalizationInFlight = facts.pointInTimeSnapshot.status === 'FINALIZATION_IN_FLIGHT';
    const hasNonCompletionBlockers = blockers.some((blocker) => (countNextStepWork('visit:task-audit-summary:795'), blocker.gate !== 'completion-gate'));
    if (finalizationInFlight && !options.integrityFailed && !hasNonCompletionBlockers && !hasNonCompletionFailure) {
        for (let index = blockers.length - 1; index >= 0; index--) {
            countNextStepWork('visit:task-audit-summary:802');
            if (blockers[index].gate === 'completion-gate') {
                blockers.splice(index, 1);
            }
        }
    }

    let status: AuditStatus;
    if (finalizationInFlight) {
        status = !options.integrityFailed && blockers.length === 0 && !hasNonCompletionFailure
            ? 'INCOMPLETE'
            : 'BLOCKED';
    } else if (
        facts.completionPassed
        && blockers.length === 0
        && !options.integrityFailed
        && facts.supportingGateGaps.length === 0
    ) {
        status = 'PASS';
    } else {
        status = failedGateNames.length > 0 || blockers.length > 0 ? 'BLOCKED' : 'INCOMPLETE';
    }
    if (reviewIntegrityBlocker && !blockers.some((blocker) => (countNextStepWork('visit:task-audit-summary:906'), blocker.gate === reviewIntegrityBlocker.gate))) {
        blockers.push(reviewIntegrityBlocker);
    }
    if (status === 'PASS' && reviewIntegrityBlocker) {
        status = 'BLOCKED';
    }
    if (status === 'PASS' && options.pendingGroupedLanes.length) {
        status = 'BLOCKED';
        blockers.push({ gate: 'materialize-review-follow-up-tasks',
            reason: 'Completion passed. Bind the deferred obligations for ' + options.pendingGroupedLanes.join(', ') + ' before publishing the final report.' });
    }
    return status;
}

export function describeFinalReportBlocker(status: AuditStatus, facts: AuditVerdictFacts): string | null {
    const { blockers, pointInTimeSnapshot, reviewIntegrityBlocker, supportingGateGaps } = facts;
    if (status === 'PASS') return null;
    if (reviewIntegrityBlocker) return `Review integrity blocked final closeout: ${reviewIntegrityBlocker.reason}`;
    if (pointInTimeSnapshot.status === 'FINALIZATION_IN_FLIGHT' && status === 'INCOMPLETE') {
        return `${pointInTimeSnapshot.message} ${pointInTimeSnapshot.recommended_action}`;
    }
    if (facts.completionPassed && supportingGateGaps.length > 0) {
        return `Completion gate passed, but supporting lifecycle evidence is incomplete: ${supportingGateGaps.join(', ')}.`;
    }
    return facts.completionPassed && blockers.length > 0
        ? `Completion gate passed, but final closeout is blocked: ${blockers.map((blocker) => (countNextStepWork('visit:task-audit-summary:944'), blocker.reason)).join(' ')}`
        : 'Completion gate has not passed cleanly yet; do not deliver the task-complete final report contract.';
}
