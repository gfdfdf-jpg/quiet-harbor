import * as path from 'node:path';

import type { NextStepCommand } from './next-step';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import {
    getScopedDiffMetadataReadiness,
    scopedDiffExpectedForReview
} from './next-step-review-artifact-readers';
import { buildScopedDiffStepCommand } from './next-step-review-command-builders';

type ReviewScopedDiffContext = Pick<
    NextStepResolutionContext,
    | 'repoRoot'
    | 'reviewsRoot'
    | 'taskId'
    | 'cliPrefix'
    | 'preflight'
    | 'preflightPath'
    | 'preflightCommandPath'
    | 'preflightSha256'
>;

/** A review lane's scoped diff: whether its metadata is current, and the command that rebuilds it. */
export interface ReviewScopedDiff {
    readiness: { ready: boolean; reason: string };
    buildCommand: () => NextStepCommand;
}

/** Reads the lane's scoped-diff metadata only when the current preflight expects a scoped diff for that review. */
export function readReviewScopedDiff(context: ReviewScopedDiffContext, reviewType: string): ReviewScopedDiff {
    const { repoRoot, reviewsRoot, taskId, cliPrefix, preflight, preflightPath, preflightCommandPath, preflightSha256 } = context;
    const metadataPath = path.join(reviewsRoot, `${taskId}-${reviewType}-scoped.json`);
    const outputPath = path.join(reviewsRoot, `${taskId}-${reviewType}-scoped.diff`);
    return {
        readiness: scopedDiffExpectedForReview({ preflight, reviewType })
            ? getScopedDiffMetadataReadiness({ metadataPath, preflight, preflightPath, preflightSha256, reviewType })
            : { ready: true, reason: 'Scoped diff metadata is not required for this review context.' },
        buildCommand: () => buildScopedDiffStepCommand({
            repoRoot, cliPrefix, taskId, reviewType, preflightCommandPath, preflightSha256,
            scopedDiffOutputPath: outputPath, scopedDiffMetadataPath: metadataPath
        })
    };
}
