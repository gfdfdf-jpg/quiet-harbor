import * as fs from 'node:fs';
import * as path from 'node:path';
import { readValidationFile } from '../../../../core/project-validation-identity';
import {
    boundReviewOutputSha256,
    deliverReviewerOutput,
    persistedCompletionReportAvailable,
    preserveReviewerOutput,
    submittedOutputDigest
} from '../../../../gates/review/review-output-copy';
import { getReviewWorkStartAnchorUtc } from '../result/review-result-output-safety';
import { getStringField } from './review-launch-artifact-fields';
import { normalizePath } from './review-launch-entrypoints';
import type { ReviewerLaunchGateRequest } from './reviewer-launch-gate-context';
import { reviewerLaunchPathsEqual } from './reviewer-launch-lane-transaction';
import type { ReviewerLaunchTransition } from './reviewer-launch-transition';

export function assertOutputMatchesPinnedHandoff(
    repoRoot: string,
    launchInputArtifactPath: string,
    completedArtifact: Record<string, unknown>,
    outputPath: string,
    requiredReviewOutputPath: string
): void {
    const { bytes: inputBytes, identity: inputIdentity } = readValidationFile(
        repoRoot, normalizePath(path.relative(repoRoot, launchInputArtifactPath))
    );
    const pinnedDigest = getStringField(completedArtifact, 'reviewer_launch_input_artifact_sha256', 'reviewerLaunchInputArtifactSha256');
    if (inputIdentity.sha256 !== pinnedDigest) {
        throw new Error('Composite completion requires the exact pinned reviewer handoff.');
    }
    const pinnedOutputPath = getStringField(JSON.parse(inputBytes.toString('utf8')), 'review_output_path', 'reviewOutputPath');
    if (!outputPath || !pinnedOutputPath
        || !reviewerLaunchPathsEqual(path.resolve(repoRoot, outputPath), path.resolve(repoRoot, pinnedOutputPath))
        || !reviewerLaunchPathsEqual(path.resolve(repoRoot, outputPath), path.resolve(repoRoot, requiredReviewOutputPath))) {
        throw new Error('The supplied review output path does not match the pinned reviewer handoff.');
    }
}

/**
 * Check the reviewer report this completion names, and bind a preserved copy of it to a new completion. A composite
 * review names the report it requires; without `requiredReviewOutputPath` a missing report is accepted.
 */
export function bindCompletionReviewOutput(
    { taskId, reviewType, repoRoot, returnedReport }: ReviewerLaunchGateRequest,
    { artifact: completedArtifact, delegationStartedAtUtc }: ReviewerLaunchTransition,
    launchInputArtifactPath: string,
    recoveringPersistedCompletion: boolean,
    requiredReviewOutputPath: string | undefined
): void {
    const outputPath = getStringField(completedArtifact, 'review_output_path', 'reviewOutputPath');
    if (returnedReport !== undefined) {
        if (!outputPath || recoveringPersistedCompletion) throw new Error('Piped review requires a current pinned output path.');
        requiredReviewOutputPath ??= outputPath;
    }
    // The reviewer may return before its delegation start is recorded (a blocking launch): the output is checked
    // against this attempt's validated launch preparation, delegation start only for older records.
    const workStartedMs = Date.parse(getReviewWorkStartAnchorUtc(completedArtifact) ?? '');
    if (recoveringPersistedCompletion && outputPath && !boundReviewOutputSha256(completedArtifact)) {
        // The result gate reads only review_output_sha256; recovering without it would silently drop the report binding.
        throw new Error('Reviewer completion recovery requires the report digest bound to the persisted completion. Run next-step again for the current recovery command.');
    }
    if (requiredReviewOutputPath) {
        if (!Number.isFinite(Date.parse(delegationStartedAtUtc))) {
            throw new Error('Composite reviewer completion requires a valid recorded delegation start time.');
        }
        if (!Number.isFinite(workStartedMs)) {
            throw new Error('Composite reviewer completion requires a valid launch_prepared_at_utc for this reviewer launch attempt.');
        }
        assertOutputMatchesPinnedHandoff(
            repoRoot, launchInputArtifactPath, completedArtifact, outputPath, requiredReviewOutputPath
        );
        if (recoveringPersistedCompletion && !persistedCompletionReportAvailable({ repoRoot, taskId, reviewType, outputPath,
            artifact: completedArtifact, workStartedMs })) {
            throw new Error('Composite completion recovery requires the report bound to the persisted completion. Run next-step again for the current recovery command.');
        }
    }
    if (recoveringPersistedCompletion) {
        return;
    }
    const delivered = returnedReport === undefined ? undefined
        : deliverReviewerOutput(repoRoot, taskId, reviewType, outputPath, Buffer.from(returnedReport));
    const submitted = outputPath && submittedOutputDigest(repoRoot, outputPath);
    const outputCopy = outputPath ? preserveReviewerOutput({
        repoRoot, taskId, reviewType, outputPath,
        minimumSourceMtimeMs: requiredReviewOutputPath ? workStartedMs : undefined
    }) : null;
    if (delivered && outputCopy?.sha256 !== delivered) throw new Error('Returned reviewer output changed during delivery.');
    if (requiredReviewOutputPath && !outputCopy) {
        throw new Error('Reviewer completion requires the report returned after this reviewer launch attempt was prepared.');
    }
    if (outputPath && !outputCopy && fs.existsSync(path.resolve(repoRoot, outputPath))) {
        throw new Error('Cannot preserve the completed reviewer output at its bound task-owned path.');
    }
    if (submitted && outputCopy?.sha256 !== submitted) throw new Error('Submitted review output changed before completion.');
    if (outputCopy) {
        completedArtifact.review_output_sha256 = outputCopy.sha256;
        completedArtifact.review_output_source_mtime_utc = outputCopy.sourceMtimeUtc;
        completedArtifact.review_output_source_mtime_ms = outputCopy.sourceMtimeMs;
    }
}
