import { readTaskCriteriaBinding } from '../../../../gates/review-context/review-context-task-criteria-binding';
import { type ReviewerProviderModel } from '../../../../gate-runtime/review/reviewer-provider-model';
import { publishClosedReviewAfterGate, type ClosedReviewGateCapture } from '../../../../gates/review-attempts/review-closed-cycle-gate-hooks';
import { admitNativeReviewCadence } from '../../../../gates/review-attempts/review-cadence-admission';
import * as fs from 'node:fs';
import { buildAcceptedReviewClaims } from '../../../../gates/review-remediation/test-only-review-preservation';
import * as path from 'node:path';
import { sha256RedactedJsonPayload } from '../../../../core/redaction';
import { buildReviewReceipt, type ReviewReceiptReviewerProvenance } from '../../../../gate-runtime/review-context';
import {
    emitReviewRecordedEventAsync,
    emitReviewOutputCorrectionAcceptedEventAsync,
    emitReviewOutputCorrectionInvocationAttestedEventAsync
} from '../../../../gate-runtime/lifecycle-events';
import { assertReviewArtifactFileSha256, writeReviewArtifactsWithRollback } from '../../../../gate-runtime/review-artifacts';
import { taskEventAppendHasBlockingFailure } from '../../../../gate-runtime/task-events';
import { buildDomainScopeFingerprints } from '../../../../gates/scope/domain-scope-fingerprints';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { normalizePath } from '../../../../gates/shared/helpers';
import { REVIEW_EVIDENCE_REQUIRED_TRUST_LEVEL } from '../../../../gates/review/review-evidence-contract';
import { computeReviewContextReuseHash, isNonTestReviewScope, resolveReviewContextReuseContractBindings,
    type computeReviewRelevantScopeFingerprint, type computeReviewReuseCodeScopeFingerprint } from '../../../../gates/review-reuse/review-reuse';
import { buildReviewerInputPostRunProof } from '../../../../gates/review/review-prompt-artifact';
import { type ReviewerExecutionMode } from './review-result-handler-contract';
import { readDependencyTimelineEvents } from './review-dependency-timeline';
import { getStringField } from '../launch/review-launch-artifact-fields';
import { assertArtifactReviewLaneEvidence, type AuthenticatedReviewLaneContract } from '../review-lane-contract';
import { type ReviewExecutionRuntimeBindings } from '../context/review-context-runtime-validation';
import { type ReviewCoverageContract, type ReviewCoverageValidationSummary } from '../../../../gates/review/review-coverage-ledger';
import { type ReviewFindingsReport } from '../../../../gates/review/review-findings-schema';
import { type ReviewOutputCorrectionArtifact } from '../../../../gates/review/review-output-correction';
import { summarizeReviewFindingsDispositionEvidence, summarizeReviewFindingsReport, summarizeReviewFindingsValidationEvidence,
    type ReviewFindingsDispositionEvidence, type ReviewFindingsValidationEvidence } from './review-findings-evidence';
import { buildBaselineWithoutFixNowItems, buildReviewRemediationBaselineEvidence,
    type ReviewRemediationBaselineEvidence } from './review-remediation-baseline-evidence';

function buildRecordedReviewerInputProof(repoRoot: string, taskId: string, contextPath: string): Record<string, unknown> | null {
    try {
        const reviewContext = JSON.parse(fs.readFileSync(contextPath, 'utf8')) as unknown;
        if (!reviewContext || typeof reviewContext !== 'object' || Array.isArray(reviewContext)) return null;
        return buildReviewerInputPostRunProof({ repoRoot, taskId, contextPath, reviewContext: reviewContext as Record<string, unknown> });
    } catch {
        return null;
    }
}

function buildBoundedReviewRecordedTelemetryDetails(receipt: Record<string, unknown>): Record<string, unknown> {
    const telemetryDetails = { ...receipt };
    if (Object.prototype.hasOwnProperty.call(telemetryDetails, 'review_findings_report')) {
        delete telemetryDetails.review_findings_report;
        telemetryDetails.review_findings_report_telemetry_policy = 'omitted_full_payload_receipt_only';
    }
    return telemetryDetails;
}

export interface ReviewOutputCorrectionAcceptanceTransaction {
    artifactPath: string;
    artifact: ReviewOutputCorrectionArtifact;
    providerResponseEventSha256?: string;
    invocationEventDetails: Record<string, unknown>;
    acceptedEventDetails: Record<string, unknown>;
}

function hasReviewOutputCorrectionInvocationAttestation(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    details: Record<string, unknown>;
}): boolean {
    const timelinePath = gateHelpers.joinOrchestratorPath(
        options.repoRoot,
        path.join('runtime', 'task-events', `${options.taskId}.jsonl`)
    );
    return readDependencyTimelineEvents(timelinePath).some((event) => {
        if (event.event_type !== 'REVIEW_OUTPUT_CORRECTION_INVOCATION_ATTESTED') {
            return false;
        }
        const details = event.details || {};
        return getStringField(details, 'task_id', 'taskId') === options.taskId
            && getStringField(details, 'review_type', 'reviewType').toLowerCase() === options.reviewType
            && getStringField(details, 'correction_producer_identity', 'correctionProducerIdentity')
                === getStringField(
                    options.details,
                    'correction_producer_identity',
                    'correctionProducerIdentity'
                )
            && getStringField(details, 'provider_invocation_id', 'providerInvocationId')
                === getStringField(options.details, 'provider_invocation_id', 'providerInvocationId')
            && getStringField(details, 'launch_input_sha256', 'launchInputSha256').toLowerCase()
                === getStringField(options.details, 'launch_input_sha256', 'launchInputSha256').toLowerCase();
    });
}

export async function writeReviewReceiptSnapshotsAndTelemetry(options: {
    closedReviewGateCapture: ClosedReviewGateCapture;
    repoRoot: string;
    taskId: string;
    reviewType: string;
    artifactPath: string;
    artifactContent?: string | null;
    contextPath: string;
    rawReviewOutputPath?: string | null;
    rawReviewOutputSourcePath?: string | null;
    rawReviewOutputContent?: string | null;
    rawReviewOutputSha256?: string | null;
    receipt: Record<string, unknown>;
    receiptPayloadSha256: string;
    artifactSha256: string | null;
    findingsValidationEvidence?: ReviewFindingsValidationEvidence | null;
    findingsDispositionEvidence?: ReviewFindingsDispositionEvidence | null;
    remediationBaselineEvidence?: ReviewRemediationBaselineEvidence | null;
    acceptedReviewClaims?: ReturnType<typeof buildAcceptedReviewClaims> | null;
    correctionAcceptance?: ReviewOutputCorrectionAcceptanceTransaction | null;
}): Promise<string> {
    const receiptPath = options.artifactPath.replace(/\.md$/, '-receipt.json');
    const receiptSnapshotPath = options.artifactPath.replace(/\.md$/, `-receipt-${options.receiptPayloadSha256}.json`);
    const artifactSnapshotPath = options.artifactPath.replace(/\.md$/, `-artifact-${options.artifactSha256}.md`);

    const orchestratorRoot = gateHelpers.joinOrchestratorPath(options.repoRoot, '');
    const artifactContent = options.artifactContent ?? fs.readFileSync(options.artifactPath, 'utf8');
    const writes = [
        ...(options.rawReviewOutputPath && options.rawReviewOutputContent != null
            ? [{
                artifactPath: options.rawReviewOutputPath,
                contentType: 'text' as const,
                content: options.rawReviewOutputContent
            }]
            : []),
        ...(options.artifactContent != null
            ? [{
                artifactPath: options.artifactPath,
                contentType: 'text' as const,
                content: options.artifactContent
            }]
            : []),
        {
            artifactPath: receiptPath,
            contentType: 'json' as const,
            payload: options.receipt
        },
        {
            artifactPath: receiptSnapshotPath,
            contentType: 'json' as const,
            payload: options.receipt
        },
        ...(options.findingsValidationEvidence
            ? [
                {
                    artifactPath: options.findingsValidationEvidence.artifactPath,
                    contentType: 'json' as const,
                    payload: options.findingsValidationEvidence.payload
                },
                {
                    artifactPath: options.findingsValidationEvidence.snapshotPath,
                    contentType: 'json' as const,
                    payload: options.findingsValidationEvidence.payload
                }
            ]
            : []),
        ...(options.findingsDispositionEvidence
            ? [
                {
                    artifactPath: options.findingsDispositionEvidence.artifactPath,
                    contentType: 'json' as const,
                    payload: options.findingsDispositionEvidence.payload
                },
                {
                    artifactPath: options.findingsDispositionEvidence.snapshotPath,
                    contentType: 'json' as const,
                    payload: options.findingsDispositionEvidence.payload
                }
            ]
            : []),
        ...(options.remediationBaselineEvidence
            ? [
                {
                    artifactPath: options.remediationBaselineEvidence.artifactPath,
                    contentType: 'json' as const,
                    payload: options.remediationBaselineEvidence.payload
                },
                {
                    artifactPath: options.remediationBaselineEvidence.snapshotPath,
                    contentType: 'json' as const,
                    payload: options.remediationBaselineEvidence.payload
                }
            ]
            : []),
        ...(options.acceptedReviewClaims ? [{ artifactPath: options.acceptedReviewClaims.artifactPath,
            contentType: 'json' as const, payload: options.acceptedReviewClaims.payload }] : []),
        ...(options.correctionAcceptance
            ? [{
                artifactPath: options.correctionAcceptance.artifactPath,
                contentType: 'json' as const,
                payload: options.correctionAcceptance.artifact
            }]
            : []),
        {
            artifactPath: artifactSnapshotPath,
            contentType: 'text' as const,
            content: artifactContent
        }
    ];
    const admittedReview = await writeReviewArtifactsWithRollback(writes, async () => {
        assertReviewArtifactFileSha256(receiptPath, options.receiptPayloadSha256, 'Review receipt');
        assertReviewArtifactFileSha256(receiptSnapshotPath, options.receiptPayloadSha256, 'Review receipt snapshot');
        assertReviewArtifactFileSha256(options.artifactPath, options.artifactSha256, 'Review artifact');
        assertReviewArtifactFileSha256(artifactSnapshotPath, options.artifactSha256, 'Review artifact snapshot');
        if (options.rawReviewOutputPath && options.rawReviewOutputContent != null) {
            assertReviewArtifactFileSha256(
                options.rawReviewOutputPath,
                options.rawReviewOutputSha256,
                'Canonical raw review output'
            );
        }
        if (options.findingsValidationEvidence) {
            assertReviewArtifactFileSha256(
                options.findingsValidationEvidence.artifactPath,
                options.findingsValidationEvidence.artifactSha256,
                'Review findings validation artifact'
            );
            assertReviewArtifactFileSha256(
                options.findingsValidationEvidence.snapshotPath,
                options.findingsValidationEvidence.artifactSha256,
                'Review findings validation snapshot'
            );
        }
        if (options.findingsDispositionEvidence) {
            assertReviewArtifactFileSha256(
                options.findingsDispositionEvidence.artifactPath,
                options.findingsDispositionEvidence.artifactSha256,
                'Review findings disposition artifact'
            );
            assertReviewArtifactFileSha256(
                options.findingsDispositionEvidence.snapshotPath,
                options.findingsDispositionEvidence.artifactSha256,
                'Review findings disposition snapshot'
            );
        }
        if (options.remediationBaselineEvidence) {
            assertReviewArtifactFileSha256(
                options.remediationBaselineEvidence.artifactPath,
                options.remediationBaselineEvidence.artifactSha256,
                'Review remediation baseline artifact'
            );
            assertReviewArtifactFileSha256(
                options.remediationBaselineEvidence.snapshotPath,
                options.remediationBaselineEvidence.artifactSha256,
                'Review remediation baseline snapshot'
            );
        }
        if (options.acceptedReviewClaims) assertReviewArtifactFileSha256(options.acceptedReviewClaims.artifactPath,
            options.acceptedReviewClaims.artifactSha256, 'Accepted non-test review claims');
        if (options.correctionAcceptance) {
            assertReviewArtifactFileSha256(
                options.correctionAcceptance.artifactPath,
                sha256RedactedJsonPayload(options.correctionAcceptance.artifact),
                'Review output correction artifact'
            );
            if (
                !options.correctionAcceptance.providerResponseEventSha256
                && !hasReviewOutputCorrectionInvocationAttestation({
                repoRoot: options.repoRoot,
                taskId: options.taskId,
                reviewType: options.reviewType,
                details: options.correctionAcceptance.invocationEventDetails
                })
            ) {
                const invocationEvent = await emitReviewOutputCorrectionInvocationAttestedEventAsync(
                    orchestratorRoot,
                    options.taskId,
                    options.reviewType,
                    options.correctionAcceptance.invocationEventDetails
                );
                if (!invocationEvent || taskEventAppendHasBlockingFailure(invocationEvent, false)) {
                    throw new Error(
                        `Review output correction invocation attestation failed for '${options.reviewType}'.`
                    );
                }
            }
            const acceptedEvent = await emitReviewOutputCorrectionAcceptedEventAsync(
                orchestratorRoot,
                options.taskId,
                options.reviewType,
                options.correctionAcceptance.acceptedEventDetails
            );
            if (!acceptedEvent || taskEventAppendHasBlockingFailure(acceptedEvent, false)) {
                throw new Error(`Review output correction acceptance telemetry failed for '${options.reviewType}'.`);
            }
        }
        const recordedEvent = await emitReviewRecordedEventAsync(orchestratorRoot, options.taskId, options.reviewType, admitNativeReviewCadence(options.repoRoot, options.taskId, {
            ...buildBoundedReviewRecordedTelemetryDetails(options.receipt),
            receipt_path: normalizePath(receiptPath),
            receipt_sha256: options.receiptPayloadSha256,
            receipt_snapshot_path: normalizePath(receiptSnapshotPath),
            receipt_snapshot_sha256: options.receiptPayloadSha256,
            review_artifact_path: normalizePath(options.artifactPath),
            review_artifact_snapshot_path: normalizePath(artifactSnapshotPath),
            review_artifact_snapshot_sha256: options.artifactSha256,
            review_context_path: normalizePath(options.contextPath),
            ...(options.acceptedReviewClaims ? {
                accepted_review_claims_path: normalizePath(options.acceptedReviewClaims.artifactPath),
                accepted_review_claims_sha256: options.acceptedReviewClaims.artifactSha256 } : {}),
            // The reviewer's output is accepted here, so its run has ended: record which reviewer inputs are intact now.
            reviewer_input_proof: buildRecordedReviewerInputProof(options.repoRoot, options.taskId, options.contextPath),
            ...(options.remediationBaselineEvidence
                ? {
                    remediation_baseline_path: normalizePath(options.remediationBaselineEvidence.artifactPath),
                    remediation_baseline_sha256: options.remediationBaselineEvidence.artifactSha256,
                    remediation_baseline_snapshot_path: normalizePath(options.remediationBaselineEvidence.snapshotPath),
                    remediation_baseline_snapshot_sha256: options.remediationBaselineEvidence.artifactSha256
                }
                : {})
        }));
        if (!recordedEvent || taskEventAppendHasBlockingFailure(recordedEvent, false)) {
            throw new Error(
                `Review receipts require REVIEW_RECORDED telemetry for '${options.reviewType}'. ` +
                'The lifecycle event could not be persisted.'
            );
        }
        return recordedEvent;
    });
    publishClosedReviewAfterGate(options.closedReviewGateCapture, { repoRoot: options.repoRoot, taskId: options.taskId, kind: 'record' }, admittedReview);
    return receiptPath;
}

/** Build the receipt and the evidence bound to its hash. This reads the workspace but writes nothing. */
export function prepareReviewReceipt(options: {
    repoRoot: string; taskId: string; reviewType: string; artifactPath: string; artifactSha256: string | null;
    preflight: Record<string, unknown>; preflightSha256: string | null; scopeSha256: string | null;
    parsedReviewContext: Record<string, unknown>; contextSha256: string; reviewTreeStateSha256: string | null;
    reviewScopeFingerprint: ReturnType<typeof computeReviewRelevantScopeFingerprint>;
    codeScopeFingerprint: ReturnType<typeof computeReviewReuseCodeScopeFingerprint>;
    reviewExecutionBindings: ReviewExecutionRuntimeBindings; reviewLaneContract: AuthenticatedReviewLaneContract;
    reviewerExecutionMode: ReviewerExecutionMode; reviewerIdentity: string; reviewerFallbackReason: string | null;
    reviewerProvenance: ReviewReceiptReviewerProvenance | null; reviewerProviderModel: ReviewerProviderModel;
    rawReviewOutputPath?: string | null; rawReviewOutputSha256?: string | null;
    rawReviewOutputSourceMtimeUtc?: string | null; reviewMaterializationFidelity?: string | null;
    historicalStaleReviewResultReason: string | null; coverageValidation: ReviewCoverageValidationSummary | null;
    findingsReport: ReviewFindingsReport | null; findingsValidationEvidence: ReviewFindingsValidationEvidence | null;
    findingsDispositionEvidence: ReviewFindingsDispositionEvidence | null;
}) {
    const {
        preflight, preflightSha256, scopeSha256, parsedReviewContext, contextSha256, artifactSha256, reviewTreeStateSha256,
        reviewScopeFingerprint, codeScopeFingerprint, reviewExecutionBindings, reviewLaneContract, reviewerProvenance,
        reviewerProviderModel, historicalStaleReviewResultReason, coverageValidation, findingsReport,
        findingsValidationEvidence, findingsDispositionEvidence
    } = options;
    const reviewContextContractBindings = resolveReviewContextReuseContractBindings(parsedReviewContext);
    const receipt = buildReviewReceipt({
        taskId: options.taskId,
        reviewType: options.reviewType,
        preflightSha256,
        scopeSha256,
        reviewScopeSha256: reviewScopeFingerprint.review_scope_sha256,
        codeScopeSha256: isNonTestReviewScope(options.reviewType)
            ? codeScopeFingerprint.code_scope_sha256
            : null,
        domainScopeFingerprints: buildDomainScopeFingerprints({
            repoRoot: options.repoRoot,
            detectionSource: String(preflight.detection_source || 'git_auto'),
            includeUntracked: preflight.include_untracked !== false,
            changedFiles: Array.isArray(preflight.changed_files) ? preflight.changed_files as string[] : []
        }),
        reviewContextSha256: contextSha256,
        reviewTreeStateSha256,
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
        reviewArtifactSha256: artifactSha256,
        reviewerExecutionMode: options.reviewerExecutionMode,
        reviewerIdentity: options.reviewerIdentity,
        reviewerFallbackReason: options.reviewerFallbackReason,
        reviewerProvenance,
        trustLevel: REVIEW_EVIDENCE_REQUIRED_TRUST_LEVEL
    });
    Object.assign(receipt, reviewLaneContract.artifactEvidence, reviewerProviderModel);
    assertArtifactReviewLaneEvidence(
        receipt as unknown as Record<string, unknown>,
        reviewLaneContract,
        'Review receipt'
    );
    (receipt as unknown as Record<string, unknown>).review_result_recorded_at_utc =
        (receipt as unknown as Record<string, unknown>).recorded_at_utc ?? new Date().toISOString();
    (receipt as unknown as Record<string, unknown>).review_output_path = options.rawReviewOutputPath
        ? normalizePath(options.rawReviewOutputPath)
        : null;
    (receipt as unknown as Record<string, unknown>).review_output_sha256 = options.rawReviewOutputSha256 || null;
    (receipt as unknown as Record<string, unknown>).review_output_source_mtime_utc =
        options.rawReviewOutputSourceMtimeUtc || null;
    (receipt as unknown as Record<string, unknown>).review_materialization_fidelity = options.reviewMaterializationFidelity || 'exact';
    (receipt as unknown as Record<string, unknown>).review_coverage = coverageValidation;
    if (historicalStaleReviewResultReason) {
        (receipt as unknown as Record<string, unknown>).historical_stale_review_result = true;
        (receipt as unknown as Record<string, unknown>).review_result_scope = 'historical_stale_after_remediation';
        (receipt as unknown as Record<string, unknown>).historical_stale_review_reason = historicalStaleReviewResultReason;
    }
    if (findingsReport) {
        const findingsReportSha256 = sha256RedactedJsonPayload(findingsReport);
        const receiptRecord = receipt as unknown as Record<string, unknown>;
        receiptRecord.review_output_format = 'findings_json';
        receiptRecord.review_output_schema_version = findingsReport.schema_version;
        receiptRecord.review_findings_report_sha256 = findingsReportSha256;
        receiptRecord.review_findings_report = findingsReport;
        receiptRecord.review_findings_summary = summarizeReviewFindingsReport(findingsReport);
        if (!findingsDispositionEvidence) {
            throw new Error('Accepted findings JSON receipts require a hash-bound review_findings_disposition artifact.');
        }
        receiptRecord.review_findings_disposition = findingsDispositionEvidence.payload.disposition_result;
        receiptRecord.review_findings_disposition_artifact =
            summarizeReviewFindingsDispositionEvidence(findingsDispositionEvidence);
        if (findingsValidationEvidence) {
            receiptRecord.review_findings_validation = summarizeReviewFindingsValidationEvidence(findingsValidationEvidence);
        }
        receiptRecord.review_output_contract = {
            schema_version: 1,
            format: 'findings_json',
            report_sha256: findingsReportSha256,
            validation_artifact_sha256: findingsValidationEvidence?.artifactSha256 || null,
            validation_result_sha256: findingsValidationEvidence?.payload.validation_result_sha256 || null,
            disposition_artifact_sha256: findingsDispositionEvidence.artifactSha256,
            disposition_result_sha256: findingsDispositionEvidence.payload.disposition_result_sha256,
            raw_output_sha256: options.rawReviewOutputSha256 || null,
            review_artifact_sha256: artifactSha256,
            review_context_sha256: contextSha256,
            review_tree_state_sha256: reviewTreeStateSha256,
            ...reviewExecutionBindings,
            coverage_contract_sha256: findingsReport.coverage_ledger.coverage_contract_sha256,
            reviewer_identity: options.reviewerIdentity,
            reviewer_provenance_event_sha256: reviewerProvenance?.event_sha256 ?? null
        };
    }

    const receiptPayloadSha256 = sha256RedactedJsonPayload(receipt);
    let remediationBaselineEvidence: ReviewRemediationBaselineEvidence | null = null;
    if ((findingsDispositionEvidence?.payload.summary.fix_now_count || 0) > 0) {
        if (
            !findingsValidationEvidence
            || !findingsDispositionEvidence
            || !artifactSha256
            || !reviewTreeStateSha256
            || !Array.isArray(preflight.changed_files)
        ) {
            throw new Error('fix_now review findings require complete remediation baseline evidence.');
        }
        remediationBaselineEvidence = buildReviewRemediationBaselineEvidence({
            repoRoot: options.repoRoot,
            taskId: options.taskId,
            reviewType: options.reviewType,
            reviewTreeStateSha256,
            changedFiles: preflight.changed_files as string[],
            reviewArtifactPath: options.artifactPath,
            reviewArtifactSha256: artifactSha256,
            receipt: receipt as unknown as Record<string, unknown>,
            receiptSha256: receiptPayloadSha256,
            validationEvidence: findingsValidationEvidence,
            dispositionEvidence: findingsDispositionEvidence,
            profilePolicySnapshot: preflight.profile_policy_snapshot,
            originCoverageContract: parsedReviewContext.coverage_contract as ReviewCoverageContract | undefined
        });
    } else if (findingsValidationEvidence && findingsDispositionEvidence && artifactSha256 && reviewTreeStateSha256
        && Array.isArray(preflight.changed_files)) {
        remediationBaselineEvidence = buildBaselineWithoutFixNowItems({
            repoRoot: options.repoRoot,
            taskId: options.taskId,
            reviewType: options.reviewType,
            reviewTreeStateSha256,
            changedFiles: preflight.changed_files as string[],
            reviewArtifactPath: options.artifactPath,
            reviewArtifactSha256: artifactSha256,
            receipt: receipt as unknown as Record<string, unknown>,
            receiptSha256: receiptPayloadSha256,
            validationEvidence: findingsValidationEvidence,
            dispositionEvidence: findingsDispositionEvidence,
            profilePolicySnapshot: preflight.profile_policy_snapshot,
            originCoverageContract: parsedReviewContext.coverage_contract as ReviewCoverageContract | undefined,
            reviewContext: parsedReviewContext as Record<string, unknown>
        });
    }
    const policySnapshotHash = (preflight.profile_policy_snapshot as Record<string, unknown> | undefined)?.snapshot_hash;
    const acceptedReviewClaims = options.reviewType !== 'test'
        && findingsValidationEvidence?.payload.validation_result.accepted === true
        && findingsDispositionEvidence?.payload.summary.fix_now_count === 0
        && typeof receipt.code_scope_sha256 === 'string' && /^[a-f0-9]{64}$/u.test(receipt.code_scope_sha256)
        && typeof policySnapshotHash === 'string' && /^[a-f0-9]{64}$/u.test(policySnapshotHash)
        && Array.isArray(preflight.changed_files) && parsedReviewContext.coverage_contract
        ? buildAcceptedReviewClaims({ repoRoot: options.repoRoot, taskId: options.taskId, reviewType: options.reviewType,
            receipt: receipt as unknown as Record<string, unknown>, receiptSha256: receiptPayloadSha256,
            profilePolicySnapshotSha256: policySnapshotHash,
            coverageContract: parsedReviewContext.coverage_contract as ReviewCoverageContract, preflight }) : null;
    return { receipt, receiptPayloadSha256, remediationBaselineEvidence, acceptedReviewClaims };
}
