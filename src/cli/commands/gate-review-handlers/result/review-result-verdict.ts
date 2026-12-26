import { fileSha256 } from '../../../../gate-runtime/hash';
import {
    buildReviewVerdictTokenSet,
    extractReviewVerdictToken,
    formatAcceptedReviewVerdictTokens
} from '../../../../gate-runtime/review-context';
import { reviewContextRequiresFindingsOnlyArtifact } from '../../../../gates/review/review-findings-artifact-verdict';
import { type AuthenticatedReviewLaneContract } from '../review-lane-contract';
import { resolveUntrustedOutputReason } from './review-authenticated-output';
import {
    assertPendingCorrectionPreserved,
    resolvePendingReviewOutputCorrection
} from './review-pending-output-correction';
import { type ReviewResultHandlersDependencies } from './review-result-handler-contract';
import { buildSafeReviewOutputRetryInstruction } from './review-result-output-safety';
import {
    type ReviewLaneCommand,
    type SubmittedReviewOutput,
    type VerifiedResultContext
} from './review-result-submission';
import { resolveSubmittedFindingsDisposition } from './review-submitted-findings';

export type SubmittedVerdict = Awaited<ReturnType<typeof resolveSubmittedVerdict>>;

function buildMissingVerdictError(
    { taskId, reviewType }: Pick<ReviewLaneCommand, 'taskId' | 'reviewType'>,
    { passVerdict, failVerdict }: AuthenticatedReviewLaneContract,
    strictFindingsOnlyOutput: boolean,
    buildMinimalPassReviewTemplateHint: ReviewResultHandlersDependencies['buildMinimalPassReviewTemplateHint']
): Error {
    const verdictTokenSet = buildReviewVerdictTokenSet(reviewType, passVerdict, failVerdict);
    const passExample = verdictTokenSet.canonicalPassToken || passVerdict;
    const failExample = verdictTokenSet.canonicalFailToken || failVerdict;
    const expectedOutputMessage = strictFindingsOnlyOutput
        ? (
            `Review output must contain a valid verdict-free findings JSON report for '${reviewType}'. ` +
            `Legacy PASS/FAIL verdict tokens are readable history only for current generated review contexts. `
        )
        : `Review output must contain a recognized verdict token for '${reviewType}' or a valid verdict-free findings JSON report. `;
    return new Error(
        expectedOutputMessage +
        formatAcceptedReviewVerdictTokens(verdictTokenSet) +
        (strictFindingsOnlyOutput
            ? ` Legacy examples: '${passExample}' / '${failExample}'. Do not pass '--verdict pass' or similar flags; write the findings JSON object to the review output file.\n\n`
            : ` The token must appear as a standalone line inside the reviewer output file (--review-output-path), not as a CLI flag. Example PASS line: '${passExample}'. Example FAIL line: '${failExample}'. Do not pass '--verdict pass' or similar flags; place the token on its own line under a '## Verdict' heading in the review output file.\n\n`) +
        buildMinimalPassReviewTemplateHint(reviewType, passExample) +
        `\n\n${buildSafeReviewOutputRetryInstruction(taskId, reviewType)}`
    );
}

/**
 * The verdict to record: from an accepted findings report, else from the legacy verdict token. A rejected report, a
 * correction that lost its binding and an output without any verdict are refused here, with their evidence recorded.
 */
export async function resolveSubmittedVerdict(
    command: ReviewLaneCommand,
    timelinePath: string,
    reviewerIdentity: string,
    submission: SubmittedReviewOutput,
    context: VerifiedResultContext,
    dependencies: Pick<ReviewResultHandlersDependencies, 'getReviewTreeStateSha256' | 'buildMinimalPassReviewTemplateHint'>
) {
    const { options, repoRoot, taskId, reviewType } = command;
    const { preflightPath, artifactPath, contextPath, reviewOutput, completedOutput } = submission;
    const { preflightPayload, preflightSha256, parsedReviewContext, reviewLaneContract } = context;
    const { reviewContent } = reviewOutput;
    const { passVerdict, failVerdict } = reviewLaneContract;
    const legacyVerdictToken = extractReviewVerdictToken(reviewContent, passVerdict, failVerdict, reviewType);
    const strictFindingsOnlyOutput = reviewContextRequiresFindingsOnlyArtifact(parsedReviewContext);
    const expectsFindingsReport = strictFindingsOnlyOutput
        || (reviewContent.trim().startsWith('{') && !legacyVerdictToken);
    const untrustedOutputReason = resolveUntrustedOutputReason(completedOutput, reviewContent, expectsFindingsReport);
    const lane = { repoRoot, taskId, reviewType, reviewerIdentity };
    const reviewContextSha256 = fileSha256(contextPath) || '';
    const reviewTreeStateSha256 = dependencies.getReviewTreeStateSha256(parsedReviewContext);
    const pendingCorrection = await resolvePendingReviewOutputCorrection(lane, timelinePath, options, {
        reviewArtifactPath: artifactPath,
        reviewContextSha256,
        reviewContent
    });
    const verifiableCorrection = pendingCorrection?.launchInputSha256 && pendingCorrection.originalReviewerAttemptId
        ? pendingCorrection
        : null;
    const findingsDisposition = untrustedOutputReason || expectsFindingsReport
        ? await resolveSubmittedFindingsDisposition(lane, {
            preflightPath,
            preflightPayload,
            preflightSha256,
            contextPath,
            reviewContext: parsedReviewContext,
            reviewContextSha256,
            reviewTreeStateSha256: reviewTreeStateSha256 || null,
            artifactPath,
            reviewOutput,
            untrustedOutputReason
        }, legacyVerdictToken, verifiableCorrection?.isCorrectionResponse ? verifiableCorrection : null)
        : null;
    if (verifiableCorrection) {
        await assertPendingCorrectionPreserved(
            verifiableCorrection,
            lane,
            { reviewContent, reviewContextSha256, reviewTreeStateSha256 }
        );
    }
    const verdictToken = findingsDisposition
        ? findingsDisposition.blocking_count > 0 ? failVerdict : passVerdict
        : legacyVerdictToken;
    if (!verdictToken) {
        throw buildMissingVerdictError(
            command,
            reviewLaneContract,
            strictFindingsOnlyOutput,
            dependencies.buildMinimalPassReviewTemplateHint
        );
    }
    return { verdictToken, findingsDisposition, pendingCorrection };
}
