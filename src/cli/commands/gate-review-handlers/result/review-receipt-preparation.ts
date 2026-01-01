import { sha256RedactedJsonPayload } from '../../../../core/redaction';
import { buildReviewReceipt, type ReviewReceiptReviewerProvenance } from '../../../../gate-runtime/review-context';
import { type ReviewerProviderModel } from '../../../../gate-runtime/review/reviewer-provider-model';
import { readTaskCriteriaBinding } from '../../../../gates/review-context/review-context-task-criteria-binding';
import { buildAcceptedReviewClaims } from '../../../../gates/review-remediation/test-only-review-preservation';
import { computeReviewContextReuseHash, isNonTestReviewScope, resolveReviewContextReuseContractBindings,
    type computeReviewRelevantScopeFingerprint, type computeReviewReuseCodeScopeFingerprint } from '../../../../gates/review-reuse/review-reuse';
import { type ReviewCoverageContract, type ReviewCoverageValidationSummary } from '../../../../gates/review/review-coverage-ledger';
import { REVIEW_EVIDENCE_REQUIRED_TRUST_LEVEL } from '../../../../gates/review/review-evidence-contract';
import { type ReviewFindingsReport } from '../../../../gates/review/review-findings-schema';
import { buildDomainScopeFingerprints } from '../../../../gates/scope/domain-scope-fingerprints';
import { normalizePath } from '../../../../gates/shared/helpers';
import { type ReviewExecutionRuntimeBindings } from '../context/review-context-runtime-validation';
import { assertArtifactReviewLaneEvidence, type AuthenticatedReviewLaneContract } from '../review-lane-contract';
import { summarizeReviewFindingsDispositionEvidence, summarizeReviewFindingsReport, summarizeReviewFindingsValidationEvidence,
    type ReviewFindingsDispositionEvidence, type ReviewFindingsValidationEvidence } from './review-findings-evidence';
import { buildBaselineWithoutFixNowItems, buildReviewRemediationBaselineEvidence,
    type ReviewRemediationBaselineEvidence } from './review-remediation-baseline-evidence';
import { type ParsedReviewerIdentity } from './review-result-handler-contract';

interface ReviewReceiptInputs extends ParsedReviewerIdentity {
    repoRoot: string; taskId: string; reviewType: string; artifactPath: string; artifactSha256: string | null;
    preflight: Record<string, unknown>; preflightSha256: string | null; scopeSha256: string | null;
    parsedReviewContext: Record<string, unknown>; contextSha256: string; reviewTreeStateSha256: string | null;
    reviewScopeFingerprint: ReturnType<typeof computeReviewRelevantScopeFingerprint>;
    codeScopeFingerprint: ReturnType<typeof computeReviewReuseCodeScopeFingerprint>;
    reviewExecutionBindings: ReviewExecutionRuntimeBindings; reviewLaneContract: AuthenticatedReviewLaneContract;
    reviewerProvenance: ReviewReceiptReviewerProvenance | null; reviewerProviderModel: ReviewerProviderModel;
    rawReviewOutputPath?: string | null; rawReviewOutputSha256?: string | null;
    rawReviewOutputSourceMtimeUtc?: string | null; reviewMaterializationFidelity?: string | null;
    historicalStaleReviewResultReason: string | null; coverageValidation: ReviewCoverageValidationSummary | null;
    findingsReport: ReviewFindingsReport | null; findingsValidationEvidence: ReviewFindingsValidationEvidence | null;
    findingsDispositionEvidence: ReviewFindingsDispositionEvidence | null;
}

/** The receipt before its result fields: what was reviewed, under which contracts and by whom. */
function buildReceiptBindings(inputs: ReviewReceiptInputs) {
    const { preflight, parsedReviewContext, reviewExecutionBindings } = inputs;
    const reviewContextContractBindings = resolveReviewContextReuseContractBindings(parsedReviewContext);
    return buildReviewReceipt({
        taskId: inputs.taskId,
        reviewType: inputs.reviewType,
        preflightSha256: inputs.preflightSha256,
        scopeSha256: inputs.scopeSha256,
        reviewScopeSha256: inputs.reviewScopeFingerprint.review_scope_sha256,
        codeScopeSha256: isNonTestReviewScope(inputs.reviewType)
            ? inputs.codeScopeFingerprint.code_scope_sha256
            : null,
        domainScopeFingerprints: buildDomainScopeFingerprints({
            repoRoot: inputs.repoRoot,
            detectionSource: String(preflight.detection_source || 'git_auto'),
            includeUntracked: preflight.include_untracked !== false,
            changedFiles: Array.isArray(preflight.changed_files) ? preflight.changed_files as string[] : []
        }),
        reviewContextSha256: inputs.contextSha256,
        reviewTreeStateSha256: inputs.reviewTreeStateSha256,
        reviewExecutionMode: reviewExecutionBindings.review_execution_mode,
        reviewExecutionContractSha256: reviewExecutionBindings.review_execution_contract_sha256,
        reviewExecutionFullScopeSha256: reviewExecutionBindings.review_execution_full_scope_sha256,
        reviewExecutionCompleteScopeLineageSha256:
            reviewExecutionBindings.review_execution_complete_scope_lineage_sha256,
        reviewExecutionFindingReconciliationSha256:
            reviewExecutionBindings.review_execution_finding_reconciliation_sha256,
        reviewContextReuseSha256: computeReviewContextReuseHash(parsedReviewContext),
        taskCriteriaBindingSha256: readTaskCriteriaBinding(parsedReviewContext.task_criteria_binding)?.sha256,
        reviewCoverageContractSha256: reviewContextContractBindings.coverageContractSha256,
        reviewRuleContextSha256: reviewContextContractBindings.ruleContextSha256,
        reviewArtifactSha256: inputs.artifactSha256,
        reviewerExecutionMode: inputs.reviewerExecutionMode,
        reviewerIdentity: inputs.reviewerIdentity,
        reviewerFallbackReason: inputs.reviewerFallbackReason,
        reviewerProvenance: inputs.reviewerProvenance,
        trustLevel: REVIEW_EVIDENCE_REQUIRED_TRUST_LEVEL
    });
}

/** Receipt fields of an accepted findings report, in their recorded order. */
function buildFindingsReceiptFields(
    report: ReviewFindingsReport,
    inputs: Pick<ReviewReceiptInputs, 'findingsValidationEvidence' | 'findingsDispositionEvidence' | 'rawReviewOutputSha256'
        | 'artifactSha256' | 'contextSha256' | 'reviewTreeStateSha256' | 'reviewExecutionBindings' | 'reviewerIdentity'
        | 'reviewerProvenance'>
): Record<string, unknown> {
    const { findingsValidationEvidence: validation, findingsDispositionEvidence: disposition } = inputs;
    const reportSha256 = sha256RedactedJsonPayload(report);
    if (!disposition) {
        throw new Error('Accepted findings JSON receipts require a hash-bound review_findings_disposition artifact.');
    }
    return {
        review_output_format: 'findings_json',
        review_output_schema_version: report.schema_version,
        review_findings_report_sha256: reportSha256,
        review_findings_report: report,
        review_findings_summary: summarizeReviewFindingsReport(report),
        review_findings_disposition: disposition.payload.disposition_result,
        review_findings_disposition_artifact: summarizeReviewFindingsDispositionEvidence(disposition),
        ...(validation ? { review_findings_validation: summarizeReviewFindingsValidationEvidence(validation) } : {}),
        review_output_contract: {
            schema_version: 1,
            format: 'findings_json',
            report_sha256: reportSha256,
            validation_artifact_sha256: validation?.artifactSha256 || null,
            validation_result_sha256: validation?.payload.validation_result_sha256 || null,
            disposition_artifact_sha256: disposition.artifactSha256,
            disposition_result_sha256: disposition.payload.disposition_result_sha256,
            raw_output_sha256: inputs.rawReviewOutputSha256 || null,
            review_artifact_sha256: inputs.artifactSha256,
            review_context_sha256: inputs.contextSha256,
            review_tree_state_sha256: inputs.reviewTreeStateSha256,
            ...inputs.reviewExecutionBindings,
            coverage_contract_sha256: report.coverage_ledger.coverage_contract_sha256,
            reviewer_identity: inputs.reviewerIdentity,
            reviewer_provenance_event_sha256: inputs.reviewerProvenance?.event_sha256 ?? null
        }
    };
}

type ReceiptEvidenceInputs = Pick<ReviewReceiptInputs, 'repoRoot' | 'taskId' | 'reviewType' | 'preflight'
    | 'parsedReviewContext' | 'findingsValidationEvidence' | 'findingsDispositionEvidence'>;

/** Fix-now findings cannot be recorded without a baseline; for any other review it is kept when it can be bound. */
function buildReceiptRemediationBaseline(
    inputs: ReceiptEvidenceInputs & Pick<ReviewReceiptInputs, 'artifactPath' | 'artifactSha256' | 'reviewTreeStateSha256'>,
    receipt: Record<string, unknown>,
    receiptSha256: string
): ReviewRemediationBaselineEvidence | null {
    const {
        preflight, parsedReviewContext, artifactSha256, reviewTreeStateSha256,
        findingsValidationEvidence, findingsDispositionEvidence
    } = inputs;
    const hasFixNowItems = (findingsDispositionEvidence?.payload.summary.fix_now_count || 0) > 0;
    if (
        !findingsValidationEvidence
        || !findingsDispositionEvidence
        || !artifactSha256
        || !reviewTreeStateSha256
        || !Array.isArray(preflight.changed_files)
    ) {
        if (hasFixNowItems) {
            throw new Error('fix_now review findings require complete remediation baseline evidence.');
        }
        return null;
    }
    const baseline = {
        repoRoot: inputs.repoRoot,
        taskId: inputs.taskId,
        reviewType: inputs.reviewType,
        reviewTreeStateSha256,
        changedFiles: preflight.changed_files as string[],
        reviewArtifactPath: inputs.artifactPath,
        reviewArtifactSha256: artifactSha256,
        receipt,
        receiptSha256,
        validationEvidence: findingsValidationEvidence,
        dispositionEvidence: findingsDispositionEvidence,
        profilePolicySnapshot: preflight.profile_policy_snapshot,
        originCoverageContract: parsedReviewContext.coverage_contract as ReviewCoverageContract | undefined
    };
    return hasFixNowItems
        ? buildReviewRemediationBaselineEvidence(baseline)
        : buildBaselineWithoutFixNowItems({ ...baseline, reviewContext: parsedReviewContext });
}

/** The claims a later test-only change may keep: only of an accepted non-test review without fix-now findings. */
function buildReceiptAcceptedClaims(
    inputs: ReceiptEvidenceInputs,
    receipt: Record<string, unknown>,
    receiptSha256: string
): ReturnType<typeof buildAcceptedReviewClaims> | null {
    const { preflight, parsedReviewContext, findingsValidationEvidence, findingsDispositionEvidence } = inputs;
    const policySnapshotHash = (preflight.profile_policy_snapshot as Record<string, unknown> | undefined)?.snapshot_hash;
    return inputs.reviewType !== 'test'
        && findingsValidationEvidence?.payload.validation_result.accepted === true
        && findingsDispositionEvidence?.payload.summary.fix_now_count === 0
        && typeof receipt.code_scope_sha256 === 'string' && /^[a-f0-9]{64}$/u.test(receipt.code_scope_sha256)
        && typeof policySnapshotHash === 'string' && /^[a-f0-9]{64}$/u.test(policySnapshotHash)
        && Array.isArray(preflight.changed_files) && parsedReviewContext.coverage_contract
        ? buildAcceptedReviewClaims({ repoRoot: inputs.repoRoot, taskId: inputs.taskId, reviewType: inputs.reviewType,
            receipt, receiptSha256, profilePolicySnapshotSha256: policySnapshotHash,
            coverageContract: parsedReviewContext.coverage_contract as ReviewCoverageContract, preflight }) : null;
}

/** Build the receipt and the evidence bound to its hash. This reads the workspace but writes nothing. */
export function prepareReviewReceipt(inputs: ReviewReceiptInputs) {
    const { reviewLaneContract, historicalStaleReviewResultReason, findingsReport } = inputs;
    const receipt = buildReceiptBindings(inputs);
    const receiptRecord = receipt as unknown as Record<string, unknown>;
    Object.assign(receipt, reviewLaneContract.artifactEvidence, inputs.reviewerProviderModel);
    assertArtifactReviewLaneEvidence(receiptRecord, reviewLaneContract, 'Review receipt');
    receiptRecord.review_result_recorded_at_utc = receiptRecord.recorded_at_utc ?? new Date().toISOString();
    receiptRecord.review_output_path = inputs.rawReviewOutputPath
        ? normalizePath(inputs.rawReviewOutputPath)
        : null;
    receiptRecord.review_output_sha256 = inputs.rawReviewOutputSha256 || null;
    receiptRecord.review_output_source_mtime_utc = inputs.rawReviewOutputSourceMtimeUtc || null;
    receiptRecord.review_materialization_fidelity = inputs.reviewMaterializationFidelity || 'exact';
    receiptRecord.review_coverage = inputs.coverageValidation;
    if (historicalStaleReviewResultReason) {
        receiptRecord.historical_stale_review_result = true;
        receiptRecord.review_result_scope = 'historical_stale_after_remediation';
        receiptRecord.historical_stale_review_reason = historicalStaleReviewResultReason;
    }
    if (findingsReport) {
        Object.assign(receipt, buildFindingsReceiptFields(findingsReport, inputs));
    }

    const receiptPayloadSha256 = sha256RedactedJsonPayload(receipt);
    const remediationBaselineEvidence = buildReceiptRemediationBaseline(inputs, receiptRecord, receiptPayloadSha256);
    const acceptedReviewClaims = buildReceiptAcceptedClaims(inputs, receiptRecord, receiptPayloadSha256);
    return { receipt, receiptPayloadSha256, remediationBaselineEvidence, acceptedReviewClaims };
}
