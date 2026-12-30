import type { ReviewRemediationReviewContract } from '../../../../gates/review-remediation/review-remediation-review-contract';
import {
    computeReviewRelevantScopeFingerprint,
    computeReviewReuseCodeScopeFingerprint,
    isNonTestReviewScope
} from '../../../../gates/review-reuse/review-reuse';
import { resolveReviewCoverageEvidenceSnapshotCommit, type ReviewCoverageContract } from '../../../../gates/review/review-coverage-ledger';
import { type ReviewFindingsDispositionEvaluation } from '../../../../gates/review/review-finding-disposition';
import { type JsonReviewFindingsArtifactValidation } from '../../../../gates/review/review-findings-artifact-verdict';
import { type UntrustedOutputReason } from './review-authenticated-output';
import {
    buildReviewFindingsValidationEvidence,
    evaluateReviewFindingsReportDispositionsFromPreflight,
    getPreflightScopeSha256
} from './review-findings-evidence';
import { validateFindingsOnlyReviewOutput } from './review-findings-output-validation';
import {
    buildInvalidFindingsReportError,
    terminalizeCompletedLaunchAfterFindingsRejection
} from './review-findings-rejection';
import { persistReviewOutputCorrectionRequired } from './review-output-correction-required';
import { type ResolvedReviewOutputInput } from './review-output-input';
import {
    requireFullReviewAfterCorrection,
    verifyPendingCorrectionOutput,
    type PendingReviewOutputCorrection,
    type ReviewedLane
} from './review-pending-output-correction';
import { assertReviewTreeStateFreshOrHistoricalFailure, sha256ReviewArtifactContent } from './review-result-output-safety';

interface SubmittedFindingsInputs {
    preflightPath: string;
    preflightPayload: Record<string, unknown>;
    preflightSha256: string | null;
    contextPath: string;
    reviewContext: Record<string, unknown>;
    reviewContextSha256: string;
    reviewTreeStateSha256: string | null;
    artifactPath: string;
    reviewOutput: ResolvedReviewOutputInput;
    /** Set when the submitted bytes are not the ones the completed launch authenticated. */
    untrustedOutputReason: UntrustedOutputReason | null;
}

function validateSubmittedFindings(
    lane: ReviewedLane,
    inputs: SubmittedFindingsInputs
): JsonReviewFindingsArtifactValidation {
    const { reviewContext, preflightPayload } = inputs;
    const validation = validateFindingsOnlyReviewOutput({
        reviewContent: inputs.reviewOutput.reviewContent,
        taskId: lane.taskId,
        reviewType: lane.reviewType,
        reviewContextSha256: inputs.reviewContextSha256,
        reviewContext,
        reviewTreeStateSha256: inputs.reviewTreeStateSha256,
        coverageContract: reviewContext.coverage_contract as ReviewCoverageContract | null | undefined,
        expectedReviewExecutionContract: reviewContext.review_execution as ReviewRemediationReviewContract,
        repoRoot: lane.repoRoot,
        evidenceSnapshotCommit: resolveReviewCoverageEvidenceSnapshotCommit(preflightPayload),
        preflight: preflightPayload,
        artifactPath: inputs.artifactPath
    });
    if (!inputs.untrustedOutputReason) {
        return validation;
    }
    return { ...validation, valid: false, report: null,
        violations: [...validation.violations, inputs.untrustedOutputReason === 'unpinned_legacy_findings'
            ? 'Completed reviewer output has no authenticated digest or preservable findings.'
            : 'Completed reviewer output does not match its authenticated digest.'] };
}

/** Record the rejection: as another attempt of the answered correction package, else against the completed launch. */
async function recordSubmittedFindingsRejection(
    lane: ReviewedLane,
    inputs: SubmittedFindingsInputs,
    validation: JsonReviewFindingsArtifactValidation,
    answeredCorrection: PendingReviewOutputCorrection | null
): Promise<void> {
    const { reviewOutput, preflightPayload } = inputs;
    if (answeredCorrection) {
        const verification = verifyPendingCorrectionOutput(answeredCorrection, {
            reviewContent: reviewOutput.reviewContent,
            reviewContextSha256: inputs.reviewContextSha256,
            reviewTreeStateSha256: inputs.reviewTreeStateSha256 || ''
        }, lane.reviewerIdentity);
        // A still-malformed response is not accepted or credited. Keep the original findings binding and
        // let the same authenticated reviewer use the remaining correction attempt.
        const authenticationViolations = verification.violations.filter(
            violation => violation !== 'Corrected output must contain a findings object.'
        );
        if (answeredCorrection.artifact.state === 'FULL_REVIEW_REQUIRED' || authenticationViolations.length > 0) {
            await requireFullReviewAfterCorrection(answeredCorrection, lane, authenticationViolations, {
                recordCorrectionAttempt: true
            });
        }
    }
    const reviewScopeFingerprint = computeReviewRelevantScopeFingerprint(preflightPayload, lane.repoRoot);
    const codeScopeFingerprint = computeReviewReuseCodeScopeFingerprint(lane.reviewType, preflightPayload, lane.repoRoot);
    const rejection = {
        ...lane,
        reviewContextPath: inputs.contextPath,
        rawReviewOutputContent: reviewOutput.reviewContent,
        findingsUntrusted: inputs.untrustedOutputReason !== null,
        reviewOutputSourcePath: reviewOutput.reviewOutputSourcePath,
        validationEvidence: buildReviewFindingsValidationEvidence({
            taskId: lane.taskId,
            reviewType: lane.reviewType,
            validation,
            reviewOutputSha256: sha256ReviewArtifactContent(reviewOutput.reviewContent),
            reviewArtifactPath: inputs.artifactPath,
            reviewArtifactSha256: null,
            reviewContextPath: inputs.contextPath,
            reviewContextSha256: inputs.reviewContextSha256,
            preflightPath: inputs.preflightPath,
            preflightSha256: inputs.preflightSha256,
            scopeSha256: getPreflightScopeSha256(preflightPayload),
            reviewScopeSha256: reviewScopeFingerprint.review_scope_sha256,
            codeScopeSha256: isNonTestReviewScope(lane.reviewType)
                ? codeScopeFingerprint.code_scope_sha256
                : null,
            reviewTreeStateSha256: inputs.reviewTreeStateSha256,
            coverageContract: inputs.reviewContext.coverage_contract as ReviewCoverageContract | null | undefined
        })
    };
    if (answeredCorrection) {
        await persistReviewOutputCorrectionRequired(rejection);
    } else {
        await terminalizeCompletedLaunchAfterFindingsRejection({
            ...rejection,
            reviewOutputSourceMtimeUtc: reviewOutput.reviewOutputSourceMtimeUtc
        });
    }
}

/**
 * The disposition of an accepted findings report. An invalid report is recorded as rejected and refused, except that a
 * trusted output with a legacy verdict token returns null and is recorded by that token.
 */
export async function resolveSubmittedFindingsDisposition(
    lane: ReviewedLane,
    inputs: SubmittedFindingsInputs,
    legacyVerdictToken: string | null,
    answeredCorrection: PendingReviewOutputCorrection | null
): Promise<ReviewFindingsDispositionEvaluation | null> {
    const validation = validateSubmittedFindings(lane, inputs);
    if (validation.detected && validation.valid && validation.report) {
        return evaluateReviewFindingsReportDispositionsFromPreflight(validation.report, inputs.preflightPayload);
    }
    await recordSubmittedFindingsRejection(lane, inputs, validation, answeredCorrection);
    if (!inputs.untrustedOutputReason && legacyVerdictToken) {
        return null;
    }
    // A legacy report without a digest cannot prove it predates a tree change. Preserve the
    // specific stale-tree refusal before rejecting its unauthenticated findings as well.
    if (
        inputs.untrustedOutputReason === 'unpinned_legacy_findings'
        && legacyVerdictToken
        && inputs.reviewContext.tree_state != null
    ) {
        assertReviewTreeStateFreshOrHistoricalFailure({
            repoRoot: lane.repoRoot, reviewContext: inputs.reviewContext, contextPath: inputs.contextPath,
            gateName: 'record-review-result', allowHistoricalFailedReviewResult: false
        });
    }
    throw buildInvalidFindingsReportError(lane.reviewType, validation.violations);
}
