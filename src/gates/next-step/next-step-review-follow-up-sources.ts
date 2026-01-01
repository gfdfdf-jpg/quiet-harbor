import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { normalizeReviewReceiptEvidenceFields } from '../review/review-evidence-contract';
import type { ReviewFindingsDispositionArtifact } from '../review/review-findings-disposition-artifact';
import {
    validateReviewFindingsValidationArtifactForReceipt,
    type ReviewFindingsValidationArtifact
} from '../review/review-findings-validation-artifact';
import { authenticateFollowUpDisposition, recordString } from '../review/review-follow-up-history';
import type { CurrentReviewFollowUpMaterializationBinding } from './next-step-review-materialization-binding';
import type { AuthenticatedReviewReceiptSnapshot } from './next-step-review-receipt-snapshot';

export function resolveAuthenticatedReviewFollowUpSources(options: {
    repoRoot: string;
    parentTaskId: string;
    reviewType: string;
    followUpArtifact: Record<string, unknown>;
    followUpArtifactPath: string;
    receiptEvidence: AuthenticatedReviewReceiptSnapshot;
    currentMaterializationBinding: CurrentReviewFollowUpMaterializationBinding;
}): {
    validationArtifact: ReviewFindingsValidationArtifact | null;
    dispositionArtifact: ReviewFindingsDispositionArtifact | null;
    dispositionArtifactSha256: string | null;
    diagnostics: string[];
} {
    const receiptEvidence = options.receiptEvidence;
    const fields = normalizeReviewReceiptEvidenceFields(receiptEvidence.receipt);
    const validation = validateReviewFindingsValidationArtifactForReceipt({
        receipt: receiptEvidence.receipt,
        reviewArtifactPath: receiptEvidence.reviewArtifactPath,
        expectedTaskId: options.parentTaskId,
        expectedReviewType: options.reviewType,
        expectedReviewOutputSha256: recordString(receiptEvidence.receipt, 'review_output_sha256'),
        expectedReviewArtifactSha256: receiptEvidence.reviewArtifactSha256,
        expectedReviewContextPath: fields.reusedExistingReview ? null : receiptEvidence.reviewContextPath,
        expectedReviewContextSha256: fields.reusedExistingReview
            ? fields.reusedFromReviewContextSha256 : readReviewArtifactFileSha256(receiptEvidence.reviewContextPath),
        expectedPreflightPath: fields.reusedExistingReview ? null : options.currentMaterializationBinding.preflightPath,
        expectedPreflightSha256: fields.reusedExistingReview ? null : options.currentMaterializationBinding.preflightSha256,
        expectedReviewTreeStateSha256: fields.reusedExistingReview
            ? fields.reusedFromReviewTreeStateSha256 : fields.reviewTreeStateSha256,
        expectedReviewContext: receiptEvidence.reviewContext,
        requireAccepted: true,
        preferSnapshot: true
    });
    return authenticateFollowUpDisposition(options, receiptEvidence, validation);
}
