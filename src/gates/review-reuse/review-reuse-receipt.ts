import { sha256RedactedJsonPayload } from '../../core/redaction';
import { buildReviewReceipt, type ReviewReceipt } from '../../gate-runtime/review-context';
import { readReviewerProviderModel } from '../../gate-runtime/review/reviewer-provider-model';
import { resolveReviewContextExecutionEvidenceBindings } from '../review/review-evidence-contract';
import type { ReviewFindingsReport } from '../review/review-findings-schema';
import {
    buildReviewLaneArtifactEvidence,
    isCustomReviewLaneInSnapshot,
    resolveReviewContextLaneBinding
} from '../review-context/review-context-lane';
import { readTaskCriteriaBinding } from '../review-context/review-context-task-criteria-reader';
import {
    buildDomainScopeFingerprints,
    normalizeDomainScopeFingerprints
} from '../scope/domain-scope-fingerprints';
import * as gateHelpers from '../shared/helpers';
import { resolveReviewContextReuseContractBindings } from './review-reuse';
import type {
    MaterializeReusedReviewEvidenceOptions,
    ReusedReviewFindingsDispositionEvidence,
    ReusedReviewFindingsValidationEvidence
} from './review-reuse-materialization-types';

function summarizeReviewFindingsReport(report: ReviewFindingsReport): Record<string, unknown> {
    return {
        finding_counts: {
            critical: report.findings.critical.length,
            high: report.findings.high.length,
            medium: report.findings.medium.length,
            low: report.findings.low.length
        },
        residual_risk_count: report.residual_risks.length,
        coverage_entry_count: report.coverage_ledger.entries.length
    };
}

function summarizeReviewFindingsValidationEvidence(
    evidence: ReusedReviewFindingsValidationEvidence
): Record<string, unknown> {
    return {
        artifact_path: gateHelpers.normalizePath(evidence.artifactPath),
        artifact_sha256: evidence.artifactSha256,
        snapshot_path: gateHelpers.normalizePath(evidence.snapshotPath),
        snapshot_sha256: evidence.artifactSha256,
        status: evidence.payload.validation_result.status,
        accepted: evidence.payload.validation_result.accepted,
        validation_result_sha256: evidence.payload.validation_result_sha256,
        violation_count: evidence.payload.validation_result.violations.length
    };
}

function summarizeReviewFindingsDispositionEvidence(
    evidence: ReusedReviewFindingsDispositionEvidence
): Record<string, unknown> {
    return {
        artifact_path: gateHelpers.normalizePath(evidence.artifactPath),
        artifact_sha256: evidence.artifactSha256,
        snapshot_path: gateHelpers.normalizePath(evidence.snapshotPath),
        snapshot_sha256: evidence.artifactSha256,
        disposition_result_sha256: evidence.payload.disposition_result_sha256,
        policy_id: evidence.payload.policy.policy_id,
        policy_source: evidence.payload.policy.policy_source,
        item_count: evidence.payload.summary.item_count,
        fix_now_count: evidence.payload.summary.fix_now_count,
        follow_up_pending_count: evidence.payload.summary.follow_up_pending_count,
        ignored_count: evidence.payload.summary.ignored_count,
        blocking_count: evidence.payload.summary.blocking_count
    };
}

export function buildReusedReviewReceipt(
    options: MaterializeReusedReviewEvidenceOptions,
    currentReviewContext: Record<string, unknown>
): ReviewReceipt {
    const currentDomainScopeFingerprints = buildDomainScopeFingerprints({
        repoRoot: options.repoRoot,
        detectionSource: String(options.preflightPayload.detection_source || 'git_auto'),
        includeUntracked: options.preflightPayload.include_untracked !== false,
        changedFiles: Array.isArray(options.preflightPayload.changed_files)
            ? options.preflightPayload.changed_files as string[]
            : []
    });
    const contractBindings = resolveReviewContextReuseContractBindings(currentReviewContext);
    const refreshedReceipt = buildReviewReceipt({
        taskCriteriaBindingSha256: readTaskCriteriaBinding(currentReviewContext.task_criteria_binding)?.sha256,
        taskId: options.taskId,
        reviewType: options.reviewType,
        preflightSha256: options.currentPreflightHash,
        scopeSha256: String(
            (options.preflightPayload.metrics as Record<string, unknown> | undefined)?.scope_sha256
            || (options.preflightPayload.metrics as Record<string, unknown> | undefined)?.changed_files_sha256
            || ''
        ).trim() || null,
        reviewScopeSha256: String(options.reviewScopeFingerprint.review_scope_sha256 || '').trim().toLowerCase() || null,
        codeScopeSha256: options.nonTestReviewScope
            ? String(options.codeScopeFingerprint.code_scope_sha256 || '').trim().toLowerCase() || null
            : null,
        domainScopeFingerprints: currentDomainScopeFingerprints,
        reviewContextSha256: options.currentReviewContextSha256,
        reviewTreeStateSha256: options.currentReviewTreeStateSha256,
        reviewContextReuseSha256: options.currentContextReuseSha256,
        reviewCoverageContractSha256: contractBindings.coverageContractSha256,
        reviewRuleContextSha256: contractBindings.ruleContextSha256,
        reviewArtifactSha256: options.historicalReviewArtifactSha256,
        reviewerExecutionMode: options.reviewerExecutionMode,
        reviewerIdentity: options.reviewerIdentity,
        reviewerFallbackReason: options.receipt.reviewer_fallback_reason ?? null,
        reviewerProvenance: options.historicalReviewerProvenance,
        trustLevel: 'INDEPENDENT_AUDITED',
        reusedExistingReview: true,
        reusedFromReceiptPath: options.reusedFromReceiptPath,
        reusedFromReceiptSha256: options.reusedFromReceiptSha256,
        reusedFromReviewContextSha256: options.expectedContextSha256,
        reusedFromReviewContextReuseSha256: options.expectedContextReuseSha256,
        reusedFromReviewTreeStateSha256: options.expectedReviewTreeStateSha256,
        reusedFromReviewScopeSha256: options.expectedReviewScopeSha256,
        reusedFromCodeScopeSha256: options.expectedCodeScopeSha256,
        reusedFromDomainScopeFingerprints: normalizeDomainScopeFingerprints(options.receipt.domain_scope_fingerprints)
    });
    const refreshedReceiptRecord = refreshedReceipt as unknown as Record<string, unknown>;
    // The reused review keeps the reviewer that produced it, including its declared provider/model.
    Object.assign(refreshedReceiptRecord, readReviewerProviderModel(options.receipt as unknown as Record<string, unknown>));
    if (options.historicalSchema3ContextReuseHashMatches) {
        refreshedReceiptRecord.reused_from_review_context_schema_version = 3;
    }
    const executionBindings = resolveReviewContextExecutionEvidenceBindings(currentReviewContext).bindings;
    if (executionBindings) {
        Object.assign(refreshedReceiptRecord, executionBindings);
    } else {
        refreshedReceiptRecord.review_execution_contract_sha256 = contractBindings.reviewExecutionContractSha256;
        refreshedReceiptRecord.review_execution_mode = contractBindings.reviewExecutionMode;
        refreshedReceiptRecord.review_execution_full_scope_sha256 = contractBindings.reviewExecutionFullScopeSha256;
    }
    if (isCustomReviewLaneInSnapshot(options.preflightPayload, options.reviewType)) {
        Object.assign(
            refreshedReceipt,
            buildReviewLaneArtifactEvidence(
                resolveReviewContextLaneBinding(options.preflightPayload, options.reviewType)
            )
        );
    }
    return refreshedReceipt;
}

export function attachReusedReviewFindingsReceiptEvidence(
    refreshedReceipt: ReviewReceipt,
    evidence: ReusedReviewFindingsValidationEvidence,
    currentReviewContext: Record<string, unknown>
): void {
    const { report } = evidence;
    const receiptRecord = refreshedReceipt as unknown as Record<string, unknown>;
    const executionBindings = resolveReviewContextExecutionEvidenceBindings(currentReviewContext).bindings;
    const historicalExecutionBindings = evidence.historicalExecutionBindings;
    if (historicalExecutionBindings) {
        receiptRecord.reused_from_review_execution_mode = historicalExecutionBindings.review_execution_mode;
        receiptRecord.reused_from_review_execution_contract_sha256 =
            historicalExecutionBindings.review_execution_contract_sha256;
        receiptRecord.reused_from_review_execution_full_scope_sha256 =
            historicalExecutionBindings.review_execution_full_scope_sha256;
        receiptRecord.reused_from_review_execution_complete_scope_lineage_sha256 =
            historicalExecutionBindings.review_execution_complete_scope_lineage_sha256;
        receiptRecord.reused_from_review_execution_finding_reconciliation_sha256 =
            historicalExecutionBindings.review_execution_finding_reconciliation_sha256;
    }
    const reportSha256 = sha256RedactedJsonPayload(report);
    receiptRecord.review_output_sha256 = evidence.rawOutputSha256;
    receiptRecord.review_output_format = 'findings_json';
    receiptRecord.review_output_schema_version = report.schema_version;
    receiptRecord.review_findings_report_sha256 = reportSha256;
    receiptRecord.review_findings_report = report;
    receiptRecord.review_findings_summary = summarizeReviewFindingsReport(report);
    receiptRecord.review_findings_validation = summarizeReviewFindingsValidationEvidence(evidence);
    receiptRecord.review_findings_disposition = evidence.dispositionEvidence.payload.disposition_result;
    receiptRecord.review_findings_disposition_artifact =
        summarizeReviewFindingsDispositionEvidence(evidence.dispositionEvidence);
    receiptRecord.review_output_contract = {
        schema_version: 1,
        format: 'findings_json',
        report_sha256: reportSha256,
        validation_artifact_sha256: evidence.artifactSha256,
        validation_result_sha256: evidence.payload.validation_result_sha256,
        disposition_artifact_sha256: evidence.dispositionEvidence.artifactSha256,
        disposition_result_sha256: evidence.dispositionEvidence.payload.disposition_result_sha256,
        raw_output_sha256: evidence.rawOutputSha256,
        review_artifact_sha256: refreshedReceipt.review_artifact_sha256,
        review_context_sha256: refreshedReceipt.reused_from_review_context_sha256 ?? refreshedReceipt.review_context_sha256,
        review_tree_state_sha256: refreshedReceipt.reused_from_review_tree_state_sha256 ?? refreshedReceipt.review_tree_state_sha256 ?? null,
        coverage_contract_sha256: report.coverage_ledger.coverage_contract_sha256,
        ...(executionBindings || {}),
        reviewer_identity: refreshedReceipt.reviewer_identity,
        reviewer_provenance_event_sha256: refreshedReceipt.reviewer_provenance?.event_sha256 ?? null
    };
}
