import * as fs from 'node:fs';

import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { hasReviewerOutputCopy } from '../review/review-output-copy';
import { toRepoDisplayPath } from './next-step-command-formatters';
import type { NextStepReviewerBookkeepingOperation } from './next-step-command-execution';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import {
    buildRecordReviewResultCommand,
    resolveReviewedTreeUpstreamReadiness,
    reviewerFinishedBeforeWorkspaceChange
} from './next-step-review-command-builders';
import { reviewStateHasCurrentRecordedEvidence } from './next-step-review-evidence';
import { resolveDelegatedReviewerIdentityBinding } from './next-step-review-lifecycle-routes';
import { buildReturnedReviewOperation } from './next-step-reviewer-launch-command-binding';
import {
    getCurrentReviewerLaunchArtifactEvidenceForInvocation,
    timelineHasDelegatedReviewInvocationForCurrentContext
} from './next-step-reviewer-launch-evidence';
import { completedLaunchHasRecordedResult } from './next-step-reviewer-launch-route';

export interface FinishedReviewToRecord {
    reviewType: string;
    command: string;
    /** Null when the launch evidence cannot bind the report; the gate command is then the only way to record it. */
    operation: NextStepReviewerBookkeepingOperation | null;
}

/**
 * The first required review, in lane order, whose delegated reviewer finished on its reviewed tree but whose result is
 * not recorded yet, with the command and the typed step that record it. Nothing is read until this is called, and each
 * lane is read only after the lanes before it did not qualify.
 */
export function findFinishedReviewToRecord(
    context: NextStepResolutionContext,
    reviews: { requiredReviewTypes: readonly string[]; reviewStates: readonly ReviewArtifactState[] },
    excludeReviewType?: string
): FinishedReviewToRecord | null {
    const { repoRoot, eventsRoot, cliPrefix, taskId, taskModePath, preflight, preflightPath, preflightCommandPath } = context;
    const { requiredReviewTypes, reviewStates } = reviews;
    if (!preflight) return null;
    for (const finishedReviewType of requiredReviewTypes) {
        if (finishedReviewType === excludeReviewType) continue;
        const finishedState = reviewStates.find((candidate) => candidate.reviewType === finishedReviewType);
        if (!finishedState?.contextExists || !finishedState.contextCurrent
            || finishedState.reviewFindingsValidationRejected
            || !timelineHasDelegatedReviewInvocationForCurrentContext(repoRoot, eventsRoot, taskId, finishedState)
            || reviewStateHasCurrentRecordedEvidence(repoRoot, eventsRoot, taskId, finishedState)) {
            continue;
        }
        const launch = getCurrentReviewerLaunchArtifactEvidenceForInvocation(repoRoot, eventsRoot, taskId, finishedState);
        if (completedLaunchHasRecordedResult({ eventsRoot, taskId, reviewType: finishedReviewType, launch })) continue;
        const retainedOutputMtime = launch.state === 'launched' && launch.reviewOutputPath
            && launch.reviewOutputSha256 && launch.reviewOutputSourceMtimeMs != null
            && hasReviewerOutputCopy({ repoRoot, taskId, reviewType: finishedReviewType,
                outputPath: launch.reviewOutputPath, sha256: launch.reviewOutputSha256 })
            ? launch.reviewOutputSourceMtimeMs : null;
        // record-review-result accepts the result's upstream reviews under this same condition; when it does not
        // hold, the finished review is not recorded and the caller's restart repeats it in FULL (fail closed).
        if (launch.state === 'launched' && launch.reviewOutputPath && (fs.existsSync(launch.reviewOutputPath) || retainedOutputMtime != null)
            && reviewerFinishedBeforeWorkspaceChange({ repoRoot, reviewOutputPath: launch.reviewOutputPath,
                reviewContext: finishedState.contextPath, authenticatedOutputMtimeMs: retainedOutputMtime })
            && resolveReviewedTreeUpstreamReadiness({
                repoRoot, taskId, reviewType: finishedReviewType,
                reviewContextSha256: readReviewArtifactFileSha256(finishedState.contextPath) || '',
                preflightPath, preflightPayload: preflight as Record<string, unknown>, taskModePath
            }).ready) {
            const identity = resolveDelegatedReviewerIdentityBinding({
                contextReviewerIdentity: finishedState.contextReviewerIdentity || '',
                launchArtifactState: launch.state,
                launchReviewerIdentity: launch.reviewerIdentity
            });
            return {
                reviewType: finishedReviewType,
                command: buildRecordReviewResultCommand(repoRoot, cliPrefix, taskId, finishedReviewType,
                    identity.reviewerIdentity, preflightCommandPath, taskModePath, launch.reviewOutputPath),
                operation: launch.path ? buildReturnedReviewOperation('record-review-result', {
                    lane: { task_id: taskId, preflight_path: preflightCommandPath, task_mode_path: taskModePath, review_type: finishedReviewType },
                    launchArtifactPath: toRepoDisplayPath(repoRoot, launch.path), reviewerIdentity: identity.reviewerIdentity, launch
                }) : null
            };
        }
    }
    return null;
}
