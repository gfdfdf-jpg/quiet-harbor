import { sha256RedactedJsonPayload } from '../../core/redaction';
import { emitReviewRecordedEventAsync } from '../../gate-runtime/lifecycle-events';
import {
    assertReviewArtifactFileSha256,
    writeReviewArtifactsWithRollback,
    type ReviewArtifactTransactionalWrite
} from '../../gate-runtime/review-artifacts';
import type { ReviewReceipt } from '../../gate-runtime/review-context';
import { taskEventAppendHasBlockingFailure } from '../../gate-runtime/task-events';
import { admitNativeReviewCadence } from '../review-attempts/review-cadence-admission';
import { captureClosedReviewGate } from '../review-attempts/review-closed-cycle-capture';
import { publishClosedReviewAfterGate } from '../review-attempts/review-closed-cycle-gate-hooks';
import * as gateHelpers from '../shared/helpers';
import type {
    MaterializeReusedReviewEvidenceOptions,
    ReusedReviewFindingsValidationEvidence
} from './review-reuse-materialization-types';

interface ReusedReviewReceiptSnapshot {
    refreshedReceipt: ReviewReceipt;
    receiptPayloadSha256: string;
    receiptSnapshotPath: string;
    artifactSnapshotPath: string;
}

/** Every file of the reused review in write order, with the hash it must have once it is written. */
function listReusedReviewArtifacts(
    options: Pick<MaterializeReusedReviewEvidenceOptions, 'artifactPath' | 'artifactText' | 'historicalReviewArtifactSha256'
        | 'receiptPath'>,
    { refreshedReceipt, receiptPayloadSha256, receiptSnapshotPath, artifactSnapshotPath }: ReusedReviewReceiptSnapshot,
    findings: ReusedReviewFindingsValidationEvidence
): Array<{ write: ReviewArtifactTransactionalWrite; sha256: string; subject: string }> {
    const review = (artifactPath: string, subject: string) => ({
        write: { artifactPath, contentType: 'text' as const, content: options.artifactText },
        sha256: options.historicalReviewArtifactSha256,
        subject
    });
    const record = (artifactPath: string, payload: unknown, sha256: string, subject: string) => ({
        write: { artifactPath, contentType: 'json' as const, payload }, sha256, subject
    });
    const disposition = findings.dispositionEvidence;
    return [
        review(options.artifactPath, 'Reused review artifact'),
        review(artifactSnapshotPath, 'Reused review artifact snapshot'),
        record(options.receiptPath, refreshedReceipt, receiptPayloadSha256, 'Reused review receipt'),
        record(receiptSnapshotPath, refreshedReceipt, receiptPayloadSha256, 'Reused review receipt snapshot'),
        record(findings.artifactPath, findings.payload, findings.artifactSha256, 'Reused review findings validation artifact'),
        record(findings.snapshotPath, findings.payload, findings.artifactSha256, 'Reused review findings validation snapshot'),
        record(disposition.artifactPath, disposition.payload, disposition.artifactSha256, 'Reused review findings disposition artifact'),
        record(disposition.snapshotPath, disposition.payload, disposition.artifactSha256, 'Reused review findings disposition snapshot')
    ];
}

function buildReuseRecordedEventDetails(
    options: MaterializeReusedReviewEvidenceOptions,
    snapshot: ReusedReviewReceiptSnapshot
): Record<string, unknown> {
    return {
        ...snapshot.refreshedReceipt,
        reused_existing_review: true,
        reuse_event_type: 'REVIEW_EVIDENCE_REUSED',
        reused_from_receipt_path: options.reusedFromReceiptPath,
        reused_from_receipt_sha256: options.reusedFromReceiptSha256,
        reused_from_review_context_sha256: options.expectedContextSha256,
        reused_from_review_context_reuse_sha256: options.expectedContextReuseSha256,
        reused_from_review_tree_state_sha256: options.expectedReviewTreeStateSha256,
        reused_from_review_scope_sha256: options.expectedReviewScopeSha256,
        reused_from_code_scope_sha256: options.expectedCodeScopeSha256,
        receipt_path: gateHelpers.normalizePath(options.receiptPath),
        receipt_sha256: snapshot.receiptPayloadSha256,
        receipt_snapshot_path: gateHelpers.normalizePath(snapshot.receiptSnapshotPath),
        receipt_snapshot_sha256: snapshot.receiptPayloadSha256,
        review_artifact_path: gateHelpers.normalizePath(options.artifactPath),
        review_artifact_snapshot_path: gateHelpers.normalizePath(snapshot.artifactSnapshotPath),
        review_artifact_snapshot_sha256: options.historicalReviewArtifactSha256,
        review_context_path: gateHelpers.normalizePath(options.reviewContextPath),
        review_context_sha256: options.currentReviewContextSha256
    };
}

/** Writes the reused review and records its REVIEW_RECORDED event in one transaction, or restores the previous files. */
export async function persistReusedReviewEvidence(
    options: MaterializeReusedReviewEvidenceOptions,
    refreshedReceipt: ReviewReceipt,
    findingsValidationEvidence: ReusedReviewFindingsValidationEvidence
): Promise<{ materialized: boolean; reason: string | null }> {
    const receiptPayloadSha256 = sha256RedactedJsonPayload(refreshedReceipt);
    const snapshot: ReusedReviewReceiptSnapshot = {
        refreshedReceipt,
        receiptPayloadSha256,
        receiptSnapshotPath: options.artifactPath.replace(/\.md$/, `-receipt-${receiptPayloadSha256}.json`),
        artifactSnapshotPath: options.artifactPath.replace(
            /\.md$/,
            `-artifact-${options.historicalReviewArtifactSha256}.md`
        )
    };
    const orchestratorRoot = gateHelpers.joinOrchestratorPath(options.repoRoot, '');

    try {
        const artifacts = listReusedReviewArtifacts(options, snapshot, findingsValidationEvidence);
        const admittedReview = await writeReviewArtifactsWithRollback(artifacts.map((artifact) => artifact.write), async () => {
            assertReviewArtifactFileSha256(
                options.reviewContextPath,
                options.currentReviewContextSha256,
                'Current review context'
            );
            for (const { write, sha256, subject } of artifacts) {
                assertReviewArtifactFileSha256(write.artifactPath, sha256, subject);
            }
            const recordedEvent = await emitReviewRecordedEventAsync(
                orchestratorRoot,
                options.taskId,
                options.reviewType,
                admitNativeReviewCadence(options.repoRoot, options.taskId, buildReuseRecordedEventDetails(options, snapshot))
            );
            if (!recordedEvent || taskEventAppendHasBlockingFailure(recordedEvent, false)) {
                throw new Error('REVIEW_RECORDED telemetry could not be persisted for review reuse.');
            }
            return recordedEvent;
        }, { indexBeforeEvent: true });
        publishClosedReviewAfterGate(captureClosedReviewGate, { repoRoot: options.repoRoot, taskId: options.taskId, kind: 'reuse' }, admittedReview);
        return { materialized: true, reason: null };
    } catch {
        return {
            materialized: false,
            reason: 'current-cycle REVIEW_RECORDED reuse telemetry could not be persisted'
        };
    }
}
