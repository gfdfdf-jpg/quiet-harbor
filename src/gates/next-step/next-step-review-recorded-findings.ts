import * as path from 'node:path';
import { REVIEW_FINDING_SEVERITIES } from '../../policy/profile-review-finding-policy';
import { resolvedRelatedIds } from '../review/review-related-findings';

import { isPlainRecord } from '../../core/records';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import type { ReviewCoverageContract } from '../review/review-coverage-ledger';
import { normalizeReviewEvidenceSha256, type NormalizedReviewReceiptEvidenceFields } from '../review/review-evidence-contract';
import {
    evaluateReviewFindingsValidationArtifactDispositions,
    resolveLockedReviewFindingPolicyFromPreflight,
    resolveLockedReviewFindingPolicyFromReceiptDisposition,
    type LockedReviewFindingPolicyResolution,
    type ReviewFindingsDispositionEvaluation
} from '../review/review-finding-disposition';
import {
    getReviewFindingsValidationArtifactPath,
    validateReviewFindingsValidationArtifact,
    validateReviewFindingsValidationArtifactForReceipt,
    type ReviewFindingsValidationArtifact,
    type ReviewFindingsValidationReceiptCheckResult
} from '../review/review-findings-validation-artifact';
import { getReviewOutputCorrectionArtifactPath } from '../review/review-output-correction';
import { reviewCorrectionWasSuperseded } from './next-step-review-correction-supersession';
import type { ReviewLaneReadRequest } from './next-step-review-artifact-types';
import type { ReviewContextEvidence } from './next-step-review-context-evidence';
import { readRejectedReviewCorrection } from './next-step-review-output-correction-evidence';

/** The recorded receipt of a lane with the hashes of the files it was recorded for. */
export interface RecordedReviewResult {
    receipt: Record<string, unknown>;
    fields: NormalizedReviewReceiptEvidenceFields;
    artifactSha256: string | null;
    context: Record<string, unknown>;
    contextSha256: string | null;
    contextReviewTreeStateSha256: string | null;
}

/** Hashes of the scope a fresh result must cover. A null hash falls back to the one the receipt recorded. */
export interface ReviewedScopeHashes {
    scopeSha256: string | null;
    reviewScopeSha256: string | null;
    codeScopeSha256: string | null;
}

/** Validated findings evaluated with the policy locked for their review. */
export interface EvaluatedReviewFindings {
    policyResolution: LockedReviewFindingPolicyResolution;
    disposition: ReviewFindingsDispositionEvaluation;
}

export interface RecordedReviewFindings {
    validation: ReviewFindingsValidationReceiptCheckResult;
    /** Set only when the validation is valid for the current scope. */
    evaluated: EvaluatedReviewFindings | null;
    /** The same receipt judged against its own recorded scope, read only when the current scope rejects it. */
    frozenValidationAccepted: boolean | null;
    frozen?: { validation: ReviewFindingsValidationReceiptCheckResult; evaluated: EvaluatedReviewFindings };
}

export function getPreflightScopeSha256(preflightPayload: Record<string, unknown> | null): string | null {
    const metrics = preflightPayload?.metrics && typeof preflightPayload.metrics === 'object' && !Array.isArray(preflightPayload.metrics)
        ? preflightPayload.metrics as Record<string, unknown>
        : null;
    const candidate = String(metrics?.scope_sha256 || metrics?.changed_files_sha256 || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(candidate) ? candidate : null;
}

function getReceiptOutputContractString(receipt: Record<string, unknown>, key: string): string | null {
    const contract = receipt.review_output_contract;
    const value = contract && typeof contract === 'object' && !Array.isArray(contract)
        ? (contract as Record<string, unknown>)[key]
        : null;
    return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
}

function getCoverageContractSha256(context: Record<string, unknown> | null): string | null {
    return isPlainRecord(context?.coverage_contract)
        ? String(context.coverage_contract.contract_sha256 || '').trim().toLowerCase() || null
        : null;
}

function validateRecordedFindings(
    lane: ReviewLaneReadRequest,
    recorded: RecordedReviewResult,
    scope: ReviewedScopeHashes
): ReviewFindingsValidationReceiptCheckResult {
    const { receipt, fields } = recorded;
    // A reused result is bound to the cycle it was reviewed in, a fresh one to the current preflight and context.
    const binding = fields.reusedExistingReview ? {
        expectedReviewContextPath: null,
        expectedReviewContextSha256: fields.reusedFromReviewContextSha256,
        expectedPreflightPath: null,
        expectedPreflightSha256: null,
        expectedScopeSha256: null,
        expectedReviewScopeSha256: fields.reusedFromReviewScopeSha256,
        expectedCodeScopeSha256: fields.reusedFromCodeScopeSha256,
        expectedReviewTreeStateSha256: fields.reusedFromReviewTreeStateSha256,
        expectedCoverageContractSha256: getReceiptOutputContractString(receipt, 'coverage_contract_sha256')
    } : {
        expectedReviewContextPath: lane.contextPath,
        expectedReviewContextSha256: recorded.contextSha256,
        expectedPreflightPath: lane.preflightPath,
        expectedPreflightSha256: lane.preflightSha256,
        expectedScopeSha256: scope.scopeSha256 || normalizeReviewEvidenceSha256(receipt.scope_sha256),
        expectedReviewScopeSha256: scope.reviewScopeSha256 || fields.reviewScopeSha256,
        expectedCodeScopeSha256: scope.codeScopeSha256 || fields.codeScopeSha256,
        expectedReviewTreeStateSha256: recorded.contextReviewTreeStateSha256,
        expectedCoverageContractSha256: getCoverageContractSha256(recorded.context)
    };
    return validateReviewFindingsValidationArtifactForReceipt({
        receipt,
        reviewArtifactPath: lane.artifactPath,
        expectedTaskId: lane.taskId,
        expectedReviewType: lane.reviewType,
        expectedReviewOutputSha256: typeof receipt.review_output_sha256 === 'string'
            ? receipt.review_output_sha256
            : null,
        expectedReviewArtifactSha256: recorded.artifactSha256,
        ...binding,
        expectedReviewContext: recorded.context,
        requireAccepted: true
    });
}

export function readRecordedReviewFindings(
    lane: ReviewLaneReadRequest,
    recorded: RecordedReviewResult,
    currentScope: ReviewedScopeHashes
): RecordedReviewFindings {
    const evaluate = (artifact: ReviewFindingsValidationArtifact | null): EvaluatedReviewFindings => {
        const policyResolution = recorded.fields.reusedExistingReview
            ? resolveLockedReviewFindingPolicyFromReceiptDisposition(recorded.receipt)
            : resolveLockedReviewFindingPolicyFromPreflight(lane.preflightPayload);
        const disposition = evaluateReviewFindingsValidationArtifactDispositions(artifact, policyResolution);
        const ref = recorded.receipt.review_findings_disposition_artifact;
        if (lane.repoRoot && recorded.fields.reusedExistingReview && disposition.counts_by_action.create_follow_up
            && isPlainRecord(ref) && typeof ref.artifact_sha256 === 'string') {
            const resolved = resolvedRelatedIds(lane.repoRoot, lane.reviewsRoot, lane.taskId, lane.reviewType, ref.artifact_sha256);
            for (const severity of REVIEW_FINDING_SEVERITIES) {
                const bucket = disposition.findings[severity];
                if (bucket.action !== 'create_follow_up') continue;
                bucket.ids = bucket.ids.filter(id => !resolved.has(id));
                disposition.counts_by_action.create_follow_up -= bucket.count - bucket.ids.length;
                bucket.count = bucket.ids.length;
            }
        }
        return { policyResolution, disposition };
    };
    const validation = validateRecordedFindings(lane, recorded, currentScope);
    if (validation.valid) {
        return {
            validation, evaluated: evaluate(validation.artifact), frozenValidationAccepted: null
        };
    }
    const frozen = validateRecordedFindings(lane, recorded, {
        scopeSha256: null, reviewScopeSha256: null, codeScopeSha256: null
    });
    return {
        validation, evaluated: null,
        frozenValidationAccepted: frozen.accepted,
        ...(frozen.valid && frozen.accepted ? { frozen: { validation: frozen, evaluated: evaluate(frozen.artifact) } } : {})
    };
}

/** Read a findings validation that no accepted receipt covers. A correction is set when the validation rejects the report. */
export function readRejectedReviewFindings(
    lane: ReviewLaneReadRequest,
    contextExists: boolean,
    { context, contextReviewTreeStateSha256 }: ReviewContextEvidence
): { violations: string[]; correction: ReturnType<typeof readRejectedReviewCorrection> | null } {
    const { reviewsRoot, taskId, reviewType, artifactPath, repoRoot } = lane;
    const reviewContextSha256 = contextExists ? readReviewArtifactFileSha256(lane.contextPath) : null;
    const validation = validateReviewFindingsValidationArtifact({
        artifactPath: getReviewFindingsValidationArtifactPath(artifactPath),
        expectedTaskId: taskId,
        expectedReviewType: reviewType,
        expectedReviewArtifactPath: artifactPath,
        expectedReviewContextPath: lane.contextPath,
        expectedReviewContextSha256: reviewContextSha256,
        expectedPreflightPath: lane.preflightPath,
        expectedPreflightSha256: lane.preflightSha256,
        expectedScopeSha256: getPreflightScopeSha256(lane.preflightPayload),
        expectedReviewTreeStateSha256: contextReviewTreeStateSha256,
        expectedCoverageContractSha256: getCoverageContractSha256(context),
        expectedReviewContext: context,
        requireAccepted: false
    });
    if (!validation.valid) {
        return { violations: validation.violations, correction: null };
    }
    if (validation.accepted || reviewCorrectionWasSuperseded(
        path.join(path.dirname(reviewsRoot), 'task-events'),
        taskId,
        reviewType,
        getReviewOutputCorrectionArtifactPath(artifactPath)
    )) {
        return { violations: [], correction: null };
    }
    const correction = readRejectedReviewCorrection({
        reviewsRoot, taskId, reviewType, artifactPath, repoRoot, reviewContextSha256,
        coverageContract: context?.coverage_contract as ReviewCoverageContract | undefined,
        rejectedViolations: validation.artifact?.validation_result.violations ?? []
    });
    return {
        violations: [`review findings validation artifact is rejected: ${correction.failureReason}`],
        correction
    };
}
