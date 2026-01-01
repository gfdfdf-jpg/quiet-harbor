import { isPlainRecord } from '../../../../core/records';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { REVIEWER_CLEANUP_AFTER_RECEIPT_INSTRUCTION } from '../../../../gate-runtime/reviewer-session-contract';
import { reviewerFinishedBeforeWorkspaceChange } from '../../../../gates/review-remediation/reviewed-tree-upstream-reviews';
import { formatReviewBlockingCountLines } from '../../../../gates/review/review-finding-disposition';
import { resolveReviewerPromptArtifactBinding } from '../../../../gates/review/review-prompt-artifact';
import { normalizePath } from '../../../../gates/shared/helpers';
import { cleanupReviewTempSourceArtifact } from '../../../gate-cli/gates-artifacts';
import { bindReviewerHandoffInputsOrRecordRejection } from '../launch/reviewer-handoff-input-rejection';
import { materializeReviewContent, type ReviewMaterializationFidelity } from './review-artifact-materialization';
import { readDependencyTimelineEvents } from './review-dependency-timeline';
import { getReviewTaskTimelinePath } from './review-launch-history';
import { buildReviewOutputCorrectionAcceptance } from './review-output-correction-acceptance';
import { recordReviewReceiptFromArtifacts } from './review-receipt-recording';
import { resolveRoutingReviewerIdentity } from './review-receipt-reviewer-evidence';
import {
    type ParsedReviewerIdentity,
    type ReviewerExecutionMode,
    type ReviewResultHandlersDependencies
} from './review-result-handler-contract';
import {
    appendSafeReviewOutputRetryInstruction,
    assertReviewTreeStateFreshOrHistoricalFailure,
    isFailedReviewVerdictToken,
    sha256ReviewArtifactContent
} from './review-result-output-safety';
import {
    readSubmittedReviewOutput,
    readVerifiedResultContext,
    type ReviewLaneCommand,
    type SubmittedReviewOutput,
    type VerifiedResultContext
} from './review-result-submission';
import { assertUpstreamReviewDependenciesForResult } from './review-result-upstream';
import { resolveSubmittedVerdict, type SubmittedVerdict } from './review-result-verdict';

export { type ReviewLaneCommand } from './review-result-submission';

function assertResultRuntimeIdentity(
    { options, repoRoot, taskId, reviewType }: ReviewLaneCommand,
    contextPath: string,
    reviewContext: Record<string, unknown>,
    currentRouting: Record<string, unknown> | null,
    dependencies: ReviewResultHandlersDependencies
) {
    const runtimeIdentity = dependencies.assertExplicitReviewContextRuntimeIdentity({
        repoRoot,
        taskId,
        reviewType,
        contextPath,
        reviewerRouting: currentRouting,
        taskModePath: String(options.taskModePath || '').trim()
    });
    dependencies.assertReviewContextRuntimeIdentityMetadataPresent({
        reviewType,
        contextPath,
        reviewContext,
        reviewerRouting: currentRouting
    });
    return runtimeIdentity;
}

/** A verdict-token review is stored as normalized Markdown; a findings report is stored exactly as submitted. */
function materializeVerdictReview(
    { repoRoot, taskId, reviewType }: ReviewLaneCommand,
    review: { artifactPath: string; contextPath: string; reviewContent: string; verdictToken: string; expectedPassVerdict: string },
    dependencies: ReviewResultHandlersDependencies
): ReturnType<typeof materializeReviewContent> {
    try {
        return materializeReviewContent({
            artifactPath: review.artifactPath,
            reviewType,
            reviewContent: review.reviewContent,
            verdictToken: review.verdictToken,
            expectedPassVerdict: review.expectedPassVerdict,
            requirePassValidationNotes: dependencies.reviewContextRequiresPassValidationNotes(review.contextPath, repoRoot),
            analyze: dependencies.analyzeEarlyReviewMaterialization,
            normalizeHeadings: dependencies.normalizeReviewSectionHeadings,
            buildLosslessPassReviewNormalization: dependencies.buildLosslessPassReviewNormalization,
            isLosslessPassNormalizationEligibleViolation: dependencies.isLosslessPassNormalizationEligibleViolation,
            buildPassReviewTemplateHintMessage: dependencies.buildPassReviewTemplateHintMessage
        });
    } catch (error: unknown) {
        throw appendSafeReviewOutputRetryInstruction(error, taskId, reviewType);
    }
}

/**
 * A delegated reviewer's result is bound to the tree its context and invocation attestation name. When its
 * output is older than every reviewed file that changed since, the reviewer finished on that tree and the
 * later change does not undo the review: its result is recorded against the reviewed tree (historical), never
 * against the current one, and the change is then classified against it like any fix after a review.
 * Without that proof a passed result stays refused (a failed one only ever causes more review).
 */
function hasDelegatedReviewerFinishedOnReviewedTree(
    repoRoot: string,
    reviewContext: Record<string, unknown>,
    { reviewOutput, completedOutput }: SubmittedReviewOutput,
    reviewerExecutionMode: ReviewerExecutionMode
): boolean {
    return reviewerExecutionMode === 'delegated_subagent'
        && Boolean(reviewOutput.reviewOutputSourcePath) && reviewerFinishedBeforeWorkspaceChange({
            repoRoot, reviewContext, reviewOutputPath: String(reviewOutput.reviewOutputSourcePath),
            authenticatedOutputMtimeMs: completedOutput?.authenticatedMtimeMs
        });
}

/**
 * The review text to store, checked against its upstream reviews and its reviewed tree, with the reason when it can
 * only be recorded as historical. The upstream check comes first for a test review and after the text for the others.
 */
function resolveRecordableReview(
    command: ReviewLaneCommand,
    timelinePath: string,
    submission: SubmittedReviewOutput,
    { preflightPayload, parsedReviewContext, reviewLaneContract: { passVerdict, failVerdict } }: VerifiedResultContext,
    reviewerExecutionMode: ReviewerExecutionMode,
    { verdictToken, findingsDisposition }: SubmittedVerdict,
    dependencies: ReviewResultHandlersDependencies
) {
    const { options, repoRoot, taskId, reviewType } = command;
    const { preflightPath, artifactPath, contextPath, reviewOutput: { reviewContent } } = submission;
    const assertUpstreamReviews = () => assertUpstreamReviewDependenciesForResult({
        taskId,
        preflightPath,
        preflightPayload,
        reviewType,
        timelineEvents: readDependencyTimelineEvents(timelinePath),
        taskModePath: String(options.taskModePath || '').trim(),
        repoRoot, reviewContext: parsedReviewContext, contextPath,
        delegated: reviewerExecutionMode === 'delegated_subagent'
    });
    if (reviewType === 'test') {
        assertUpstreamReviews();
    }
    const historicalResultAllowed = isFailedReviewVerdictToken(verdictToken, failVerdict)
        || hasDelegatedReviewerFinishedOnReviewedTree(repoRoot, parsedReviewContext, submission, reviewerExecutionMode);
    const resolveHistoricalStaleReason = () => assertReviewTreeStateFreshOrHistoricalFailure({
        repoRoot,
        reviewContext: parsedReviewContext,
        contextPath,
        gateName: 'record-review-result',
        allowHistoricalFailedReviewResult: historicalResultAllowed
    });
    const earlyHistoricalStaleReason = parsedReviewContext.tree_state != null ? resolveHistoricalStaleReason() : null;
    const materializedReview = findingsDisposition
        ? { reviewContent, reviewMaterializationFidelity: 'exact' as const }
        : materializeVerdictReview(
            command,
            { artifactPath, contextPath, reviewContent, verdictToken, expectedPassVerdict: passVerdict },
            dependencies
        );
    if (reviewType !== 'test') {
        assertUpstreamReviews();
    }
    return {
        ...materializedReview,
        historicalStaleReviewResultReason: earlyHistoricalStaleReason || resolveHistoricalStaleReason()
    };
}

function printRecordedResult(
    reviewType: string,
    { artifactPath, contextPath, reviewOutput, submittedOutputMode }: SubmittedReviewOutput,
    { reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason }: ParsedReviewerIdentity,
    recorded: {
        receiptPath: string;
        rawReviewOutputSha256: string | null;
        reviewMaterializationFidelity: ReviewMaterializationFidelity;
        historicalStaleReviewResultReason: string | null;
        contextSha256: string;
    },
    { verdictToken, findingsDisposition }: SubmittedVerdict
): void {
    console.log(`REVIEW_RESULT_RECORDED: ${reviewType}`);
    console.log(`ArtifactPath: ${normalizePath(artifactPath)}`);
    console.log(`ContextPath: ${normalizePath(contextPath)}`);
    console.log(`ReceiptPath: ${normalizePath(recorded.receiptPath)}`);
    console.log(`ReviewerExecutionMode: ${reviewerExecutionMode}`);
    console.log(`ReviewerIdentity: ${reviewerIdentity}`);
    // A submission replaced by the authenticated bound output keeps its own mode; ReviewOutputSourcePath names the recorded file.
    console.log(`ReviewOutputMode: ${submittedOutputMode}`);
    console.log(`ReviewOutputPath: ${normalizePath(reviewOutput.reviewOutputPath)}`);
    console.log(`ReviewOutputSha256: ${recorded.rawReviewOutputSha256 || 'n/a'}`);
    console.log(`ReviewMaterializationFidelity: ${recorded.reviewMaterializationFidelity}`);
    if (recorded.historicalStaleReviewResultReason) {
        console.log('HistoricalStaleReviewResult: true');
        console.log(`HistoricalStaleReviewReason: ${recorded.historicalStaleReviewResultReason}`);
    }
    if (reviewOutput.reviewOutputSourcePath) {
        console.log(`ReviewOutputSourcePath: ${normalizePath(reviewOutput.reviewOutputSourcePath)}`);
    }
    console.log(`ContextSha256: ${recorded.contextSha256 || 'n/a'}`);
    if (reviewerFallbackReason) {
        console.log(`ReviewerFallbackReason: ${reviewerFallbackReason}`);
    }
    console.log(`VerdictToken: ${verdictToken}`);
    if (findingsDisposition) {
        console.log(`ReviewFindingsDisposition: ${findingsDisposition.verdict}`);
        formatReviewBlockingCountLines(findingsDisposition).forEach((line) => console.log(line));
    }
    console.log(`ReviewerCleanup: ${REVIEWER_CLEANUP_AFTER_RECEIPT_INSTRUCTION}`);
}

export async function recordReviewResult(
    command: ReviewLaneCommand,
    dependencies: ReviewResultHandlersDependencies
): Promise<void> {
    const { options, repoRoot, taskId, reviewType } = command;
    const timelinePath = getReviewTaskTimelinePath(repoRoot, taskId);
    const submission = await readSubmittedReviewOutput(command, timelinePath, dependencies);
    const { preflightPath, artifactPath, contextPath, reviewOutput } = submission;
    const context = readVerifiedResultContext(command, submission, dependencies.assertReviewContextContractOrThrow);
    const { parsedReviewContext } = context;
    const reviewer = dependencies.parseReviewerIdentity(
        options,
        "ReviewerExecutionMode is required. Expected 'delegated_subagent'."
    );
    const { reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason } = reviewer;
    const verdict = await resolveSubmittedVerdict(
        command, timelinePath, reviewerIdentity, submission, context, dependencies
    );
    const currentRouting = isPlainRecord(parsedReviewContext.reviewer_routing)
        ? parsedReviewContext.reviewer_routing
        : null;
    const runtimeIdentity = assertResultRuntimeIdentity(
        command, contextPath, parsedReviewContext, currentRouting, dependencies
    );
    const { reviewContent, reviewMaterializationFidelity, historicalStaleReviewResultReason } = resolveRecordableReview(
        command, timelinePath, submission, context, reviewerExecutionMode, verdict, dependencies
    );
    await bindReviewerHandoffInputsOrRecordRejection({
        repoRoot, taskId, reviewType, contextPath, contextSha256: () => fileSha256(contextPath) || '',
        gateName: 'record-review-result', reviewContext: parsedReviewContext
    }, () => resolveReviewerPromptArtifactBinding({
        repoRoot,
        contextPath,
        reviewContext: parsedReviewContext,
        gateName: 'record-review-result'
    }));
    dependencies.assertRoutingCompatibility({
        reviewType,
        runtimeIdentity,
        currentRouting,
        reviewerExecutionMode,
        reviewerFallbackReason
    });

    const rawReviewOutputSha256 = sha256ReviewArtifactContent(reviewOutput.reviewContent);
    const invocationReviewContextSha256 = fileSha256(contextPath) || '';
    const contextSha256 = invocationReviewContextSha256 || fileSha256(contextPath) || '';
    const receiptPath = await recordReviewReceiptFromArtifacts({
        repoRoot,
        taskId,
        reviewType,
        preflightPath,
        artifactPath,
        reviewArtifactContent: reviewContent.endsWith('\n') ? reviewContent : `${reviewContent}\n`,
        contextPath,
        rawReviewOutputPath: reviewOutput.reviewOutputPath,
        rawReviewOutputSourcePath: reviewOutput.reviewOutputSourcePath,
        rawReviewOutputContent: reviewOutput.reviewContent,
        rawReviewOutputSha256,
        rawReviewOutputSourceMtimeUtc: reviewOutput.reviewOutputSourceMtimeUtc,
        reviewMaterializationFidelity,
        historicalStaleReviewResultReason,
        taskModePath: String(options.taskModePath || '').trim(),
        ...reviewer,
        requireStrictBindingMetadata: !!options.reviewContextPath,
        invocationReviewContextSha256,
        routingReviewerIdentity: resolveRoutingReviewerIdentity(currentRouting, reviewerIdentity),
        correctionAcceptance: verdict.pendingCorrection?.launchInputSha256
            ? buildReviewOutputCorrectionAcceptance(
                verdict.pendingCorrection, { taskId, reviewType, reviewerIdentity }, rawReviewOutputSha256
            )
            : null
    }, dependencies);
    cleanupReviewTempSourceArtifact(repoRoot, taskId, reviewOutput.reviewOutputSourcePath);
    printRecordedResult(reviewType, submission, reviewer, {
        receiptPath, rawReviewOutputSha256, reviewMaterializationFidelity, historicalStaleReviewResultReason, contextSha256
    }, verdict);
}
