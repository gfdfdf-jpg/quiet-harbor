import {
    buildReviewVerdictTokenSet,
    extractReviewVerdictSectionTokenMatch
} from '../../gate-runtime/review-context';
import { readReviewArtifactTextFile } from '../../gate-runtime/review-artifacts';
import {
    normalizeReviewFindingsValidationReceiptReference,
    validateReviewFindingsValidationArtifactForReceipt
} from '../review/review-findings-validation-artifact';
import {
    resolveLockedReviewFindingPolicyFromReceiptDisposition,
    reviewFindingsValidationArtifactHasBlockingFindings
} from '../review/review-finding-disposition';
import { readRecordedReviewerIdentity } from './review-reuse-telemetry-events';
import { type StrictReusedReviewEvidenceValidationInput } from './review-reuse-telemetry-types';
import {
    reviewerProvenanceMatches,
    validateHistoricalReviewRecordedReceiptSnapshot,
    validateHistoricalReviewRecordedReviewArtifactPath,
    validateHistoricalReviewRecordedRuntimeReviewPath
} from './review-reuse-telemetry-diagnostics';
import {
    getReviewPassVerdict,
    isPlainRecord,
    normalizeLowerString
} from './review-reuse-telemetry-normalization';

type RecordedReviewExpectation = Pick<StrictReusedReviewEvidenceValidationInput,
    'repoRoot' | 'taskId' | 'reviewType' | 'reviewerIdentity' | 'reviewerProvenance'>;

export function validateStrictReviewRecordedDetails(
    details: Record<string, unknown>,
    input: RecordedReviewExpectation,
    label: string
): string | null {
    const pathError = validateReviewRecordedCanonicalPaths(details, input, label);
    if (pathError) {
        return pathError;
    }
    const snapshotError = validateReviewRecordedSnapshots(details, input, label);
    if (snapshotError) {
        return snapshotError;
    }
    const reviewerError = validateReviewRecordedReviewerBinding(details, input, label);
    if (reviewerError) {
        return reviewerError;
    }
    const verdictError = validateReviewRecordedPassVerdict(details, input, label);
    if (verdictError) {
        return verdictError;
    }
    return null;
}

function validateReviewRecordedCanonicalPaths(
    details: Record<string, unknown>,
    input: RecordedReviewExpectation,
    label: string
): string | null {
    const taskId = String(input.taskId || '').trim();
    const reviewType = normalizeLowerString(input.reviewType);
    const receiptPathValidation = validateHistoricalReviewRecordedRuntimeReviewPath({
        repoRoot: input.repoRoot,
        rawPath: details.receipt_path ?? details.receiptPath,
        taskId,
        reviewType,
        expectedFileName: `${taskId}-${reviewType}-receipt.json`,
        artifactLabel: `${label} receipt`,
        missingReason: 'receipt_path'
    });
    if (!receiptPathValidation.valid) {
        return `${label}: ${receiptPathValidation.message}`;
    }
    const reviewArtifactPathValidation = validateHistoricalReviewRecordedRuntimeReviewPath({
        repoRoot: input.repoRoot,
        rawPath: details.review_artifact_path ?? details.reviewArtifactPath,
        taskId,
        reviewType,
        expectedFileName: `${taskId}-${reviewType}.md`,
        artifactLabel: `${label} review artifact`,
        missingReason: 'review_artifact_path'
    });
    if (!reviewArtifactPathValidation.valid) {
        return `${label}: ${reviewArtifactPathValidation.message}`;
    }
    return null;
}

function validateReviewRecordedSnapshots(
    details: Record<string, unknown>,
    input: RecordedReviewExpectation,
    label: string
): string | null {
    const identity = { taskId: input.taskId, reviewType: input.reviewType };
    const artifactValidation = validateHistoricalReviewRecordedReviewArtifactPath(details, input.repoRoot, identity);
    if (!artifactValidation.valid) {
        return `${label}: ${artifactValidation.message}`;
    }
    const receiptValidation = validateHistoricalReviewRecordedReceiptSnapshot(details, input.repoRoot, identity);
    if (!receiptValidation.valid) {
        return `${label}: ${receiptValidation.message}`;
    }
    return null;
}

function validateReviewRecordedReviewerBinding(
    details: Record<string, unknown>,
    input: RecordedReviewExpectation,
    label: string
): string | null {
    if (
        normalizeLowerString(details.reviewer_execution_mode ?? details.reviewerExecutionMode) !== 'delegated_subagent'
        || readRecordedReviewerIdentity(details) !== String(input.reviewerIdentity || '').trim()
    ) {
        return `${label}: reviewer identity or execution mode does not match reused receipt`;
    }
    const eventProvenance = details.reviewer_provenance ?? details.reviewerProvenance;
    if (!isPlainRecord(input.reviewerProvenance) || !reviewerProvenanceMatches(eventProvenance, input.reviewerProvenance)) {
        return `${label}: reviewer_provenance does not match preserved historical invocation provenance`;
    }
    return null;
}

function validateReviewRecordedPassVerdict(
    details: Record<string, unknown>,
    input: RecordedReviewExpectation,
    label: string
): string | null {
    const artifactValidation = validateHistoricalReviewRecordedReviewArtifactPath(
        details,
        input.repoRoot,
        { taskId: input.taskId, reviewType: input.reviewType }
    );
    if (!artifactValidation.valid) {
        return `${label}: ${artifactValidation.message}`;
    }
    const outputContractCandidate = details.review_output_contract ?? details.reviewOutputContract;
    const outputContract: Record<string, unknown> | null = isPlainRecord(outputContractCandidate)
        ? outputContractCandidate as Record<string, unknown>
        : null;
    const outputFormat = String(
        details.review_output_format
        ?? details.reviewOutputFormat
        ?? outputContract?.format
        ?? ''
    ).trim().toLowerCase();
    const validationReference = normalizeReviewFindingsValidationReceiptReference(
        details.review_findings_validation ?? details.reviewFindingsValidation
    );
    if (outputFormat === 'findings_json' || validationReference) {
        return validateReviewRecordedFindings(details, outputContract, artifactValidation.expectedSha256, input, label);
    }
    const artifactText = readReviewArtifactTextFile(artifactValidation.resolvedPath);
    const verdict = extractReviewVerdictSectionTokenMatch(
        artifactText,
        buildReviewVerdictTokenSet(input.reviewType, getReviewPassVerdict(input.reviewType))
    );
    if (verdict?.outcome !== 'pass') {
        return `${label}: review artifact snapshot does not contain a PASS verdict`;
    }
    return null;
}

function readTrimmedString(record: Record<string, unknown> | null, key: string, alias?: string): string | null {
    const value = record?.[key] ?? (alias ? record?.[alias] : undefined);
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function validateReviewRecordedFindings(
    details: Record<string, unknown>,
    outputContract: Record<string, unknown> | null,
    reviewArtifactSha256: string,
    input: Pick<RecordedReviewExpectation, 'taskId' | 'reviewType'>,
    label: string
): string | null {
    const reusedExistingReview = details.reused_existing_review === true || details.reusedExistingReview === true;
    const sourceReviewArtifactPath = String(
        details.review_artifact_path
        ?? details.reviewArtifactPath
        ?? ''
    ).trim();
    if (!sourceReviewArtifactPath) {
        return `${label}: findings JSON review artifact path is missing from REVIEW_RECORDED telemetry`;
    }
    const validation = validateReviewFindingsValidationArtifactForReceipt({
        receipt: details,
        reviewArtifactPath: sourceReviewArtifactPath,
        expectedTaskId: input.taskId,
        expectedReviewType: input.reviewType,
        expectedReviewOutputSha256: readTrimmedString(details, 'review_output_sha256', 'reviewOutputSha256')
            || readTrimmedString(outputContract, 'raw_output_sha256'),
        expectedReviewArtifactSha256: reviewArtifactSha256,
        expectedReviewContextSha256: reusedExistingReview
            ? readTrimmedString(details, 'reused_from_review_context_sha256', 'reusedFromReviewContextSha256')
            : readTrimmedString(details, 'review_context_sha256', 'reviewContextSha256'),
        expectedPreflightSha256: reusedExistingReview
            ? null
            : readTrimmedString(details, 'preflight_sha256', 'preflightSha256'),
        expectedScopeSha256: reusedExistingReview
            ? null
            : readTrimmedString(details, 'scope_sha256', 'scopeSha256'),
        expectedReviewScopeSha256: reusedExistingReview
            ? readTrimmedString(details, 'reused_from_review_scope_sha256', 'reusedFromReviewScopeSha256')
            : readTrimmedString(details, 'review_scope_sha256', 'reviewScopeSha256'),
        expectedCodeScopeSha256: reusedExistingReview
            ? readTrimmedString(details, 'reused_from_code_scope_sha256', 'reusedFromCodeScopeSha256')
            : readTrimmedString(details, 'code_scope_sha256', 'codeScopeSha256'),
        expectedReviewTreeStateSha256: reusedExistingReview
            ? readTrimmedString(details, 'reused_from_review_tree_state_sha256', 'reusedFromReviewTreeStateSha256')
            : readTrimmedString(details, 'review_tree_state_sha256', 'reviewTreeStateSha256'),
        expectedCoverageContractSha256: readTrimmedString(outputContract, 'coverage_contract_sha256'),
        requireAccepted: true,
        preferSnapshot: true
    });
    if (!validation.valid) {
        return `${label}: findings validation artifact is invalid: ${validation.violations.join(' ')}`;
    }
    if (reviewFindingsValidationArtifactHasBlockingFindings(
        validation.artifact,
        resolveLockedReviewFindingPolicyFromReceiptDisposition(details)
    )) {
        return `${label}: findings validation artifact contains policy-blocking active findings or residual risks`;
    }
    return null;
}
