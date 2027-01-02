import type { ReviewReceipt } from '../../gate-runtime/review-context';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import {
    getReviewFindingsEvidenceFromValidationArtifact,
    type getReviewArtifactFindingsEvidence
} from '../completion/completion-verdict-findings';
import { normalizePath, toPlainRecord } from '../shared/helpers';
import {
    getReviewLaneArtifactEvidenceViolations,
    isCustomReviewLaneInSnapshot
} from '../review-context/review-context-lane';
import {
    getReviewReceiptExecutionEvidenceContractViolations,
    normalizeReviewReceiptEvidenceFields,
    type NormalizedReviewReceiptEvidenceFields,
    type ReviewEvidenceReviewerProvenance
} from '../review/review-evidence-contract';
import { reviewContextRequiresFindingsOnlyArtifact } from '../review/review-findings-artifact-verdict';
import {
    getReviewCoverageValidationSummaryContractViolations,
    type ReviewCoverageContract
} from '../review/review-coverage-ledger';
import {
    validateReviewFindingsValidationArtifactForReceipt,
    type ReviewFindingsValidationReceiptCheckOptions,
    type ReviewFindingsValidationReceiptCheckResult
} from '../review/review-findings-validation-artifact';
import {
    resolveLockedReviewFindingPolicyFromPreflight,
    resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence
} from '../review/review-finding-disposition';
import { validateReviewFindingsDispositionEvidence } from '../review/review-findings-disposition-evidence';
import {
    normalizeSha256String,
    readReviewReceiptSnapshot,
    resolveReviewContextTreeStateSha256,
    stringOrNull,
    validateDerivedReviewReceiptPath,
    type ReviewArtifactEntry
} from './required-reviews-check-evidence';

export interface ReviewReceiptTrustEvidence {
    receipt: ReviewReceipt | null;
    /** The receipt is bound to this task, review, artifact and review context. */
    receiptValid: boolean;
    reviewContextSha256: string | null;
    reviewerExecutionMode: string | null;
    reviewerIdentity: string | null;
    reviewerFallbackReason: string | null;
    reviewerProvenance: ReviewEvidenceReviewerProvenance;
    trustLevel: string | null;
    reusedExistingReview: boolean;
    reusedFromReviewTreeStateSha256: string | null;
    findingsEvidence: ReturnType<typeof getReviewArtifactFindingsEvidence> | null;
    findingsDisposition: ReturnType<typeof validateReviewFindingsDispositionEvidence> | null;
}

export interface ReviewReceiptTrustOptions {
    resolvedTaskId: string | null;
    reviewKey: string;
    reviewArtifact: ReviewArtifactEntry;
    receiptPath: string;
    /** The lane is required and not skipped, so missing evidence is a violation. */
    evidenceRequired: boolean;
    repoRoot: string | null;
    preflightPath?: string | null;
    preflightSha256?: string | null;
    preflightPayload: Record<string, unknown> | null;
    requireFindingsDispositionEvidence: boolean;
}

export function createEmptyReviewReceiptTrustEvidence(): ReviewReceiptTrustEvidence {
    return {
        receipt: null,
        receiptValid: false,
        reviewContextSha256: null,
        reviewerExecutionMode: null,
        reviewerIdentity: null,
        reviewerFallbackReason: null,
        reviewerProvenance: null,
        trustLevel: null,
        reusedExistingReview: false,
        reusedFromReviewTreeStateSha256: null,
        findingsEvidence: null,
        findingsDisposition: null
    };
}

function getPreflightScopeSha256(preflightPayload: Record<string, unknown> | null): string | null {
    const metrics = toPlainRecord(preflightPayload?.metrics);
    return normalizeSha256String(metrics?.scope_sha256) || normalizeSha256String(metrics?.changed_files_sha256);
}

function getReceiptBindingViolation(
    options: ReviewReceiptTrustOptions,
    receipt: ReviewReceipt,
    currentArtifactSha256: string | null
): string | null {
    const { reviewKey, evidenceRequired } = options;
    const { reviewContext, reviewContextSha256 } = options.reviewArtifact;
    const contextTreeStateSha256 = resolveReviewContextTreeStateSha256(reviewContext);
    const receiptTreeStateSha256 = normalizeSha256String(receipt.review_tree_state_sha256);
    if (receipt.task_id !== options.resolvedTaskId) {
        return `Review receipt for '${reviewKey}' belongs to a different task: ${receipt.task_id}.`;
    }
    if (receipt.review_type !== reviewKey) {
        return `Review receipt for '${reviewKey}' has mismatched review type: ${receipt.review_type}.`;
    }
    if (receipt.review_artifact_sha256 !== currentArtifactSha256) {
        return `Review artifact hash mismatch for '${reviewKey}'. Artifact was modified after receipt was issued.`;
    }
    if (evidenceRequired && !reviewContextSha256) {
        return `Required review '${reviewKey}' is missing a verifiable review-context hash.`;
    }
    if (evidenceRequired && !receipt.review_context_sha256) {
        return `Review receipt for '${reviewKey}' is missing review_context_sha256.`;
    }
    if (reviewContextSha256 && receipt.review_context_sha256 !== reviewContextSha256) {
        return `Review context hash mismatch for '${reviewKey}'. Review-context artifact was modified after receipt was issued.`;
    }
    if (evidenceRequired && contextTreeStateSha256 && !receiptTreeStateSha256) {
        return `Review receipt for '${reviewKey}' is missing review_tree_state_sha256.`;
    }
    if (contextTreeStateSha256 && receiptTreeStateSha256 && receiptTreeStateSha256 !== contextTreeStateSha256) {
        return `Review tree-state hash mismatch for '${reviewKey}'. ` +
            'Review-context tree_state does not match the receipt binding.';
    }
    return null;
}

/** Adds the reviewer identity, provenance and reuse claims of the receipt to the evidence. */
function collectReceiptReviewerClaims(
    reviewKey: string,
    receipt: ReviewReceipt,
    fields: NormalizedReviewReceiptEvidenceFields,
    evidence: ReviewReceiptTrustEvidence,
    errors: string[]
): void {
    if (receipt.reviewer_execution_mode) {
        evidence.reviewerExecutionMode = fields.reviewerExecutionMode;
        if (!evidence.reviewerExecutionMode) {
            errors.push(
                `Review receipt for '${reviewKey}' has invalid reviewer_execution_mode ` +
                `('${String(receipt.reviewer_execution_mode)}').`
            );
        }
    }
    evidence.reviewerIdentity = fields.reviewerIdentity;
    evidence.reviewerFallbackReason = fields.reviewerFallbackReason;
    if (receipt.reviewer_provenance != null) {
        evidence.reviewerProvenance = fields.reviewerProvenance;
        if (!evidence.reviewerProvenance) {
            errors.push(`Review receipt for '${reviewKey}' has invalid reviewer_provenance.`);
        }
    }
    evidence.trustLevel = fields.trustLevel;
    evidence.reusedExistingReview = fields.reusedExistingReview;
    evidence.reusedFromReviewTreeStateSha256 = fields.reusedFromReviewTreeStateSha256;
    if (evidence.reusedExistingReview && !evidence.reusedFromReviewTreeStateSha256) {
        errors.push(`Review receipt for '${reviewKey}' is missing reused_from_review_tree_state_sha256 for reused evidence.`);
    }
    evidence.reviewContextSha256 = fields.reviewContextSha256;
}

function getReceiptCoverageViolation(
    reviewKey: string,
    receipt: Record<string, unknown>,
    coverageContract: Record<string, unknown> | null
): string | null {
    const reviewCoverage = toPlainRecord(receipt.review_coverage);
    if (reviewCoverage?.status !== 'PASS') {
        return `Review receipt for '${reviewKey}' is missing complete review_coverage evidence.`;
    }
    const violations = coverageContract
        ? getReviewCoverageValidationSummaryContractViolations(
            reviewCoverage,
            coverageContract as unknown as ReviewCoverageContract
        )
        : [];
    return violations.length > 0
        ? `Review receipt coverage contract mismatch for '${reviewKey}': ${violations.join('; ')}`
        : null;
}

type FindingsValidationBindings = Partial<ReviewFindingsValidationReceiptCheckOptions>;

/** Reused findings stay bound to the review they came from, not to the current preflight. */
function getReusedFindingsBindings(receipt: ReviewReceipt): FindingsValidationBindings {
    const reviewOutputContract = toPlainRecord((receipt as unknown as Record<string, unknown>).review_output_contract);
    return {
        expectedReviewContextPath: null,
        expectedReviewContextSha256: stringOrNull(receipt.reused_from_review_context_sha256),
        expectedPreflightPath: null,
        expectedPreflightSha256: null,
        expectedScopeSha256: null,
        expectedReviewScopeSha256: stringOrNull(receipt.reused_from_review_scope_sha256),
        expectedCodeScopeSha256: stringOrNull(receipt.reused_from_code_scope_sha256),
        expectedReviewTreeStateSha256: stringOrNull(receipt.reused_from_review_tree_state_sha256),
        expectedCoverageContractSha256: normalizeSha256String(reviewOutputContract?.coverage_contract_sha256)
    };
}

function getCurrentFindingsBindings(
    options: ReviewReceiptTrustOptions,
    receipt: ReviewReceipt,
    coverageContract: Record<string, unknown> | null
): FindingsValidationBindings {
    const { reviewArtifact } = options;
    return {
        expectedReviewContextPath: reviewArtifact.reviewContextPath
            || reviewArtifact.path.replace(/\.md$/, '-review-context.json'),
        expectedReviewContextSha256: receipt.review_context_sha256 || reviewArtifact.reviewContextSha256 || null,
        expectedPreflightPath: options.preflightPath,
        expectedPreflightSha256: options.preflightSha256,
        expectedScopeSha256: getPreflightScopeSha256(options.preflightPayload),
        expectedReviewScopeSha256: stringOrNull(receipt.review_scope_sha256),
        expectedCodeScopeSha256: stringOrNull(receipt.code_scope_sha256),
        expectedReviewTreeStateSha256: resolveReviewContextTreeStateSha256(reviewArtifact.reviewContext),
        expectedCoverageContractSha256: normalizeSha256String(coverageContract?.contract_sha256)
    };
}

function collectFindingsDisposition(
    options: ReviewReceiptTrustOptions,
    receipt: ReviewReceipt,
    validation: ReviewFindingsValidationReceiptCheckResult,
    policyResolution: ReturnType<typeof resolveLockedReviewFindingPolicyFromPreflight>,
    evidence: ReviewReceiptTrustEvidence,
    errors: string[]
): void {
    const { reviewKey, repoRoot } = options;
    if (!validation.valid || !validation.artifact || !validation.reference) {
        return;
    }
    if (!repoRoot || !validation.artifact_sha256) {
        errors.push(
            `Required review '${reviewKey}' cannot validate findings dispositions without ` +
            'repo root and a hash-bound findings validation artifact.'
        );
        return;
    }
    const { reusedExistingReview } = evidence;
    const dispositionEvidence = validateReviewFindingsDispositionEvidence({
        repoRoot,
        receipt: receipt as unknown as Record<string, unknown>,
        receiptPath: options.receiptPath,
        reviewArtifactPath: options.reviewArtifact.path,
        expectedTaskId: options.resolvedTaskId || '',
        expectedReviewType: reviewKey,
        validationArtifact: validation.artifact,
        validationArtifactPath: validation.reference.artifact_path,
        validationArtifactSha256: validation.artifact_sha256,
        policyResolution,
        deferGroupedPublication: true,
        authenticatedPreflight: options.preflightPayload || undefined,
        expectedReceiptPath: reusedExistingReview ? stringOrNull(receipt.reused_from_receipt_path) : null,
        expectedReceiptSha256: reusedExistingReview ? stringOrNull(receipt.reused_from_receipt_sha256) : null,
        preferSnapshot: reusedExistingReview
    });
    errors.push(...dispositionEvidence.violations);
    evidence.findingsDisposition = dispositionEvidence;
}

/** Findings-only reviews carry no verdict: their coverage, validation and disposition evidence decides instead. */
function collectReceiptFindings(
    options: ReviewReceiptTrustOptions,
    receipt: ReviewReceipt,
    reviewContext: Record<string, unknown>,
    currentArtifactSha256: string | null,
    evidence: ReviewReceiptTrustEvidence,
    errors: string[]
): void {
    const { reviewKey, preflightPayload } = options;
    const receiptRecord = receipt as unknown as Record<string, unknown>;
    const { reusedExistingReview } = evidence;
    const coverageContract = toPlainRecord(reviewContext.coverage_contract);
    const coverageViolation = getReceiptCoverageViolation(reviewKey, receiptRecord, coverageContract);
    if (coverageViolation) {
        errors.push(coverageViolation);
    }
    const validation = validateReviewFindingsValidationArtifactForReceipt({
        receipt: receiptRecord,
        reviewArtifactPath: options.reviewArtifact.path,
        expectedTaskId: options.resolvedTaskId || '',
        expectedReviewType: reviewKey,
        expectedReviewOutputSha256: stringOrNull(receiptRecord.review_output_sha256),
        expectedReviewArtifactSha256: currentArtifactSha256,
        ...(reusedExistingReview
            ? getReusedFindingsBindings(receipt)
            : getCurrentFindingsBindings(options, receipt, coverageContract)),
        expectedReviewContext: reviewContext,
        requireAccepted: true
    });
    errors.push(...validation.violations);
    const policyResolution = reusedExistingReview
        ? resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receiptRecord)
        : resolveLockedReviewFindingPolicyFromPreflight(preflightPayload);
    evidence.findingsEvidence = getReviewFindingsEvidenceFromValidationArtifact(
        options.reviewArtifact.path,
        validation.artifact,
        policyResolution
    );
    if (options.requireFindingsDispositionEvidence) {
        collectFindingsDisposition(options, receipt, validation, policyResolution, evidence, errors);
    }
}

function collectReceiptEvidence(
    options: ReviewReceiptTrustOptions,
    receipt: ReviewReceipt,
    snapshotArtifactSha256: string | null,
    evidence: ReviewReceiptTrustEvidence,
    errors: string[]
): void {
    const { reviewKey, preflightPayload } = options;
    const { path: artifactPath, reviewContext } = options.reviewArtifact;
    const receiptRecord = receipt as unknown as Record<string, unknown>;
    const fields = normalizeReviewReceiptEvidenceFields(receiptRecord);
    evidence.receipt = receipt;
    if (preflightPayload && isCustomReviewLaneInSnapshot(preflightPayload, reviewKey)) {
        try {
            errors.push(...getReviewLaneArtifactEvidenceViolations({
                artifact: receiptRecord,
                preflight: preflightPayload,
                reviewType: reviewKey,
                label: `Review receipt for '${reviewKey}'`
            }));
        } catch (error: unknown) {
            errors.push(error instanceof Error ? error.message : String(error));
        }
    }
    const currentArtifactSha256 = snapshotArtifactSha256 ?? readReviewArtifactFileSha256(artifactPath);
    const executionEvidenceViolations = getReviewReceiptExecutionEvidenceContractViolations({
        reviewContext: reviewContext || null,
        receipt: receiptRecord
    });
    errors.push(...executionEvidenceViolations.map((violation) =>
        `Review receipt for '${reviewKey}' execution evidence violation: ${violation}.`
    ));
    const bindingViolation = getReceiptBindingViolation(options, receipt, currentArtifactSha256);
    if (bindingViolation) {
        errors.push(bindingViolation);
    } else {
        evidence.receiptValid = executionEvidenceViolations.length === 0;
    }
    collectReceiptReviewerClaims(reviewKey, receipt, fields, evidence, errors);
    if (reviewContext && reviewContextRequiresFindingsOnlyArtifact(reviewContext)) {
        collectReceiptFindings(options, receipt, reviewContext, currentArtifactSha256, evidence, errors);
    }
}

/** Violations and evidence found before a receipt stops being readable are kept: the caller still judges them. */
export function readReviewReceiptTrustEvidence(
    options: ReviewReceiptTrustOptions,
    errors: string[]
): ReviewReceiptTrustEvidence {
    const { reviewKey, reviewArtifact, receiptPath } = options;
    const artifactPath = reviewArtifact.path;
    const evidence = createEmptyReviewReceiptTrustEvidence();
    const receiptPathViolation = validateDerivedReviewReceiptPath({
        reviewKey,
        artifactPath,
        receiptPath,
        repoRoot: options.repoRoot
    });
    if (receiptPathViolation) {
        errors.push(receiptPathViolation);
        return evidence;
    }
    const receiptSnapshot = readReviewReceiptSnapshot({ reviewKey, reviewArtifact, artifactPath, receiptPath });
    if (receiptSnapshot.receipt) {
        try {
            collectReceiptEvidence(options, receiptSnapshot.receipt, receiptSnapshot.artifactSha256, evidence, errors);
        } catch {
            errors.push(`Review receipt for '${reviewKey}' is invalid JSON: ${normalizePath(receiptPath)}.`);
        }
    } else if (receiptSnapshot.receiptReadError) {
        errors.push(receiptSnapshot.receiptReadError);
    } else if (options.evidenceRequired) {
        errors.push(`Verifiable review receipt missing for '${reviewKey}': ${normalizePath(receiptPath)}. Run 'gate record-review-receipt' to fix.`);
    }
    return evidence;
}
