import * as path from 'node:path';
import { cloneFrozenJson, cloneJson } from '../../core/immutable-json';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead } from '../../core/invocation-read-observation';
import { countNextStepWork, describeProcessInputs } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { inspectTaskEventFile } from '../../gate-runtime/task-events';
import { readInvocationVerifiedTaskEventTimeline, type InvocationVerifiedTaskEventTimeline } from '../../gate-runtime/timeline/task-events-integrity';
import { pathsEqual } from '../review-reuse/review-reuse-telemetry-normalization';
import { fileSha256 } from '../shared/helpers';
import { hasAuthenticatedFreshCurrentPassReplacement, readJsonRecord } from './review-remediation-current-pass-replacement';
import { EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE, type ReviewRemediationDecisionClassification } from './review-remediation-decision-contract';
import { findPriorExecutionRestart, resolvePreservedFullOrigin } from './review-remediation-preserved-origin';
import { getPreservedReviewPassViolation } from './review-remediation-preserved-verdict';
import { findDeltaPreservingRestart, findLatestRestartDecision, isDecisionOfExecution, isEvidenceOnlyClassification, isReusePendingLane,
    normalizeSha256, readAuthenticatedRestartLane, resolveEvidenceOnlyCarriedLaneOrigin, RESTART_CHAIN_BOUNDARY_EVENT_TYPES, taskEventSequence,
    type AuthenticatedRestartLane, type RemediationTimeline, type RemediationTimelineEvent, type RestartLaneRequest } from './review-remediation-restart-lane';
import { buildReviewRemediationReviewContract, getReviewRemediationReviewContractViolations, resolveFixPreservedTreeStateSha256s,
    type ReviewRemediationReviewContract, type ReviewRemediationReviewContractValidationAuthority } from './review-remediation-review-contract';

export { resolveEvidenceOnlyCarriedLaneOrigin, type AuthenticatedRestartLane } from './review-remediation-restart-lane';

interface PersistedRemediationReviewExecutionAuthorityOptions {
    reviewsRoot: string;
    taskId: string;
    reviewType: string;
    preflightSha256: string;
    preflightPath?: string;
    fullReviewScope: readonly string[];
    reviewExecution: ReviewRemediationReviewContract;
    reviewContextPath?: string;
    receiptPath?: string;
    /**
     * Set only by the current PASS reuse step, which is what records the replacement telemetry:
     * a preserved lane still needs fresh authenticated REVIEW_RECORDED evidence after the newest
     * restart. Only the subsequent reuse-accepted telemetry may be absent at this step.
     */
    acceptPreservedPendingReuse?: boolean;
    /** Materialization-only: validate an unchanged FULL origin before writing new-cycle reuse telemetry. */
    acceptPreservedOriginReuse?: boolean;
}

function taskTimelinePath(options: Pick<RestartLaneRequest, 'reviewsRoot' | 'taskId'>): string {
    return path.join(path.dirname(options.reviewsRoot), 'task-events', `${options.taskId}.jsonl`);
}

function buildAuthority(
    options: PersistedRemediationReviewExecutionAuthorityOptions,
    decision: Record<string, unknown>,
    classification: ReviewRemediationDecisionClassification,
    acceptedCurrentPassReplacement = false
): ReviewRemediationReviewContractValidationAuthority {
    const decisionSha256 = normalizeSha256(decision.decision_sha256);
    return {
        taskId: options.taskId,
        reviewType: options.reviewType,
        preflightSha256: options.preflightSha256.trim().toLowerCase(),
        mode: options.reviewExecution.mode,
        fullReviewScope: options.fullReviewScope,
        persistedDecisionSha256: decisionSha256,
        authoritativeDecisionSha256: decisionSha256,
        authoritativeClassificationSha256: normalizeSha256(decision.classification_sha256),
        authoritativeDecision: decision as unknown as ReviewRemediationReviewContractValidationAuthority['authoritativeDecision'],
        authoritativeClassification: classification,
        acceptedCurrentPassReplacement
    };
}

/** Keep the accepted DELTA contract as historical work; a separate current decision proves that this fix preserves it. */
export function resolvePreservedDeltaReviewExecutionAuthority(
    options: PersistedRemediationReviewExecutionAuthorityOptions & {
        preservingAuthority: ReviewRemediationReviewContractValidationAuthority;
    }
): ReviewRemediationReviewContractValidationAuthority | null {
    if (!isInvocationReadObservationActive()) return derivePreservedDeltaReviewExecutionAuthority(options);
    const verified = readInvocationVerifiedTaskEventTimeline(taskTimelinePath(options), options.taskId);
    // Share the invocation's authenticated, mutation-observed snapshot, as the persisted authority reader does.
    // Outside that boundary the full native inspection above remains mandatory.
    return derivePreservedDeltaReviewExecutionAuthority(options, verified ?? undefined);
}

type ExecutionTimeline = {
    result: Pick<InvocationVerifiedTaskEventTimeline['result'], 'status'>;
    events: RemediationTimeline;
};

function derivePreservedDeltaReviewExecutionAuthority(
    options: PersistedRemediationReviewExecutionAuthorityOptions & {
        preservingAuthority: ReviewRemediationReviewContractValidationAuthority;
    },
    verified?: ExecutionTimeline
): ReviewRemediationReviewContractValidationAuthority | null {
    const refuse = (reason: string): null => { countNextStepWork('reuse:preserved_delta_rejected:' + reason); return null; };
    try {
        const execution = options.reviewExecution;
        const preserving = options.preservingAuthority;
        const decision = preserving.authoritativeDecision;
        const classification = preserving.authoritativeClassification;
        const lane = decision?.lane_decisions.find(entry => entry.review_type === options.reviewType);
        if (execution.mode !== 'DELTA' || execution.source !== 'remediation_delta'
            || execution.task_id !== options.taskId || execution.review_type !== options.reviewType
            || execution.preflight_sha256 === options.preflightSha256
            || preserving.taskId !== options.taskId || preserving.preflightSha256 !== options.preflightSha256
            || !decision || !classification || classification.source !== 'delta'
            || !lane || lane.invalidated || !lane.reuse_eligible) return null;
        countNextStepWork('reuse:preserved_delta_attempt');
        // Validate the actual failed lane, including its baseline, policy, fix scope and the whole READY decision.
        const owner = String(decision.current_review_type);
        const ownerScope = classification.delta.scope.full_review_scope;
        const ownerExecution = buildReviewRemediationReviewContract({ taskId: options.taskId, reviewType: owner,
            preflightSha256: options.preflightSha256, fullReviewScope: ownerScope, authoritativeDecision: decision, classification });
        const ownerAuthority = { ...preserving, reviewType: owner, mode: ownerExecution.mode, fullReviewScope: ownerScope };
        if (getReviewRemediationReviewContractViolations(ownerExecution, ownerAuthority).length) return refuse('preserving_authority');
        const delivered: Array<{ event: RemediationTimelineEvent }> = [];
        const inspection = verified?.result ?? inspectTaskEventFile(taskTimelinePath(options), options.taskId, {
            onIntegrityEvent: event => delivered.push({ event })
        });
        const events = verified?.events ?? delivered;
        if (!inspection.status.startsWith('PASS') || !options.receiptPath || !options.reviewContextPath) return refuse('timeline');
        const receipt = readJsonRecord(options.receiptPath);
        const receiptHash = fileSha256(options.receiptPath);
        if (!receipt || receipt.task_id !== options.taskId || receipt.review_type !== options.reviewType
            || receipt.review_execution_mode !== 'DELTA'
            || receipt.review_execution_contract_sha256 !== execution.contract_sha256
            || !receiptHash || !events.some(({ event }) => {
                const details = isPlainRecord(event.details) ? event.details : null;
                return event.event_type === 'REVIEW_RECORDED' && event.actor === 'gate' && event.outcome === 'PASS'
                    && details?.review_type === options.reviewType && details.receipt_sha256 === receiptHash
                    && pathsEqual(String(details.receipt_path || ''), options.receiptPath!);
            })) return refuse('unsigned_receipt');
        const artifactPath = options.receiptPath.replace(/-receipt\.json$/u, '.md');
        if (artifactPath === options.receiptPath || fileSha256(artifactPath) !== receipt.review_artifact_sha256) return refuse('artifact');
        const reviewContext = readJsonRecord(options.reviewContextPath);
        if (!reviewContext || getPreservedReviewPassViolation({ taskId: options.taskId, reviewType: options.reviewType,
            receipt, reviewContext, reviewArtifactPath: artifactPath })) return refuse('verdict');
        const originTree = String(receipt.reused_existing_review === true
            ? receipt.reused_from_review_tree_state_sha256 : receipt.review_tree_state_sha256);
        if (!resolveFixPreservedTreeStateSha256s({ ...preserving, reviewType: options.reviewType }).includes(originTree)) return refuse('preserved_tree');
        const { preservingAuthority: _preserving, ...persisted } = options;
        const originOptions = { ...persisted, preflightSha256: execution.preflight_sha256, fullReviewScope: execution.full_review_scope };
        // The origin authority is its own memoized input; reuse the caller's verified snapshot instead of nesting its derivation.
        const origin = verified && 'sha256' in verified && isInvocationReadObservationActive()
            ? memoizedPersistedAuthority(originOptions, verified as InvocationVerifiedTaskEventTimeline)
            : derivePersistedRemediationReviewExecutionAuthority(originOptions, { result: inspection, events });
        if (!origin || getReviewRemediationReviewContractViolations(execution, origin).length) return refuse('origin_authority');
        return { ...origin, preserved_current_scope: {
            current_preflight_sha256: options.preflightSha256,
            preserving_decision_sha256: decision.decision_sha256,
            preserving_classification_sha256: decision.classification_sha256
        } };
    } catch { return refuse('exception'); }
}

export function isDocumentFixPreservingReview(options: {
    reviewsRoot: string; taskId: string; reviewType: string; preflightSha256: string; reviewTreeSha256: string;
}): boolean {
    const timeline = path.resolve(options.reviewsRoot, '../task-events', options.taskId + '.jsonl');
    let restart: AuthenticatedRestartLane | null = null;
    const inspection = inspectTaskEventFile(timeline, options.taskId, { onIntegrityEvent: event => {
        if (RESTART_CHAIN_BOUNDARY_EVENT_TYPES.has(String(event.event_type))
            || event.event_type === 'COHERENT_CYCLE_RESTARTED') restart = null;
        if (event.event_type === 'REVIEW_CYCLE_RESTARTED') {
            restart = event.actor === 'orchestrator' ? readAuthenticatedRestartLane({ ...options, event, index: taskEventSequence(event) }) : null;
        }
    } });
    const retained = restart as AuthenticatedRestartLane | null;
    if (!inspection.status.startsWith('PASS') || retained?.classification.source !== 'delta'
        || !retained.classification.delta.documents_only) return false;
    return resolveFixPreservedTreeStateSha256s({ ...options,
        authoritativeDecision: retained.decision as unknown as ReviewRemediationReviewContractValidationAuthority['authoritativeDecision'],
        authoritativeClassification: retained.classification }).includes(options.reviewTreeSha256);
}

const AUTHORITY_OBSERVATIONS = createInvocationReadMemoKey<ReviewRemediationReviewContractValidationAuthority | null>(
    'persisted-remediation-review-execution-authority'
);

export function resolvePersistedRemediationReviewExecutionAuthority(
    options: PersistedRemediationReviewExecutionAuthorityOptions
): ReviewRemediationReviewContractValidationAuthority | null {
    if (!isInvocationReadObservationActive()) {
        return derivePersistedRemediationReviewExecutionAuthority(options);
    }
    const key = describeProcessInputs(options);
    if (key.opaque) return derivePersistedRemediationReviewExecutionAuthority(options);
    if (options.reviewExecution.source === 'initial_full') {
        return memoizeInvocationRead(AUTHORITY_OBSERVATIONS, 'initial:' + key.text,
            () => derivePersistedRemediationReviewExecutionAuthority(options)).value;
    }
    const verified = readInvocationVerifiedTaskEventTimeline(taskTimelinePath(options), options.taskId);
    if (!verified) return derivePersistedRemediationReviewExecutionAuthority(options);
    return memoizedPersistedAuthority(options, verified, key.text);
}

function memoizedPersistedAuthority(
    options: PersistedRemediationReviewExecutionAuthorityOptions,
    verified: InvocationVerifiedTaskEventTimeline,
    keyText?: string
): ReviewRemediationReviewContractValidationAuthority | null {
    const key = keyText === undefined ? describeProcessInputs(options) : { opaque: false, text: keyText };
    if (key.opaque) return derivePersistedRemediationReviewExecutionAuthority(options, verified);
    // Authenticated appends replace the snapshot digest, so they never reuse an old authority result.
    const memoKey = JSON.stringify([path.resolve(taskTimelinePath(options)), verified.sha256, key.text]);
    const retained = memoizeInvocationRead(AUTHORITY_OBSERVATIONS, memoKey, () => cloneFrozenJson(
        derivePersistedRemediationReviewExecutionAuthority(options, verified)
    )).value;
    return cloneJson(retained);
}

function derivePersistedRemediationReviewExecutionAuthority(
    options: PersistedRemediationReviewExecutionAuthorityOptions,
    verified?: ExecutionTimeline
): ReviewRemediationReviewContractValidationAuthority | null {
    countNextStepWork('derive:resolvePersistedRemediationReviewExecutionAuthority');
    if (options.reviewExecution.source === 'initial_full') {
        return null;
    }
    const deliveredEvents: Array<{ event: RemediationTimelineEvent }> = [];
    const inspection = verified?.result ?? inspectTaskEventFile(taskTimelinePath(options), options.taskId, {
        onIntegrityEvent: (event) => { countNextStepWork('visit:remediation_observer_event'); return deliveredEvents.push({ event }); }
    });
    const events = verified?.events ?? deliveredEvents;
    if (!inspection.status.startsWith('PASS')) {
        return null;
    }
    const request: RestartLaneRequest = {
        taskId: options.taskId, reviewType: options.reviewType,
        preflightSha256: options.preflightSha256.trim().toLowerCase(), reviewsRoot: options.reviewsRoot
    };
    if (options.reviewExecution.mode === 'DELTA'
        && options.reviewExecution.preflight_sha256 !== request.preflightSha256) {
        const restart = findDeltaPreservingRestart(request, events);
        if (!restart) return null;
        const preservingAuthority = buildAuthority(options, restart.decision, restart.classification);
        return derivePreservedDeltaReviewExecutionAuthority({ ...options, preservingAuthority }, verified ?? { result: inspection, events });
    }
    return deriveLatestRestartAuthority(options, request, events);
}

function deriveLatestRestartAuthority(
    options: PersistedRemediationReviewExecutionAuthorityOptions,
    request: RestartLaneRequest,
    events: RemediationTimeline
): ReviewRemediationReviewContractValidationAuthority | null {
    const restart = findLatestRestartDecision(request, events);
    if (!restart) return null;
    const { index, decision, classification, lane } = restart;
    const execution = options.reviewExecution;
    const currentPass = { events, restartIndex: index, restartSequence: taskEventSequence(events[index].event), review: options };
    if (lane?.reason_code === EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE
        && normalizeSha256(execution.authoritative_decision_sha256) !== normalizeSha256(decision.decision_sha256)) {
        const origin = resolveEvidenceOnlyCarriedLaneOrigin({ ...request, events: events.map((entry) => entry.event), restartIndex: index });
        return origin && origin.lane.mode === execution.mode && isDecisionOfExecution(origin.decision, execution)
            ? buildAuthority(options, origin.decision, origin.classification, hasAuthenticatedFreshCurrentPassReplacement(currentPass))
            : null;
    }
    const sameDecision = isDecisionOfExecution(decision, execution);
    // An evidence-only restart leaves a passed lane pending in FULL whatever mode its kept review ran in.
    const evidenceOnlyPending = !sameDecision && lane?.mode === 'FULL' && isReusePendingLane(lane)
        && isEvidenceOnlyClassification(classification);
    if (!lane || (lane.mode !== execution.mode && !evidenceOnlyPending)
        || decision.preflight_sha256 !== request.preflightSha256) {
        return null;
    }
    if (sameDecision) {
        return buildAuthority(options, decision, classification, hasAuthenticatedFreshCurrentPassReplacement({
            ...currentPass, acceptFreshFullReceipt: execution.mode === 'FULL'
        }));
    }
    const preservedPending = lane.mode === 'FULL' && lane.reuse_eligible === true && lane.satisfied === false && isReusePendingLane(lane);
    const preservedOrigin = preservedPending ? resolvePreservedFullOrigin(options, events) : null;
    const acceptedAfterRestart = preservedPending && hasAuthenticatedFreshCurrentPassReplacement({
        ...currentPass,
        acceptRecordedOnly: options.acceptPreservedPendingReuse,
        preservedOriginVerified: Boolean(preservedOrigin)
    });
    const origin = acceptedAfterRestart ? findPriorExecutionRestart(request, execution, events, index)
        : options.acceptPreservedOriginReuse === true ? preservedOrigin : null;
    return origin && buildAuthority(options, origin.decision, origin.classification);
}
