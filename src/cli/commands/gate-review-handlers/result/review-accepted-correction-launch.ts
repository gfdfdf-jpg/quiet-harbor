import * as fs from 'node:fs';
import { writeFileAtomically } from '../../../../core/filesystem';
import { isPlainRecord } from '../../../../core/records';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { writeReviewArtifactJson } from '../../../../gate-runtime/review-artifacts';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import { resolveReviewerLaunchArtifactPathForWrite } from '../launch/review-artifact-path-support';
import { getStringField } from '../launch/review-launch-artifact-fields';
import {
    findCompletedReviewerLaunchAttempt,
    hasRecordedReviewerLaunchFailure,
    isLaunchFailedByFindingsValidation
} from './review-launch-history';

const FINDINGS_VALIDATION_FAILURE_FIELDS = [
    'launch_failure_stage',
    'launch_failure_reason',
    'launch_failed_at_utc',
    'launch_failure_recorded_by',
    'rejected_reviewer_launch_artifact_sha256',
    'review_findings_validation_artifact_path',
    'review_findings_validation_artifact_sha256',
    'review_result_rejected_at_utc'
] as const;

export function restoreReviewerLaunchArtifactTextForResultRollback(
    artifactPath: string,
    artifactText: string
): void {
    writeFileAtomically(artifactPath, artifactText, { encoding: 'utf8' });
}

/** Rewrite the failed launch as the completed launch its hash still names; a mismatch puts the failed text back. */
function writeRestoredCompletedLaunch(options: {
    reviewType: string;
    launchArtifactPath: string;
    failedArtifact: Record<string, unknown>;
    failedArtifactText: string;
    completedArtifactSha256: string;
}): void {
    const { reviewType, launchArtifactPath } = options;
    const restoredArtifact: Record<string, unknown> = {
        ...options.failedArtifact,
        attestation_state: 'launched'
    };
    for (const fieldName of FINDINGS_VALIDATION_FAILURE_FIELDS) {
        delete restoredArtifact[fieldName];
    }
    try {
        writeReviewArtifactJson(launchArtifactPath, restoredArtifact);
        if (fileSha256(launchArtifactPath)?.toLowerCase() !== options.completedArtifactSha256) {
            throw new Error('restored launch artifact hash does not match the completed launch');
        }
    } catch (error: unknown) {
        try {
            restoreReviewerLaunchArtifactTextForResultRollback(launchArtifactPath, options.failedArtifactText);
        } catch (rollbackError) {
            throw new Error(
                `Accepted findings correction could not restore the completed launch for '${reviewType}', ` +
                `and the failed launch artifact rollback also failed: ` +
                `${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}. ` +
                `Original failure: ${error instanceof Error ? error.message : String(error)}`
            );
        }
        throw new Error(
            `Accepted findings correction could not restore the completed launch for '${reviewType}': ` +
            `${error instanceof Error ? error.message : String(error)}`
        );
    }
}

export function restoreCompletedLaunchAfterAcceptedFindingsCorrection(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    invocationEvent: ReviewDependencyTimelineEvent | null;
    timelineEvents: ReviewDependencyTimelineEvent[];
}): { rollback: () => void } | null {
    const invocationDetails = options.invocationEvent?.details;
    if (!invocationDetails) {
        return null;
    }
    const launchArtifactPath = resolveReviewerLaunchArtifactPathForWrite({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: options.reviewType,
        artifactPathValue: getStringField(
            invocationDetails,
            'reviewer_launch_artifact_path',
            'reviewerLaunchArtifactPath'
        ) || undefined
    });
    if (!fs.existsSync(launchArtifactPath) || !fs.statSync(launchArtifactPath).isFile()) {
        return null;
    }
    const failedArtifactText = fs.readFileSync(launchArtifactPath, 'utf8');
    let failedArtifact: unknown;
    try {
        failedArtifact = JSON.parse(failedArtifactText) as unknown;
    } catch {
        return null;
    }
    if (!isPlainRecord(failedArtifact) || !isLaunchFailedByFindingsValidation(failedArtifact)) {
        return null;
    }
    const failedArtifactSha256 = fileSha256(launchArtifactPath) || '';
    const completedArtifactSha256 = getStringField(
        failedArtifact,
        'rejected_reviewer_launch_artifact_sha256',
        'rejectedReviewerLaunchArtifactSha256'
    ).toLowerCase();
    const invocationArtifactSha256 = getStringField(
        invocationDetails,
        'reviewer_launch_artifact_sha256',
        'reviewerLaunchArtifactSha256'
    ).toLowerCase();
    if (
        !failedArtifactSha256
        || !completedArtifactSha256
        || completedArtifactSha256 !== invocationArtifactSha256
        || !hasRecordedReviewerLaunchFailure(
            options.timelineEvents,
            failedArtifact,
            launchArtifactPath,
            failedArtifactSha256
        )
        || !findCompletedReviewerLaunchAttempt(
            options.timelineEvents,
            failedArtifact,
            launchArtifactPath,
            completedArtifactSha256
        )
    ) {
        throw new Error(
            `Accepted findings correction cannot authenticate the original completed launch for '${options.reviewType}'.`
        );
    }
    writeRestoredCompletedLaunch({
        reviewType: options.reviewType,
        launchArtifactPath,
        failedArtifact,
        failedArtifactText,
        completedArtifactSha256
    });
    return {
        rollback: () => {
            restoreReviewerLaunchArtifactTextForResultRollback(launchArtifactPath, failedArtifactText);
            if (fileSha256(launchArtifactPath)?.toLowerCase() !== failedArtifactSha256.toLowerCase()) {
                throw new Error('failed launch artifact hash was not restored');
            }
        }
    };
}
