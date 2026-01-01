import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { pathsEqual } from '../review-reuse/review-reuse-telemetry-normalization';
import { fileSha256 } from '../shared/helpers';
import { readRestartReviewClassification } from './review-remediation-classification-evidence';
import { hasAuthenticatedFreshCurrentPassReplacement, type CurrentReviewReference } from './review-remediation-current-pass-replacement';
import { EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE, type ReviewRemediationDecisionClassification } from './review-remediation-decision-contract';
import { canPreservePendingReview, isDecisionOfExecution, isEvidenceOnlyCarriedLane, isEvidenceOnlyClassification, isReusePendingLane, normalizeSha256,
    readAuthenticatedRestartLane, readPassedRestartDetails, readRecordedLane, RESTART_CHAIN_BOUNDARY_EVENT_TYPES, taskEventSequence,
    type RemediationTimeline, type RestartDecision, type RestartLaneRequest } from './review-remediation-restart-lane';

/** The restart whose decision an unchanged review was made under, with only evidence-only restarts after it. */
export function resolvePreservedFullOrigin(
    options: RestartLaneRequest & CurrentReviewReference,
    events: RemediationTimeline
): RestartDecision | null {
    if (!['FULL', 'DELTA'].includes(options.reviewExecution.mode)) return null;
    let compilePath = '';
    let compileSha256 = '';
    let dependencyEdgesSha256 = '';
    let policySha256 = '';
    let latestRecordedSequence: number | null = null;
    for (let index = events.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:remediation_query_event');
        const event = events[index].event;
        const details = isPlainRecord(event.details) ? event.details : null;
        if (RESTART_CHAIN_BOUNDARY_EVENT_TYPES.has(String(event.event_type))) return null;
        if (details?.review_type === options.reviewType) {
            if (event.event_type === 'REVIEW_RECORDED' && latestRecordedSequence === null) {
                if (event.actor !== 'gate' || event.outcome !== 'PASS') return null;
                latestRecordedSequence = taskEventSequence(event);
            }
            if (latestRecordedSequence === null && ['REVIEWER_DELEGATION_STARTED', 'REVIEWER_LAUNCH_FAILED'].includes(String(event.event_type))) return null;
        }
        if (event.event_type !== 'REVIEW_CYCLE_RESTARTED') continue;
        const restart = readAuthenticatedRestartLane({
            event, index, taskId: options.taskId, reviewType: options.reviewType,
            preflightSha256: options.preflightSha256, reviewsRoot: options.reviewsRoot
        });
        if (!restart || !details) return null;
        const { decision, classification, lane } = restart;
        const evidenceOnly = isEvidenceOnlyClassification(classification);
        // An evidence-only restart measures no fix and records the runtime fallback policy rather than the task's
        // remediation policy: only its review graph has to match the restarts around it.
        const currentDependencyEdgesSha256 = sha256RedactedJsonPayload({ dependency_edges: decision.dependency_edges });
        if (!dependencyEdgesSha256) dependencyEdgesSha256 = currentDependencyEdgesSha256;
        else if (dependencyEdgesSha256 !== currentDependencyEdgesSha256) return null;
        if (!evidenceOnly) {
            const currentPolicySha256 = sha256RedactedJsonPayload({
                profile_policy_snapshot_sha256: decision.profile_policy_snapshot_sha256,
                policy_id: decision.policy_id,
                policy_legacy_fallback: decision.policy_legacy_fallback
            });
            if (!policySha256) policySha256 = currentPolicySha256;
            else if (policySha256 !== currentPolicySha256) return null;
        }
        const currentCompilePath = String(details.compile_evidence_path || '');
        const currentCompileSha256 = normalizeSha256(details.compile_evidence_sha256);
        if (!currentCompilePath || !currentCompileSha256) return null;
        if (!compilePath) {
            compilePath = currentCompilePath;
            compileSha256 = currentCompileSha256;
            if (fileSha256(compilePath) !== compileSha256) return null;
        } else if (!pathsEqual(compilePath, currentCompilePath) || compileSha256 !== currentCompileSha256) return null;
        if (isDecisionOfExecution(decision, options.reviewExecution)) {
            if (lane.mode !== options.reviewExecution.mode) return null;
            if (latestRecordedSequence === null || latestRecordedSequence <= taskEventSequence(event)) return null;
            return hasAuthenticatedFreshCurrentPassReplacement({
                events, restartIndex: index, restartSequence: latestRecordedSequence - 1, review: options, acceptRecordedOnly: true
            }) ? { decision, classification } : null;
        }
        // Only evidence-only restarts are crossed: one that left the lane pending, or one that carried it forward.
        if (!evidenceOnly || classification.source !== 'runtime_fix' || classification.classification.blocked_before_reuse === true
            || !Array.isArray(classification.classification.invalidated_review_types)) return null;
        if (isEvidenceOnlyCarriedLane(restart)) continue;
        if (!canPreservePendingReview(options, restart, details)) return null;
    }
    return null;
}

/** The restart before `restartIndex` whose decision the execution names; only evidence-only restarts may lie between. */
export function findPriorExecutionRestart(
    request: RestartLaneRequest,
    execution: CurrentReviewReference['reviewExecution'],
    events: RemediationTimeline,
    restartIndex: number
): RestartDecision | null {
    for (let index = restartIndex - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:remediation_query_event');
        const details = readPassedRestartDetails(events[index].event, request.taskId);
        if (!details) continue;
        const decision = isPlainRecord(details.authoritative_review_decision) ? details.authoritative_review_decision : null;
        // An unreadable classification keeps the recorded lane; only the matching restart must be readable.
        let recorded: unknown;
        try {
            recorded = readRestartReviewClassification({ reviewsRoot: request.reviewsRoot, taskId: request.taskId, details });
        } catch { recorded = undefined; }
        const classification = isPlainRecord(recorded) ? recorded as unknown as ReviewRemediationDecisionClassification : undefined;
        const lane = decision && readRecordedLane(decision, classification, request.reviewType);
        if (!decision || !lane) return null;
        if (normalizeSha256(details.preflight_sha256) === request.preflightSha256
            && lane.mode === execution.mode && isDecisionOfExecution(decision, execution)) {
            return classification ? { decision, classification } : null;
        }
        // An evidence-only restart in between carried the lane forward or left it pending; it changed nothing else.
        if (classification && isEvidenceOnlyClassification(classification)
            && (lane.reason_code === EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE || isReusePendingLane(lane))) continue;
        if (lane.invalidated === true || lane.mode !== execution.mode) return null;
    }
    return null;
}
