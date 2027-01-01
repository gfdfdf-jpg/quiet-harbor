import type { ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import { reviewContextRequiresFindingsOnlyArtifact } from '../review/review-findings-artifact-verdict';
import { getReviewFindingsValidationArtifactPath } from '../review/review-findings-validation-artifact';
import type { TaskQueueFollowUpFingerprintIndex } from '../review/review-follow-up-queue';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import { fileExists } from './next-step-review-artifact-files';
import type { ReviewArtifactState, ReviewLaneReadRequest } from './next-step-review-artifact-types';
import { readReviewContextEvidence } from './next-step-review-context-evidence';
import { resolveReviewFollowUpMaterializationMode } from './next-step-review-materialization-binding';
import { NO_REVIEW_OUTPUT_CORRECTION } from './next-step-review-output-correction-evidence';
import { readRejectedReviewFindings } from './next-step-review-recorded-findings';
import {
    getReceiptStateFields,
    readRecordedReviewResult,
    readReviewFindingsState,
    type ReviewFindingsState
} from './next-step-review-recorded-result';
import { readReviewReportVerdict, withoutVerdict, type ReviewReportVerdict } from './next-step-review-report-verdict';
import { resolveNextStepReviewVerdictAuthority } from './next-step-review-verdict-authority';

type RejectedReviewCorrection = ReturnType<typeof readRejectedReviewFindings>['correction'];

/** Read the context, report, receipt and findings of a review lane and judge them against the current preflight. */
export function readReviewLaneState(
    lane: ReviewLaneReadRequest,
    inspection: ValidationEvidenceInspection,
    taskQueueFollowUpFingerprintIndex: TaskQueueFollowUpFingerprintIndex | null | undefined
): ReviewArtifactState {
    const { reviewType, preflightPayload, contextPath, artifactPath, receiptPath } = lane;
    const authority = resolveNextStepReviewVerdictAuthority(preflightPayload, reviewType);
    const { passToken, failToken, violations } = authority;
    const contextExists = fileExists(contextPath);
    const artifactExists = fileExists(artifactPath);
    const receiptExists = fileExists(receiptPath);
    const reviewFollowUpMaterializationMode = resolveReviewFollowUpMaterializationMode(preflightPayload);

    const contextEvidence = readReviewContextEvidence(lane, contextExists, inspection);
    const { context, contextCurrent } = contextEvidence;
    const contextPreflightBindingViolationIndex = contextEvidence.preflightBindingViolationIndex === null
        ? null
        : violations.length + contextEvidence.preflightBindingViolationIndex;
    violations.push(...contextEvidence.violations);

    const requiresFindingsOnlyArtifact = reviewContextRequiresFindingsOnlyArtifact(context);
    const report = artifactExists
        ? readReviewReportVerdict(lane, authority, contextExists, contextEvidence, requiresFindingsOnlyArtifact)
        : withoutVerdict(['review artifact is missing']);
    violations.push(...report.violations);

    const receipt = receiptExists ? safeReadJson(receiptPath) : null;
    if (!receipt) {
        violations.push(receiptExists ? 'review receipt is invalid JSON' : 'review receipt is missing');
    }
    const result = context && receipt && artifactExists
        ? readRecordedReviewResult(lane, context, receipt, contextEvidence, inspection === 'retained_completed')
        : null;
    const findings = result && requiresFindingsOnlyArtifact
        ? readReviewFindingsState(
            lane, result, authority, reviewFollowUpMaterializationMode, taskQueueFollowUpFingerprintIndex
        )
        : null;
    violations.push(...(result?.violations ?? []), ...(findings?.violations ?? []));
    const receiptContractCurrent = contextCurrent && result?.violations.length === 0;
    const validation = findings?.findings.validation;
    const receiptCurrent = receiptContractCurrent && (!validation || (validation.valid && validation.accepted));

    const rejected = requiresFindingsOnlyArtifact && !receiptCurrent
        && fileExists(getReviewFindingsValidationArtifactPath(artifactPath))
        ? readRejectedReviewFindings(lane, contextExists, contextEvidence)
        : null;
    violations.push(...(rejected?.violations ?? []));
    const correction = rejected?.correction ?? null;

    const domainScopeCurrent = result?.domainScopeCurrent ?? false;
    const effectiveViolations = domainScopeCurrent
        ? violations.filter((_, index) => index !== contextPreflightBindingViolationIndex)
        : violations;
    return {
        reviewType, contextPath, artifactPath, receiptPath,
        contextExists, contextCurrent, artifactExists, receiptExists,
        // A present report, receipt or findings validation whose bytes the recorded result does not authenticate.
        recordedResultUnauthenticated: (receiptExists && !receipt)
            || Boolean(result?.unauthenticated || findings?.unauthenticated),
        receiptContractCurrent, passToken, failToken,
        ...getFindingsStateFields(artifactPath, findings, correction),
        ...resolveLaneVerdict(report, findings, correction, failToken),
        reviewFollowUpMaterializationMode,
        domainScopeCurrent,
        ready: effectiveViolations.length === 0,
        violations: effectiveViolations,
        contextReviewerIdentity: contextEvidence.contextReviewerIdentity,
        contextReviewTreeStateSha256: contextEvidence.contextReviewTreeStateSha256,
        ...getReceiptStateFields(result?.recorded.fields ?? null)
    };
}

/** A rejected report fails the review; otherwise recorded findings decide before the report's own verdict. */
function resolveLaneVerdict(
    report: ReviewReportVerdict,
    findings: ReviewFindingsState | null,
    correction: RejectedReviewCorrection,
    failToken: string
): Pick<ReviewArtifactState, 'verdictToken' | 'failed' | 'failureKind' | 'failureReason'> {
    if (correction) {
        return {
            verdictToken: failToken || null, failed: true,
            failureKind: correction.failureKind, failureReason: correction.failureReason
        };
    }
    const { failed, failureKind, failureReason } = report;
    const verdict = findings?.verdict;
    return {
        verdictToken: verdict ? verdict.token : report.verdictToken,
        failed: failed || Boolean(verdict?.violation), failureKind, failureReason
    };
}

/** The part of the public lane state that comes from the findings validation, its disposition and follow-ups. */
function getFindingsStateFields(
    artifactPath: string,
    state: ReviewFindingsState | null,
    correction: RejectedReviewCorrection
) {
    const findings = state?.findings;
    const reference = state?.dispositionReference;
    const followUps = state?.followUps;
    const retainedPendingFollowUpCount = followUps?.retainedPendingFollowUpCount ?? state?.frozenRetainedCount;
    return {
        reviewFindingsValidationAccepted: correction ? false : findings?.validation.accepted ?? null,
        frozenReviewFindingsValidationAccepted: findings?.frozenValidationAccepted ?? null,
        reviewFindingsValidationRejected: correction !== null,
        reviewFindingsValidationArtifactPath: correction
            ? getReviewFindingsValidationArtifactPath(artifactPath)
            : findings?.validation.reference?.artifact_path || null,
        ...(correction?.evidence ?? NO_REVIEW_OUTPUT_CORRECTION),
        reviewFindingsDisposition: findings?.evaluated?.disposition ?? null,
        frozenReviewFindingsDisposition: findings?.frozen?.evaluated.disposition ?? null,
        reviewFindingsDispositionArtifactPath: reference?.artifactPath ?? null,
        reviewFindingsDispositionArtifactSha256: reference?.artifactSha256 ?? null,
        reviewFindingsFollowUpArtifactPath: reference?.followUpArtifactPath ?? null,
        reviewFindingsFollowUpSatisfied: followUps?.satisfied ?? false,
        ...(retainedPendingFollowUpCount ? { retainedPendingFollowUpCount } : {}),
        previouslyBoundGroupedLane: followUps?.previouslyBoundGroupedLane ?? false
    };
}
