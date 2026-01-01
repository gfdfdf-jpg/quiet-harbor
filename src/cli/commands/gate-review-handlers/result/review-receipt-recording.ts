import * as fs from 'node:fs';
import { isPlainRecord } from '../../../../core/records';
import { isConfirmedReviewFollowUpTaskSnapshot } from '../../../../core/review-follow-up-task-closure-policy';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { resolveReviewerPromptArtifactBinding } from '../../../../gates/review/review-prompt-artifact';
import { resolveReviewExecutionRuntimeBindings } from '../context/review-context-runtime-validation';
import { bindReviewerHandoffInputsOrRecordRejection } from '../launch/reviewer-handoff-input-rejection';
import { resolveAuthenticatedReviewLaneContract } from '../review-lane-contract';
import { restoreCompletedLaunchAfterAcceptedFindingsCorrection } from './review-accepted-correction-launch';
import { type ReviewFindingsDispositionEvidence } from './review-findings-evidence';
import { recordFollowUpTaskOpenLowFindings, restoreFollowUpTaskOpenLowFindingsFromReceipts } from './review-open-low-findings';
import { evaluateReceiptFindings, type ReceiptFindingsSubject } from './review-receipt-findings';
import {
    prepareReviewReceipt,
    writeReviewReceiptSnapshotsAndTelemetry,
    type ReviewOutputCorrectionAcceptanceTransaction
} from './review-receipt-persistence';
import { authenticateReceiptReviewer } from './review-receipt-reviewer-evidence';
import { assertReviewReceiptRoutingMatchesContext } from './review-receipt-validation';
import { type ParsedReviewerIdentity, type ReviewResultHandlersDependencies } from './review-result-handler-contract';
import {
    assertReviewOutputNotOlderThanDelegation,
    assertReviewTreeStateFreshOrHistoricalFailure,
    getReviewWorkStartAnchorUtc,
    sha256ReviewArtifactContent
} from './review-result-output-safety';

interface ReviewReceiptRecordingOptions extends ReceiptFindingsSubject, ParsedReviewerIdentity {
    reviewArtifactContent?: string | null;
    rawReviewOutputContent?: string | null;
    reviewMaterializationFidelity?: string | null;
    historicalStaleReviewResultReason?: string | null;
    taskModePath?: string | null;
    requireStrictBindingMetadata?: boolean;
    invocationReviewContextSha256?: string | null;
    routingReviewerIdentity?: string | null;
    correctionAcceptance?: ReviewOutputCorrectionAcceptanceTransaction | null;
}

/** Runs after the receipt is saved: link the follow-up task's open low findings, or clear a line that no longer applies. */
function updateOpenLowFindingsAfterReceipt(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    artifactPath: string;
    preflight: Record<string, unknown>;
    preflightSha256: string | null;
    dispositionEvidence: ReviewFindingsDispositionEvidence | null;
    lowFindingsFixNowWithBlocking: boolean;
}): void {
    const { repoRoot, taskId, reviewType, preflight, dispositionEvidence } = options;
    if (dispositionEvidence && options.lowFindingsFixNowWithBlocking) {
        recordFollowUpTaskOpenLowFindings(repoRoot, taskId, reviewType,
            dispositionEvidence.payload.disposition_result, dispositionEvidence.snapshotPath);
        restoreFollowUpTaskOpenLowFindingsFromReceipts({
            repoRoot, taskId, reviewType,
            reviewArtifactPath: options.artifactPath, preflight, preflightSha256: options.preflightSha256
        });
    } else if (isConfirmedReviewFollowUpTaskSnapshot(preflight.profile_policy_snapshot)) {
        // The default rule no longer applies (closure policy configured or findings not accepted): clear a stale line.
        recordFollowUpTaskOpenLowFindings(repoRoot, taskId, reviewType, null, '');
    }
}

/** Read the recorded inputs once and refuse a receipt whose context, tree, prompt or routing does not match them. */
async function readVerifiedReceiptInputs(
    options: ReviewReceiptRecordingOptions,
    dependencies: ReviewResultHandlersDependencies
) {
    const { repoRoot, taskId, reviewType, preflightPath, artifactPath, contextPath } = options;
    const { reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason } = options;
    if (
        options.reviewArtifactContent == null
        && (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile())
    ) {
        throw new Error(`Review artifact not found: ${artifactPath}`);
    }

    const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
    const preflightSha256 = fileSha256(preflightPath);
    const artifactSha256 = options.reviewArtifactContent == null
        ? fileSha256(artifactPath)
        : sha256ReviewArtifactContent(options.reviewArtifactContent);
    const parsedReviewContext = JSON.parse(fs.readFileSync(contextPath, 'utf8')) as Record<string, unknown>;
    dependencies.assertReviewContextContractOrThrow({
        taskId,
        reviewType,
        contextPath,
        reviewContext: parsedReviewContext,
        preflightPath,
        preflightSha256,
        preflightPayload: preflight,
        requireStrictBindingMetadata: options.requireStrictBindingMetadata,
        repoRoot,
        allowFinishedReviewOfChangedFiles: true
    });
    const reviewExecutionBindings = resolveReviewExecutionRuntimeBindings(parsedReviewContext);
    const reviewLaneContract = resolveAuthenticatedReviewLaneContract({
        preflight,
        reviewContext: parsedReviewContext,
        reviewType
    });
    const reviewArtifactContent = options.reviewArtifactContent
        ?? fs.readFileSync(artifactPath, 'utf8');
    const historicalStaleReviewResultReason = options.historicalStaleReviewResultReason || null;
    assertReviewTreeStateFreshOrHistoricalFailure({
        repoRoot,
        reviewContext: parsedReviewContext,
        contextPath,
        gateName: 'record-review-receipt',
        allowHistoricalFailedReviewResult: Boolean(historicalStaleReviewResultReason)
    });
    await bindReviewerHandoffInputsOrRecordRejection({
        repoRoot, taskId, reviewType,
        contextPath, contextSha256: () => fileSha256(contextPath) || '',
        gateName: 'record-review-receipt', reviewContext: parsedReviewContext
    }, () => resolveReviewerPromptArtifactBinding({
        repoRoot,
        contextPath,
        reviewContext: parsedReviewContext,
        gateName: 'record-review-receipt'
    }));
    const currentRouting = isPlainRecord(parsedReviewContext.reviewer_routing)
        ? parsedReviewContext.reviewer_routing
        : null;
    const runtimeIdentity = dependencies.assertExplicitReviewContextRuntimeIdentity({
        repoRoot,
        taskId,
        reviewType,
        contextPath,
        reviewerRouting: currentRouting,
        taskModePath: String(options.taskModePath || '').trim()
    });
    dependencies.assertRoutingCompatibility({
        reviewType,
        runtimeIdentity,
        currentRouting,
        reviewerExecutionMode,
        reviewerFallbackReason
    });
    assertReviewReceiptRoutingMatchesContext({
        reviewType,
        contextPath,
        currentRouting,
        reviewerExecutionMode,
        reviewerIdentity,
        reviewerFallbackReason
    });
    return {
        preflight, preflightSha256, artifactSha256, reviewArtifactContent, parsedReviewContext, currentRouting,
        reviewExecutionBindings, reviewLaneContract, historicalStaleReviewResultReason
    };
}

export async function recordReviewReceiptFromArtifacts(
    options: ReviewReceiptRecordingOptions,
    dependencies: ReviewResultHandlersDependencies
): Promise<string> {
    const { repoRoot, taskId, reviewType, artifactPath, contextPath } = options;
    const { reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason } = options;
    const {
        preflight, preflightSha256, artifactSha256, reviewArtifactContent, parsedReviewContext, currentRouting,
        reviewExecutionBindings, reviewLaneContract, historicalStaleReviewResultReason
    } = await readVerifiedReceiptInputs(options, dependencies);
    const {
        timelineEvents, contextSha256, reviewTreeStateSha256, invocationEvent, reviewerProvenance, reviewerProviderModel
    } = authenticateReceiptReviewer(options, { parsedReviewContext, currentRouting, reviewExecutionBindings }, dependencies);
    assertReviewOutputNotOlderThanDelegation({
        taskId,
        reviewType,
        repoRoot,
        reviewOutputSourceMtimeUtc: options.rawReviewOutputSourceMtimeUtc,
        workStartedAtUtc: getReviewWorkStartAnchorUtc(reviewerProvenance)
    });
    const {
        findingsValidation, findingsValidationEvidence, findingsDispositionEvidence, lowFindingsFixNowWithBlocking,
        scopeSha256, reviewScopeFingerprint, codeScopeFingerprint
    } = await evaluateReceiptFindings(options, {
        preflight,
        preflightSha256,
        parsedReviewContext,
        contextSha256,
        reviewTreeStateSha256,
        reviewArtifactContent,
        artifactSha256,
        passVerdict: reviewLaneContract.passVerdict,
        failVerdict: reviewLaneContract.failVerdict
    });
    const { receipt, receiptPayloadSha256, remediationBaselineEvidence, acceptedReviewClaims } = prepareReviewReceipt({
        repoRoot,
        taskId,
        reviewType,
        artifactPath,
        artifactSha256,
        preflight,
        preflightSha256,
        scopeSha256,
        parsedReviewContext,
        contextSha256,
        reviewTreeStateSha256,
        reviewScopeFingerprint,
        codeScopeFingerprint,
        reviewExecutionBindings,
        reviewLaneContract,
        reviewerExecutionMode,
        reviewerIdentity,
        reviewerFallbackReason,
        reviewerProvenance,
        reviewerProviderModel,
        rawReviewOutputPath: options.rawReviewOutputPath,
        rawReviewOutputSha256: options.rawReviewOutputSha256,
        rawReviewOutputSourceMtimeUtc: options.rawReviewOutputSourceMtimeUtc,
        reviewMaterializationFidelity: options.reviewMaterializationFidelity,
        historicalStaleReviewResultReason,
        coverageValidation: findingsValidation?.coverage_validation ?? null,
        findingsReport: findingsValidation?.report ?? null,
        findingsValidationEvidence,
        findingsDispositionEvidence
    });
    const completedLaunchRestoration = findingsValidationEvidence?.payload.validation_result.accepted
        && reviewerExecutionMode === 'delegated_subagent'
        ? restoreCompletedLaunchAfterAcceptedFindingsCorrection({
            repoRoot,
            taskId,
            reviewType,
            invocationEvent,
            timelineEvents
        })
        : null;
    try {
        const persistedReceiptPath = await writeReviewReceiptSnapshotsAndTelemetry({
            closedReviewGateCapture: dependencies.closedReviewGateCapture,
            repoRoot,
            taskId,
            reviewType,
            artifactPath,
            artifactContent: options.reviewArtifactContent,
            contextPath,
            rawReviewOutputPath: options.rawReviewOutputPath,
            rawReviewOutputContent: options.rawReviewOutputContent,
            rawReviewOutputSha256: options.rawReviewOutputSha256,
            receipt: receipt as unknown as Record<string, unknown>,
            receiptPayloadSha256,
            artifactSha256,
            findingsValidationEvidence,
            findingsDispositionEvidence,
            remediationBaselineEvidence,
            acceptedReviewClaims,
            correctionAcceptance: options.correctionAcceptance
        });
        updateOpenLowFindingsAfterReceipt({
            repoRoot,
            taskId,
            reviewType,
            artifactPath,
            preflight,
            preflightSha256,
            dispositionEvidence: findingsDispositionEvidence,
            lowFindingsFixNowWithBlocking
        });
        return persistedReceiptPath;
    } catch (error: unknown) {
        try {
            completedLaunchRestoration?.rollback();
        } catch (rollbackError: unknown) {
            throw new Error(
                `Review receipt persistence failed and launch rollback also failed for '${reviewType}': ` +
                `${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
                { cause: error }
            );
        }
        throw error;
    }
}
