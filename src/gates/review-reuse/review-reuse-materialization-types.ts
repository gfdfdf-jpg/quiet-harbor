import type { normalizeReviewReceiptReviewerProvenance, ReviewReceipt } from '../../gate-runtime/review-context';
import type { ReviewRemediationReviewContractValidationAuthority } from '../review-remediation/review-remediation-review-contract';
import type { ReviewExecutionEvidenceBindings } from '../review/review-evidence-contract';
import type { ReviewFindingsDispositionArtifact } from '../review/review-findings-disposition-artifact';
import type { ReviewFindingsReport } from '../review/review-findings-schema';
import type { ReviewFindingsValidationArtifact } from '../review/review-findings-validation-artifact';
import type {
    computeReviewRelevantScopeFingerprint,
    computeReviewReuseCodeScopeFingerprint,
    ReviewContextReuseContractBindings
} from './review-reuse';
import type { HistoricalReviewReuseCandidate } from './review-reuse-validation';

export interface MaterializeReusedReviewEvidenceOptions {
    /** Native build/restart authority, including a validated staged decision before its restart event is published. */
    reviewExecutionValidationAuthority?: ReviewRemediationReviewContractValidationAuthority | null;
    repoRoot: string;
    taskId: string;
    reviewType: string;
    preflightPath?: string | null;
    preflightPayload: Record<string, unknown>;
    reviewContextPath: string;
    artifactPath: string;
    receiptPath: string;
    nonTestReviewScope: boolean;
    codeScopeFingerprint: ReturnType<typeof computeReviewReuseCodeScopeFingerprint>;
    reviewScopeFingerprint: ReturnType<typeof computeReviewRelevantScopeFingerprint>;
    currentPreflightHash: string | null;
    currentReviewContextSha256: string | null;
    currentReviewTreeStateSha256: string | null;
    currentContextReuseSha256: string | null;
    candidate: HistoricalReviewReuseCandidate;
    reusedFromReceiptPath: string | null;
    reusedFromReceiptSha256: string | null;
    receipt: ReviewReceipt;
    reviewerExecutionMode: string;
    reviewerIdentity: string;
    historicalReviewerProvenance: NonNullable<ReturnType<typeof normalizeReviewReceiptReviewerProvenance>>;
    expectedContextSha256: string | null;
    expectedContextReuseSha256: string | null;
    historicalSchema3ContextReuseHashMatches: boolean;
    authenticatedHistoricalGroupedWindow?: boolean;
    expectedReviewTreeStateSha256: string | null;
    expectedReviewScopeSha256: string | null;
    expectedCodeScopeSha256: string | null;
    contextContractBindingsRequired: boolean;
    currentReviewContextContractBindings: ReviewContextReuseContractBindings;
    historicalReviewArtifactSha256: string;
    artifactText: string;
}

export interface ReusedReviewFindingsDispositionEvidence {
    artifactPath: string;
    snapshotPath: string;
    artifactSha256: string;
    payload: ReviewFindingsDispositionArtifact;
}

export interface ReusedReviewFindingsValidationEvidence {
    artifactPath: string;
    snapshotPath: string;
    artifactSha256: string;
    payload: ReviewFindingsValidationArtifact;
    report: ReviewFindingsReport;
    rawOutputSha256: string | null;
    dispositionEvidence: ReusedReviewFindingsDispositionEvidence;
    historicalExecutionBindings: ReviewExecutionEvidenceBindings | null;
}
