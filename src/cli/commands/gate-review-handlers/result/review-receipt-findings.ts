import { extractReviewVerdictToken } from '../../../../gate-runtime/review-context';
import type { ReviewRemediationReviewContract } from '../../../../gates/review-remediation/review-remediation-review-contract';
import {
    computeReviewRelevantScopeFingerprint,
    computeReviewReuseCodeScopeFingerprint,
    isNonTestReviewScope
} from '../../../../gates/review-reuse/review-reuse';
import { resolveReviewCoverageEvidenceSnapshotCommit, type ReviewCoverageContract } from '../../../../gates/review/review-coverage-ledger';
import { resolveLockedReviewFindingPolicyFromPreflight } from '../../../../gates/review/review-finding-disposition';
import {
    reviewContextRequiresFindingsOnlyArtifact,
    type JsonReviewFindingsArtifactValidation
} from '../../../../gates/review/review-findings-artifact-verdict';
import {
    buildReviewFindingsDispositionEvidence,
    buildReviewFindingsValidationEvidence,
    getPreflightScopeSha256
} from './review-findings-evidence';
import { validateFindingsOnlyReviewOutput } from './review-findings-output-validation';
import {
    buildInvalidFindingsReportError,
    terminalizeCompletedLaunchAfterFindingsRejection
} from './review-findings-rejection';

export interface ReceiptFindingsSubject {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    preflightPath: string;
    contextPath: string;
    artifactPath: string;
    rawReviewOutputPath?: string | null;
    rawReviewOutputSourcePath?: string | null;
    rawReviewOutputSha256?: string | null;
    rawReviewOutputSourceMtimeUtc?: string | null;
}

interface ReceiptFindingsInputs {
    preflight: Record<string, unknown>;
    preflightSha256: string | null;
    parsedReviewContext: Record<string, unknown>;
    contextSha256: string;
    reviewTreeStateSha256: string | null;
    reviewArtifactContent: string;
    artifactSha256: string | null;
    passVerdict: string;
    failVerdict: string;
}

/** Null means a legacy verdict-token artifact, which only a context without the findings-only contract may record. */
function validateReceiptFindingsReport(
    subject: ReceiptFindingsSubject,
    inputs: ReceiptFindingsInputs
): JsonReviewFindingsArtifactValidation | null {
    const { reviewType } = subject;
    const { reviewArtifactContent: reviewContent, parsedReviewContext: reviewContext, preflight } = inputs;
    const strictFindingsOnlyOutput = reviewContextRequiresFindingsOnlyArtifact(reviewContext);
    const legacyVerdictToken = strictFindingsOnlyOutput
        ? extractReviewVerdictToken(reviewContent, inputs.passVerdict, inputs.failVerdict, reviewType)
        : null;
    if (
        String(reviewContent || '').trim().startsWith('{')
        || (strictFindingsOnlyOutput && !legacyVerdictToken)
    ) {
        return validateFindingsOnlyReviewOutput({
            reviewContent,
            taskId: subject.taskId,
            reviewType,
            reviewContextSha256: inputs.contextSha256,
            reviewTreeStateSha256: inputs.reviewTreeStateSha256,
            coverageContract: reviewContext.coverage_contract as ReviewCoverageContract | null | undefined,
            reviewContext,
            expectedReviewExecutionContract: reviewContext.review_execution as ReviewRemediationReviewContract,
            repoRoot: subject.repoRoot,
            evidenceSnapshotCommit: resolveReviewCoverageEvidenceSnapshotCommit(preflight),
            preflight,
            artifactPath: subject.artifactPath
        });
    }
    if (strictFindingsOnlyOutput) {
        throw new Error(
            `Current '${reviewType}' review receipts require a verdict-free findings JSON report. ` +
            'Legacy PASS/FAIL verdict-token artifacts are readable history only and cannot satisfy a new review cycle.'
        );
    }
    return null;
}

/** Validate the report a receipt records and build its bound evidence; an invalid report is recorded as rejected. */
export async function evaluateReceiptFindings(subject: ReceiptFindingsSubject, inputs: ReceiptFindingsInputs) {
    const { repoRoot, taskId, reviewType, preflightPath, contextPath, artifactPath } = subject;
    const { preflight, preflightSha256, parsedReviewContext, contextSha256, artifactSha256, reviewTreeStateSha256 } = inputs;
    const findingsValidation = validateReceiptFindingsReport(subject, inputs);
    const reviewScopeFingerprint = computeReviewRelevantScopeFingerprint(preflight, repoRoot);
    const codeScopeFingerprint = computeReviewReuseCodeScopeFingerprint(reviewType, preflight, repoRoot);
    const scopeSha256 = getPreflightScopeSha256(preflight);
    const findingsValidationEvidence = findingsValidation && buildReviewFindingsValidationEvidence({
        taskId,
        reviewType,
        validation: findingsValidation,
        reviewOutputSha256: subject.rawReviewOutputSha256 || null,
        reviewArtifactPath: artifactPath,
        reviewArtifactSha256: artifactSha256,
        reviewContextPath: contextPath,
        reviewContextSha256: contextSha256,
        preflightPath,
        preflightSha256,
        scopeSha256,
        reviewScopeSha256: reviewScopeFingerprint.review_scope_sha256,
        codeScopeSha256: isNonTestReviewScope(reviewType)
            ? codeScopeFingerprint.code_scope_sha256
            : null,
        reviewTreeStateSha256,
        coverageContract: parsedReviewContext.coverage_contract as ReviewCoverageContract | null | undefined
    });
    if (
        findingsValidation && findingsValidationEvidence
        && (!findingsValidation.detected || !findingsValidation.valid || !findingsValidation.report)
    ) {
        await terminalizeCompletedLaunchAfterFindingsRejection({
            repoRoot,
            taskId,
            reviewType,
            reviewerIdentity: subject.reviewerIdentity,
            reviewContextPath: contextPath,
            rawReviewOutputContent: inputs.reviewArtifactContent,
            reviewOutputSourcePath: subject.rawReviewOutputSourcePath ?? subject.rawReviewOutputPath ?? null,
            reviewOutputSourceMtimeUtc: subject.rawReviewOutputSourceMtimeUtc,
            validationEvidence: findingsValidationEvidence
        });
        throw buildInvalidFindingsReportError(reviewType, findingsValidation.detected
            ? findingsValidation.violations
            : ['review output must be a JSON object.']);
    }
    const findingPolicyResolution = findingsValidationEvidence?.payload.validation_result.accepted
        ? resolveLockedReviewFindingPolicyFromPreflight(preflight)
        : null;
    const findingsDispositionEvidence = findingsValidationEvidence && findingPolicyResolution
        ? buildReviewFindingsDispositionEvidence({
            taskId,
            reviewType,
            reviewArtifactPath: artifactPath,
            validationEvidence: findingsValidationEvidence,
            policyResolution: findingPolicyResolution
        })
        : null;
    return {
        findingsValidation,
        findingsValidationEvidence,
        findingsDispositionEvidence,
        lowFindingsFixNowWithBlocking: !!findingPolicyResolution?.low_findings_fix_now_with_blocking,
        scopeSha256,
        reviewScopeFingerprint,
        codeScopeFingerprint
    };
}
