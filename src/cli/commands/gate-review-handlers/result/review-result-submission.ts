import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { withTaskTimelineFileReadSnapshot } from '../../../../gate-runtime/timeline/task-timeline-read-snapshot';
import { assertReviewLifecycleGuard } from '../../../../gates/review/review-lifecycle-guard';
import { type ParsedOptionsRecord } from '../../shared-command-utils';
import { resolveAuthenticatedReviewLaneContract } from '../review-lane-contract';
import { readAuthenticatedReviewOutput, restoreCompletedReviewerOutput } from './review-authenticated-output';
import { type ReviewResultHandlersDependencies } from './review-result-handler-contract';

export interface ReviewLaneCommand {
    options: ParsedOptionsRecord;
    repoRoot: string;
    taskId: string;
    reviewType: string;
}

export type SubmittedReviewOutput = Awaited<ReturnType<typeof readSubmittedReviewOutput>>;
export type VerifiedResultContext = ReturnType<typeof readVerifiedResultContext>;

/** Authenticate the completed launch output and read the submission that is recorded in its place or as submitted. */
export async function readSubmittedReviewOutput(
    { options, repoRoot, taskId, reviewType }: ReviewLaneCommand,
    timelinePath: string,
    dependencies: ReviewResultHandlersDependencies
) {
    // The lifecycle guard and output authentication consume the same verified read snapshot. Do not retain it
    // across later gate writes: those must see their own current timeline.
    const { preflightPath, artifactPath, contextPath, completedLaunchOutput } = withTaskTimelineFileReadSnapshot(timelinePath, () => {
        assertReviewLifecycleGuard(repoRoot, taskId, 'record-review-result', 'review_phase');
        const paths = dependencies.resolveCanonicalReviewPaths(
            repoRoot, taskId, reviewType, options.preflightPath, options.reviewContextPath
        );
        const requestedOutputPath = String(options.reviewOutputPath || '').trim();
        const completed = (options.reviewOutputStdin === true) !== Boolean(requestedOutputPath)
            ? restoreCompletedReviewerOutput({ repoRoot, taskId, reviewType, contextPath: paths.contextPath,
                reviewArtifactPath: paths.artifactPath, reviewerIdentity: String(options.reviewerIdentity || '').trim(), requestedOutputPath })
            : null;
        return { ...paths, completedLaunchOutput: completed };
    });
    const output = await readAuthenticatedReviewOutput({
        options,
        repoRoot,
        reviewsRoot: path.dirname(preflightPath),
        taskId,
        reviewType,
        readStdin: dependencies.readReviewOutputFromStdin,
        completedOutput: completedLaunchOutput
    });
    return { preflightPath, artifactPath, contextPath, ...output };
}

export function readVerifiedResultContext(
    { options, repoRoot, taskId, reviewType }: ReviewLaneCommand,
    { preflightPath, contextPath }: { preflightPath: string; contextPath: string },
    assertReviewContextContractOrThrow: ReviewResultHandlersDependencies['assertReviewContextContractOrThrow']
) {
    const preflightPayload = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
    const preflightSha256 = fileSha256(preflightPath);
    const parsedReviewContext = JSON.parse(fs.readFileSync(contextPath, 'utf8')) as Record<string, unknown>;
    assertReviewContextContractOrThrow({
        taskId,
        reviewType,
        contextPath,
        reviewContext: parsedReviewContext,
        preflightPath,
        preflightSha256,
        preflightPayload,
        requireStrictBindingMetadata: !!options.reviewContextPath,
        repoRoot,
        allowFinishedReviewOfChangedFiles: true
    });
    const reviewLaneContract = resolveAuthenticatedReviewLaneContract({
        preflight: preflightPayload,
        reviewContext: parsedReviewContext,
        reviewType
    });
    return { preflightPayload, preflightSha256, parsedReviewContext, reviewLaneContract };
}
