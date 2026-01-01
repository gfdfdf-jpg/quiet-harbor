import * as fs from 'node:fs';
import { hasSameBoundPath } from '../../../../core/paths';
import {
    fileSha256,
    normalizePath,
    type ReviewDependencyTimelineEvent
} from './review-launch-entrypoints';
import { getStringField } from './review-launch-artifact-fields';
import { resolveReviewerLaunchInputArtifactPath } from './review-launch-input-attestation';
import type { ReviewerLaunchIdentity } from './reviewer-launch-attempt';

export interface ReviewerLaunchInputPinnedEventEvidence {
    eventSha256: string;
    eventTaskSequence: number;
    inputArtifactSha256: string;
}

/** The prepared launch that a pin of its reviewer-facing input must name. */
interface PreparedLaunchReference extends ReviewerLaunchIdentity {
    artifactPath: string;
    launchBindingSha256: string;
    reviewerLaunchAttemptId: string;
    preparedLaunchEventSha256: string;
}

function isPinOfPreparedLaunch(details: Record<string, unknown>, launch: PreparedLaunchReference): boolean {
    return getStringField(details, 'task_id', 'taskId') === launch.taskId
        && getStringField(details, 'review_type', 'reviewType').toLowerCase() === launch.reviewType
        && getStringField(details, 'reviewer_execution_mode', 'reviewerExecutionMode') === launch.reviewerExecutionMode
        && getStringField(
            details,
            'reviewer_identity',
            'reviewerIdentity',
            'reviewer_session_id',
            'reviewerSessionId'
        ) === launch.reviewerIdentity
        && getStringField(details, 'review_context_sha256', 'reviewContextSha256').toLowerCase()
            === launch.reviewContextSha256
        && getStringField(details, 'routing_event_sha256', 'routingEventSha256').toLowerCase()
            === launch.routingEventSha256
        && getStringField(details, 'launch_binding_sha256', 'launchBindingSha256').toLowerCase()
            === launch.launchBindingSha256
        && getStringField(details, 'reviewer_launch_attempt_id', 'reviewerLaunchAttemptId')
            === launch.reviewerLaunchAttemptId
        && getStringField(details, 'prepared_launch_event_sha256', 'preparedLaunchEventSha256').toLowerCase()
            === launch.preparedLaunchEventSha256
        && hasSameBoundPath(
            getStringField(details, 'reviewer_launch_artifact_path', 'reviewerLaunchArtifactPath'),
            normalizePath(launch.artifactPath)
        );
}

export function findMatchingReviewerLaunchInputPinnedEvent(options: PreparedLaunchReference & {
    reviewerLaunchInputArtifactPath: string;
    reviewerLaunchInputArtifactSha256: string;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    pinnedEventSha256?: string | null;
    pinnedEventTaskSequence?: number | null;
}): ReviewerLaunchInputPinnedEventEvidence | null {
    const inputArtifactPath = normalizePath(options.reviewerLaunchInputArtifactPath);
    const inputArtifactSha256 = options.reviewerLaunchInputArtifactSha256.trim().toLowerCase();
    const expectedPinnedEventSha256 = String(options.pinnedEventSha256 || '').trim().toLowerCase();
    const expectedPinnedEventTaskSequence = Number(options.pinnedEventTaskSequence);
    if (
        !/^[0-9a-f]{64}$/.test(inputArtifactSha256)
        || (expectedPinnedEventSha256 && !/^[0-9a-f]{64}$/.test(expectedPinnedEventSha256))
        || (
            options.pinnedEventTaskSequence != null
            && (!Number.isInteger(expectedPinnedEventTaskSequence) || expectedPinnedEventTaskSequence < 1)
        )
    ) {
        return null;
    }
    for (const event of options.timelineEvents) {
        if (event.event_type !== 'REVIEWER_LAUNCH_INPUT_PINNED' || !event.integrity) {
            continue;
        }
        const eventSha256 = String(event.integrity.event_sha256 || '').trim().toLowerCase();
        const eventTaskSequence = Number(event.integrity.task_sequence);
        const details = event.details || {};
        if (
            (!expectedPinnedEventSha256 || eventSha256 === expectedPinnedEventSha256)
            && (options.pinnedEventTaskSequence == null || eventTaskSequence === expectedPinnedEventTaskSequence)
            && isPinOfPreparedLaunch(details, options)
            && hasSameBoundPath(
                getStringField(details, 'reviewer_launch_input_artifact_path', 'reviewerLaunchInputArtifactPath'),
                inputArtifactPath
            )
            && getStringField(
                details,
                'reviewer_launch_input_artifact_sha256',
                'reviewerLaunchInputArtifactSha256'
            ).toLowerCase() === inputArtifactSha256
        ) {
            return { eventSha256, eventTaskSequence, inputArtifactSha256 };
        }
    }
    return null;
}

/** The input file must still hold the bytes pinned in the control artifact and expected by the current handoff. */
function findPinnedInputFileMismatch(
    artifact: Record<string, unknown>,
    inputArtifactPath: string,
    pinnedInputArtifactSha256: string,
    currentInputArtifactSha256: string | null | undefined
): string | null {
    const recordedInputArtifactPath = getStringField(
        artifact,
        'reviewer_launch_input_artifact_path',
        'reviewerLaunchInputArtifactPath'
    );
    if (!hasSameBoundPath(recordedInputArtifactPath, normalizePath(inputArtifactPath))) {
        return 'reviewer_launch_input_artifact_path mismatch';
    }
    if (!fs.existsSync(inputArtifactPath) || !fs.statSync(inputArtifactPath).isFile()) {
        return 'reviewer launch input artifact missing';
    }
    const inputArtifactSha256 = fileSha256(inputArtifactPath) || '';
    if (!inputArtifactSha256) {
        return 'reviewer launch input artifact could not be hashed';
    }
    if (!/^[0-9a-f]{64}$/.test(pinnedInputArtifactSha256)) {
        return 'reviewer_launch_input_artifact_sha256 missing';
    }
    if (inputArtifactSha256 !== pinnedInputArtifactSha256) {
        return 'reviewer launch input artifact sha256 mismatch';
    }
    const expectedInputArtifactSha256 = String(currentInputArtifactSha256 || '').trim().toLowerCase();
    return expectedInputArtifactSha256 && pinnedInputArtifactSha256 !== expectedInputArtifactSha256
        ? 'reviewer_launch_input_artifact_sha256 does not match current reviewer-facing handoff content'
        : null;
}

function findInputPinEventMismatch(
    artifact: Record<string, unknown>,
    launch: PreparedLaunchReference,
    inputArtifactPath: string,
    pinnedInputArtifactSha256: string,
    timelineEvents: readonly ReviewDependencyTimelineEvent[]
): string | null {
    const pinnedEventSha256 = getStringField(
        artifact,
        'reviewer_launch_input_pinned_event_sha256',
        'reviewerLaunchInputPinnedEventSha256'
    ).toLowerCase();
    const pinnedEventTaskSequence = Number(
        artifact.reviewer_launch_input_pinned_event_task_sequence
        ?? artifact.reviewerLaunchInputPinnedEventTaskSequence
    );
    if (!/^[0-9a-f]{64}$/.test(pinnedEventSha256)) {
        return 'reviewer_launch_input_pinned_event_sha256 missing';
    }
    if (!Number.isInteger(pinnedEventTaskSequence) || pinnedEventTaskSequence < 1) {
        return 'reviewer_launch_input_pinned_event_task_sequence missing';
    }
    return findMatchingReviewerLaunchInputPinnedEvent({
        ...launch,
        reviewerLaunchInputArtifactPath: inputArtifactPath,
        reviewerLaunchInputArtifactSha256: pinnedInputArtifactSha256,
        timelineEvents,
        pinnedEventSha256,
        pinnedEventTaskSequence
    })
        ? null
        : 'reviewer launch input pin telemetry mismatch';
}

/** Mismatches of the pinned input file first, then of the REVIEWER_LAUNCH_INPUT_PINNED event the artifact names. */
export function getReviewerLaunchInputPinMismatches(
    artifact: Record<string, unknown>,
    launch: PreparedLaunchReference,
    currentInputArtifactSha256: string | null | undefined,
    timelineEvents: readonly ReviewDependencyTimelineEvent[]
): string[] {
    const inputArtifactPath = resolveReviewerLaunchInputArtifactPath(launch.artifactPath);
    const pinnedInputArtifactSha256 = getStringField(
        artifact,
        'reviewer_launch_input_artifact_sha256',
        'reviewerLaunchInputArtifactSha256'
    ).toLowerCase();
    return [
        findPinnedInputFileMismatch(artifact, inputArtifactPath, pinnedInputArtifactSha256, currentInputArtifactSha256),
        findInputPinEventMismatch(artifact, launch, inputArtifactPath, pinnedInputArtifactSha256, timelineEvents)
    ].filter((mismatch) => mismatch !== null);
}
