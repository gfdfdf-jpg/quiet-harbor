import * as fs from 'node:fs';
import { sha256RedactedJsonPayload } from '../../../../core/redaction';
import {
    emitReviewRecordedEventAsync,
    emitReviewOutputCorrectionAcceptedEventAsync
} from '../../../../gate-runtime/lifecycle-events';
import { assertReviewArtifactFileSha256, writeReviewArtifactsWithRollback } from '../../../../gate-runtime/review-artifacts';
import { taskEventAppendHasBlockingFailure } from '../../../../gate-runtime/task-events';
import { admitNativeReviewCadence } from '../../../../gates/review-attempts/review-cadence-admission';
import { publishClosedReviewAfterGate, type ClosedReviewGateCapture } from '../../../../gates/review-attempts/review-closed-cycle-gate-hooks';
import { type buildAcceptedReviewClaims } from '../../../../gates/review-remediation/test-only-review-preservation';
import { type ReviewOutputCorrectionArtifact } from '../../../../gates/review/review-output-correction';
import { buildReviewerInputPostRunProof } from '../../../../gates/review/review-prompt-artifact';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { normalizePath } from '../../../../gates/shared/helpers';
import { type ReviewFindingsDispositionEvidence, type ReviewFindingsValidationEvidence } from './review-findings-evidence';
import { type ReviewRemediationBaselineEvidence } from './review-remediation-baseline-evidence';

export { prepareReviewReceipt } from './review-receipt-preparation';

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
    acceptedEventDetails: Record<string, unknown>;
}

interface ReviewReceiptPublication {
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
}

interface ReviewReceiptPaths {
    receipt: string;
    receiptSnapshot: string;
    artifactSnapshot: string;
}

/** Evidence kept as a current file and a hash-named snapshot, in write order. */
function listSnapshottedEvidence(options: ReviewReceiptPublication) {
    return [
        { label: 'Review findings validation', evidence: options.findingsValidationEvidence },
        { label: 'Review findings disposition', evidence: options.findingsDispositionEvidence },
        { label: 'Review remediation baseline', evidence: options.remediationBaselineEvidence }
    ].flatMap(({ label, evidence }) => evidence ? [{
        label,
        artifactPath: evidence.artifactPath,
        snapshotPath: evidence.snapshotPath,
        artifactSha256: evidence.artifactSha256,
        payload: evidence.payload
    }] : []);
}

function buildReviewReceiptWrites(
    options: ReviewReceiptPublication,
    paths: ReviewReceiptPaths,
    artifactContent: string
): Parameters<typeof writeReviewArtifactsWithRollback>[0] {
    return [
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
        ...[paths.receipt, paths.receiptSnapshot].map((artifactPath) => ({
            artifactPath,
            contentType: 'json' as const,
            payload: options.receipt
        })),
        ...listSnapshottedEvidence(options).flatMap(({ artifactPath, snapshotPath, payload }) => [
            { artifactPath, contentType: 'json' as const, payload },
            { artifactPath: snapshotPath, contentType: 'json' as const, payload }
        ]),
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
            artifactPath: paths.artifactSnapshot,
            contentType: 'text' as const,
            content: artifactContent
        }
    ];
}

function assertReviewReceiptFilesWritten(options: ReviewReceiptPublication, paths: ReviewReceiptPaths): void {
    assertReviewArtifactFileSha256(paths.receipt, options.receiptPayloadSha256, 'Review receipt');
    assertReviewArtifactFileSha256(paths.receiptSnapshot, options.receiptPayloadSha256, 'Review receipt snapshot');
    assertReviewArtifactFileSha256(options.artifactPath, options.artifactSha256, 'Review artifact');
    assertReviewArtifactFileSha256(paths.artifactSnapshot, options.artifactSha256, 'Review artifact snapshot');
    if (options.rawReviewOutputPath && options.rawReviewOutputContent != null) {
        assertReviewArtifactFileSha256(
            options.rawReviewOutputPath,
            options.rawReviewOutputSha256,
            'Canonical raw review output'
        );
    }
    for (const { label, artifactPath, snapshotPath, artifactSha256 } of listSnapshottedEvidence(options)) {
        assertReviewArtifactFileSha256(artifactPath, artifactSha256, `${label} artifact`);
        assertReviewArtifactFileSha256(snapshotPath, artifactSha256, `${label} snapshot`);
    }
    if (options.acceptedReviewClaims) assertReviewArtifactFileSha256(options.acceptedReviewClaims.artifactPath,
        options.acceptedReviewClaims.artifactSha256, 'Accepted non-test review claims');
    if (options.correctionAcceptance) {
        assertReviewArtifactFileSha256(
            options.correctionAcceptance.artifactPath,
            sha256RedactedJsonPayload(options.correctionAcceptance.artifact),
            'Review output correction artifact'
        );
    }
}

async function recordCorrectionAcceptanceEvent(
    orchestratorRoot: string,
    options: Pick<ReviewReceiptPublication, 'taskId' | 'reviewType'>,
    acceptance: ReviewOutputCorrectionAcceptanceTransaction
): Promise<void> {
    const { taskId, reviewType } = options;
    const acceptedEvent = await emitReviewOutputCorrectionAcceptedEventAsync(
        orchestratorRoot,
        taskId,
        reviewType,
        acceptance.acceptedEventDetails
    );
    if (!acceptedEvent || taskEventAppendHasBlockingFailure(acceptedEvent, false)) {
        throw new Error(`Review output correction acceptance telemetry failed for '${reviewType}'.`);
    }
}

export async function writeReviewReceiptSnapshotsAndTelemetry(options: ReviewReceiptPublication): Promise<string> {
    const paths: ReviewReceiptPaths = {
        receipt: options.artifactPath.replace(/\.md$/, '-receipt.json'),
        receiptSnapshot: options.artifactPath.replace(/\.md$/, `-receipt-${options.receiptPayloadSha256}.json`),
        artifactSnapshot: options.artifactPath.replace(/\.md$/, `-artifact-${options.artifactSha256}.md`)
    };
    const orchestratorRoot = gateHelpers.joinOrchestratorPath(options.repoRoot, '');
    const artifactContent = options.artifactContent ?? fs.readFileSync(options.artifactPath, 'utf8');
    const writes = buildReviewReceiptWrites(options, paths, artifactContent);
    const admittedReview = await writeReviewArtifactsWithRollback(writes, async () => {
        assertReviewReceiptFilesWritten(options, paths);
        if (options.correctionAcceptance) {
            await recordCorrectionAcceptanceEvent(orchestratorRoot, options, options.correctionAcceptance);
        }
        const recordedEvent = await emitReviewRecordedEventAsync(orchestratorRoot, options.taskId, options.reviewType, admitNativeReviewCadence(options.repoRoot, options.taskId, {
            ...buildBoundedReviewRecordedTelemetryDetails(options.receipt),
            receipt_path: normalizePath(paths.receipt),
            receipt_sha256: options.receiptPayloadSha256,
            receipt_snapshot_path: normalizePath(paths.receiptSnapshot),
            receipt_snapshot_sha256: options.receiptPayloadSha256,
            review_artifact_path: normalizePath(options.artifactPath),
            review_artifact_snapshot_path: normalizePath(paths.artifactSnapshot),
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
    }, { indexBeforeEvent: true });
    publishClosedReviewAfterGate(options.closedReviewGateCapture, { repoRoot: options.repoRoot, taskId: options.taskId, kind: 'record' }, admittedReview);
    return paths.receipt;
}
