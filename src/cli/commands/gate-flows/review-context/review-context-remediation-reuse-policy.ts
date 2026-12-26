import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainRecord } from '../../../../core/records';
import { inspectTaskEventFile } from '../../../../gate-runtime/task-events';
import { readReviewContextChangedFiles } from '../../../../gates/review-context/review-context-diff';
import { readRestartReviewClassification } from '../../../../gates/review-remediation/review-remediation-classification-evidence';
import { resolveEvidenceOnlyCarriedLaneOrigin } from '../../../../gates/review-remediation/review-remediation-execution-authority';
import { collectUnpassedRestartInvalidatedReviewTypes } from '../../../../gates/review-remediation/review-evidence-only-restart-scope';
import {
    EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE,
    getAuthoritativeReviewRemediationDecisionViolations,
    resolvePersistedReviewRemediationLaneDecision,
    type ReviewRemediationLaneDecision,
    type AuthoritativeReviewRemediationDecision,
    type ReviewRemediationDecisionClassification
} from '../../../../gates/review-remediation/review-remediation-recovery-routing';
import {
    resolveFixPreservedTreeStateSha256s,
    type ReviewRemediationReviewContract,
    type ReviewRemediationReviewContractValidationAuthority
} from '../../../../gates/review-remediation/review-remediation-review-contract';
import { fileSha256 } from '../../../../gates/shared/helpers';
import {
    buildAuthenticatedRemediationReviewExecution,
    buildKeptPassedOriginAuthority,
    isKeptPassedRemediationOrigin
} from './review-context-remediation-execution';

function taskEventSequence(event: Record<string, unknown>): number {
    return isPlainRecord(event.integrity)
        ? Number(event.integrity.task_sequence) || 0
        : 0;
}

export interface AuthenticatedFreshPassReviewEvidence {
    reviewRecordedSequence: number;
    remediationMode: string | null;
    authoritativeDecisionSha256: string | null;
    classificationSha256: string | null;
}

function hasAuthenticatedFreshPassAfterBoundary(options: {
    evidence: AuthenticatedFreshPassReviewEvidence | null;
    boundarySequence: number;
    authoritativeDecision?: AuthoritativeReviewRemediationDecision | null;
    laneMode?: unknown;
}): boolean {
    const evidence = options.evidence;
    if (!evidence || evidence.reviewRecordedSequence <= options.boundarySequence) {
        return false;
    }
    if (!options.authoritativeDecision) {
        return true;
    }
    return evidence.remediationMode === String(options.laneMode || '').trim().toUpperCase()
        && evidence.authoritativeDecisionSha256 === options.authoritativeDecision.decision_sha256
        && evidence.classificationSha256 === options.authoritativeDecision.classification_sha256;
}

export interface PersistedRemediationReusePolicy {
    blockedReason: string;
    preservedScopeMismatchReason: string;
    reviewExecutionContract?: ReviewRemediationReviewContract | null;
    reviewExecutionValidationAuthority?: ReviewRemediationReviewContractValidationAuthority | null;
    remediationFixBaseTreeStateSha256s?: readonly string[];
    persistedRemediationReuseRequired?: boolean;
    acceptsPreservedCurrentPassContract?: boolean;
    failClosed?: boolean;
}

export function emptyPersistedRemediationReusePolicy(
    overrides: Partial<PersistedRemediationReusePolicy> = {}
): PersistedRemediationReusePolicy {
    return {
        blockedReason: '',
        preservedScopeMismatchReason: '',
        ...overrides
    };
}

/** The recorded remediation authority itself cannot be trusted, so a rebuilt context would be refused again. */
function refuseReuse(blockedReason: string): PersistedRemediationReusePolicy {
    return emptyPersistedRemediationReusePolicy({ blockedReason, failClosed: true });
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function readEventDetails(event: Record<string, unknown>): Record<string, unknown> {
    return isPlainRecord(event.details) ? event.details : {};
}

function findRestartForPreflight(events: readonly Record<string, unknown>[], taskId: string, preflightSha256: string): number {
    for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        const details = readEventDetails(event);
        if (
            String(event.event_type || '').trim() === 'REVIEW_CYCLE_RESTARTED'
            && String(details.task_id || '').trim() === taskId
            && String(details.event_type || '').trim() === 'REVIEW_CYCLE_RESTARTED'
            && String(details.status || '').trim() === 'PASSED'
            && String(details.preflight_sha256 || '').trim().toLowerCase() === preflightSha256
            && taskEventSequence(event) > 0
        ) {
            return index;
        }
    }
    return -1;
}

interface RestartLaneScope {
    events: Record<string, unknown>[];
    restartIndex: number;
    taskId: string;
    reviewType: string;
    preflightSha256: string;
    fullReviewScope: string[];
    reviewsRoot: string;
}

interface Refusal {
    refusal: string;
}

interface RestartLaneDecision {
    decision: AuthoritativeReviewRemediationDecision;
    classification: ReviewRemediationDecisionClassification | undefined;
    lane: ReviewRemediationLaneDecision;
}

function readRestartLaneDecision(
    scope: RestartLaneScope,
    details: Record<string, unknown>,
    hasPreflightPayload: boolean
): RestartLaneDecision | Refusal {
    const recordedDecision = details.authoritative_review_decision;
    const violations = getAuthoritativeReviewRemediationDecisionViolations(recordedDecision, { expectedTaskId: scope.taskId });
    if (violations.length > 0 || !isPlainRecord(recordedDecision)) {
        return {
            refusal: `review reuse blocked because the persisted authoritative remediation decision `
                + `failed validation: ${violations.join(' ')}`
        };
    }
    if (recordedDecision.status !== 'READY') {
        return {
            refusal: `review reuse blocked because the persisted authoritative remediation decision is `
                + `${String(recordedDecision.status || 'unknown')}`
        };
    }
    let recordedClassification: unknown;
    try {
        recordedClassification = readRestartReviewClassification({ reviewsRoot: scope.reviewsRoot, taskId: scope.taskId, details });
    } catch (error) {
        return {
            refusal: 'review reuse blocked because the persisted classification evidence is invalid: ' + describeError(error)
        };
    }
    if (recordedClassification !== undefined && (!isPlainRecord(recordedClassification) || !hasPreflightPayload)) {
        return {
            refusal: 'review reuse blocked because the persisted authoritative remediation classification is invalid'
        };
    }
    const recordedLane = Array.isArray(recordedDecision.lane_decisions)
        ? recordedDecision.lane_decisions.find((entry) => (
            isPlainRecord(entry)
            && String(entry.review_type || '').trim().toLowerCase() === scope.reviewType
        ))
        : undefined;
    if (!isPlainRecord(recordedLane)) {
        return {
            refusal: `review reuse blocked because the persisted authoritative remediation decision `
                + `does not contain required lane '${scope.reviewType}'`
        };
    }
    const classification = recordedClassification as ReviewRemediationDecisionClassification | undefined;
    return {
        decision: recordedDecision as unknown as AuthoritativeReviewRemediationDecision,
        classification,
        lane: resolvePersistedReviewRemediationLaneDecision(classification, recordedLane as unknown as ReviewRemediationLaneDecision)
    };
}

/** The decision keeps or repeats other lanes only if the lane it came from is executable or a kept PASS. */
function authenticateOriginLane(
    scope: RestartLaneScope,
    decision: AuthoritativeReviewRemediationDecision,
    classification: ReviewRemediationDecisionClassification
): { authority: ReviewRemediationReviewContractValidationAuthority } | Refusal {
    const recordedOrigin = decision.lane_decisions.find((entry) => entry.review_type === decision.current_review_type);
    const originLane = recordedOrigin
        ? resolvePersistedReviewRemediationLaneDecision(classification, recordedOrigin) : null;
    const keptPassedOrigin = Boolean(originLane && isKeptPassedRemediationOrigin(classification, originLane));
    if (!originLane || (originLane.mode === 'REUSE' && !keptPassedOrigin)) {
        return {
            refusal: 'review reuse blocked because the persisted remediation authority has no executable FULL/DELTA origin lane'
        };
    }
    const origin = {
        taskId: scope.taskId,
        reviewType: originLane.review_type,
        preflightSha256: scope.preflightSha256,
        fullReviewScope: scope.fullReviewScope,
        authoritativeDecision: decision,
        authoritativeClassification: classification
    };
    try {
        return {
            authority: keptPassedOrigin
                ? buildKeptPassedOriginAuthority(origin)
                : buildAuthenticatedRemediationReviewExecution({
                    ...origin,
                    persistedDecisionSha256: decision.decision_sha256
                }).validationAuthority
        };
    } catch (error: unknown) {
        return {
            refusal: 'review reuse blocked because the persisted remediation authority failed authentication: ' + describeError(error)
        };
    }
}

interface LaneExecution {
    contract: ReviewRemediationReviewContract | null;
    validationAuthority: ReviewRemediationReviewContractValidationAuthority | null;
}

const NO_LANE_EXECUTION: LaneExecution = { contract: null, validationAuthority: null };

function authenticateLaneExecution(
    scope: RestartLaneScope,
    decision: AuthoritativeReviewRemediationDecision,
    classification: ReviewRemediationDecisionClassification
): LaneExecution | Refusal {
    try {
        return buildAuthenticatedRemediationReviewExecution({
            taskId: scope.taskId,
            reviewType: scope.reviewType,
            preflightSha256: scope.preflightSha256,
            fullReviewScope: scope.fullReviewScope,
            authoritativeDecision: decision,
            authoritativeClassification: classification,
            persistedDecisionSha256: String(decision.decision_sha256 || '')
        });
    } catch (error: unknown) {
        return {
            refusal: 'review reuse blocked because the persisted lane execution failed authentication: ' + describeError(error)
        };
    }
}

function resolveDecidedRestartPolicy(
    scope: RestartLaneScope,
    { decision, classification, lane }: RestartLaneDecision,
    freshPassEvidence: AuthenticatedFreshPassReviewEvidence | null
): PersistedRemediationReusePolicy {
    // A lane an evidence-only restart carried forward repeats in the mode of the restart that invalidated it.
    const carriedOrigin = lane.reason_code === EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE
        ? resolveEvidenceOnlyCarriedLaneOrigin({
            events: scope.events, restartIndex: scope.restartIndex, taskId: scope.taskId, reviewType: scope.reviewType,
            preflightSha256: scope.preflightSha256, reviewsRoot: scope.reviewsRoot
        })
        : null;
    const carriedDecision = carriedOrigin?.decision as unknown as AuthoritativeReviewRemediationDecision | undefined;
    if (
        lane.reuse_eligible !== true
        && hasAuthenticatedFreshPassAfterBoundary({
            evidence: freshPassEvidence,
            boundarySequence: taskEventSequence(scope.events[scope.restartIndex]),
            authoritativeDecision: carriedDecision ?? decision,
            laneMode: carriedOrigin?.lane.mode ?? lane.mode
        })
    ) {
        return emptyPersistedRemediationReusePolicy();
    }
    const origin = classification === undefined ? null : authenticateOriginLane(scope, decision, classification);
    if (origin && 'refusal' in origin) {
        return refuseReuse(origin.refusal);
    }
    const laneReason = String(lane.reason || '').trim();
    if (classification !== undefined && lane.reuse_eligible === true && lane.mode === 'REUSE') {
        return emptyPersistedRemediationReusePolicy({
            preservedScopeMismatchReason: laneReason,
            remediationFixBaseTreeStateSha256s: resolveFixPreservedTreeStateSha256s(origin
                ? { ...origin.authority, reviewType: scope.reviewType } : null),
            persistedRemediationReuseRequired: true
        });
    }
    const repeatsCarriedOrigin = lane.reuse_eligible !== true && carriedOrigin !== null;
    const execution = classification !== undefined && lane.mode !== 'REUSE'
        ? authenticateLaneExecution(
            scope,
            repeatsCarriedOrigin ? carriedDecision ?? decision : decision,
            repeatsCarriedOrigin ? carriedOrigin.classification ?? classification : classification
        )
        : NO_LANE_EXECUTION;
    if ('refusal' in execution) {
        return refuseReuse(execution.refusal);
    }
    if (lane.reuse_eligible !== true) {
        return emptyPersistedRemediationReusePolicy({
            blockedReason: laneReason
                || `review reuse blocked by authoritative remediation lane '${scope.reviewType}'`,
            reviewExecutionContract: execution.contract,
            reviewExecutionValidationAuthority: execution.validationAuthority
        });
    }
    // A restart recorded before lanes were carried forward can still name such a lane as preserved.
    const releasedUnpassedLane = classification !== undefined
        && collectUnpassedRestartInvalidatedReviewTypes({
            reviewsRoot: scope.reviewsRoot,
            taskId: scope.taskId,
            requiredReviewTypes: [scope.reviewType]
        }).length > 0;
    return emptyPersistedRemediationReusePolicy({
        blockedReason: releasedUnpassedLane
            ? `review reuse blocked because an earlier restart invalidated '${scope.reviewType}' and it has not passed since`
            : '',
        preservedScopeMismatchReason: laneReason,
        acceptsPreservedCurrentPassContract: !releasedUnpassedLane
            && classification !== undefined
            && lane.mode === 'FULL'
            && lane.reuse_eligible === true
            && lane.invalidated === false
            && lane.satisfied === false
            && lane.reason_code === 'authoritative_reuse_pending',
        reviewExecutionContract: execution.contract,
        reviewExecutionValidationAuthority: execution.validationAuthority
    });
}

/** A restart recorded before authoritative lane decisions names only its category and the reviews it invalidated. */
function resolveClassifiedRestartPolicy(
    details: Record<string, unknown>,
    reviewType: string,
    hasFreshPass: () => boolean
): PersistedRemediationReusePolicy {
    const category = String(details.remediation_category || '').trim() || 'unknown';
    const invalidatedReviewTypes = Array.isArray(details.invalidated_review_types)
        ? details.invalidated_review_types.map((entry) => String(entry || '').trim().toLowerCase())
        : [];
    if (!reviewType || !invalidatedReviewTypes.includes(reviewType)) {
        return emptyPersistedRemediationReusePolicy({
            preservedScopeMismatchReason:
                `persisted remediation classification '${category}' preserved review type '${reviewType}'`
        });
    }
    if (hasFreshPass()) {
        return emptyPersistedRemediationReusePolicy();
    }
    return emptyPersistedRemediationReusePolicy({
        blockedReason:
            `review reuse blocked by persisted remediation classification '${category}' ` +
            `for invalidated review type '${reviewType}'`
    });
}

export function resolvePersistedRemediationReusePolicy(options: {
    events: Record<string, unknown>[];
    taskId: string;
    reviewType: string;
    preflightPath: string;
    timelinePath: string;
    preflightPayload?: Record<string, unknown> | null;
    authenticatedFreshPassReviewEvidence?: AuthenticatedFreshPassReviewEvidence | null;
}): PersistedRemediationReusePolicy {
    const resolvedPreflightSha256 = fileSha256(options.preflightPath);
    if (!resolvedPreflightSha256) {
        return emptyPersistedRemediationReusePolicy();
    }
    const preflightSha256 = resolvedPreflightSha256.toLowerCase();
    let preflightPayload = options.preflightPayload || null;
    if (!preflightPayload) {
        try {
            preflightPayload = JSON.parse(fs.readFileSync(options.preflightPath, 'utf8')) as Record<string, unknown>;
        } catch {
            preflightPayload = null;
        }
    }
    const fullReviewScope = readReviewContextChangedFiles(preflightPayload?.changed_files);
    const hasMatchingRestartEvent = options.events.some((event) => {
        const details = isPlainRecord(event.details) ? event.details : {};
        return String(event.event_type || '').trim() === 'REVIEW_CYCLE_RESTARTED'
            && String(details.task_id || '').trim() === options.taskId
            && String(details.preflight_sha256 || '').trim().toLowerCase() === preflightSha256;
    });
    if (
        hasMatchingRestartEvent
        && !inspectTaskEventFile(options.timelinePath, options.taskId).status.startsWith('PASS')
    ) {
        return refuseReuse('review reuse blocked because the persisted remediation timeline failed hash-chain integrity validation');
    }
    const restartIndex = findRestartForPreflight(options.events, options.taskId, preflightSha256);
    if (restartIndex < 0) {
        return emptyPersistedRemediationReusePolicy();
    }
    const details = readEventDetails(options.events[restartIndex]);
    const freshPassEvidence = options.authenticatedFreshPassReviewEvidence || null;
    if (details.authoritative_review_decision === undefined) {
        return resolveClassifiedRestartPolicy(details, options.reviewType, () => hasAuthenticatedFreshPassAfterBoundary({
            evidence: freshPassEvidence,
            boundarySequence: taskEventSequence(options.events[restartIndex])
        }));
    }
    const scope: RestartLaneScope = {
        events: options.events,
        restartIndex,
        taskId: options.taskId,
        reviewType: options.reviewType,
        preflightSha256,
        fullReviewScope,
        reviewsRoot: path.resolve(path.dirname(options.timelinePath), '..', 'reviews')
    };
    const recorded = readRestartLaneDecision(scope, details, Boolean(preflightPayload));
    return 'refusal' in recorded
        ? refuseReuse(recorded.refusal)
        : resolveDecidedRestartPolicy(scope, recorded, freshPassEvidence);
}
