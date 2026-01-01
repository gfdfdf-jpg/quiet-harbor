import { countNextStepWork } from '../../core/next-step-measurement';
import { reviewerIdentityMatchesDelegatedLaunchCycle } from '../../gate-runtime/review/reviewer-identity-contract';
import type { TaskTimelineJsonlEntry } from '../../gate-runtime/timeline/task-events-helpers';
import { routeLaunchInputPinIndices, routeQueryForEntries } from '../../gate-runtime/timeline/task-route-query';
import { isAuthenticatedReviewRestartBoundary } from '../review/review-restart-boundary';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import {
    reviewerLaunchEvidencePathsEqual,
    type PreparedReviewerLaunch
} from './next-step-reviewer-launch-evidence-prepared';
import type { LaunchedReviewLane } from './next-step-reviewer-launch-evidence-routing';
import {
    getArtifactStringField,
    isPlainRecord,
    stringSha256
} from './next-step-reviewer-launch-evidence-shared';
import { resolveReviewerLaunchArtifactPathFromTelemetry } from './next-step-reviewer-launch-evidence-telemetry';

export interface PreparedReviewerLaunchInputPin {
    path: string;
    sha256: string;
    eventSha256: string;
    eventTaskSequence: number;
}

/** How the reviewer was given its input, as the launch evidence reports it. */
export interface AttestedLaunchInput {
    launchInputArtifactPath: string | null;
    launchInputArtifactSha256: string | null;
    launchInputMode: 'copy_paste_prompt' | 'launch_artifact_path' | null;
    launchInputSha256: string | null;
}

function* nativeForwardEntryIndices(lines: readonly TaskTimelineJsonlEntry[], after: number): Iterable<number> {
    for (let index = after + 1; index < lines.length; index++) {
        countNextStepWork('visit:route_query_native_launch_scan'); yield index;
    }
}

function isLaunchInputPinOfLaunch(
    lane: LaunchedReviewLane, launch: PreparedReviewerLaunch, details: Record<string, unknown>
): boolean {
    return getArtifactStringField(details, 'task_id', 'taskId') === lane.taskId
        && getArtifactStringField(details, 'review_type', 'reviewType') === lane.reviewType
        && getArtifactStringField(details, 'reviewer_execution_mode', 'reviewerExecutionMode') === 'delegated_subagent'
        && reviewerIdentityMatchesDelegatedLaunchCycle({
            observedIdentity: getArtifactStringField(
                details,
                'reviewer_identity',
                'reviewerIdentity',
                'reviewer_session_id',
                'reviewerSessionId'
            ),
            expectedIdentity: lane.reviewerIdentity,
            taskId: lane.taskId,
            reviewType: lane.reviewType,
            plannedReviewerIdentity: lane.plannedReviewerIdentity
        })
        && getArtifactStringField(details, 'review_context_sha256', 'reviewContextSha256').toLowerCase()
            === launch.reviewContextSha256
        && getArtifactStringField(details, 'routing_event_sha256', 'routingEventSha256').toLowerCase()
            === launch.routingEventSha256
        && getArtifactStringField(details, 'launch_binding_sha256', 'launchBindingSha256').toLowerCase()
            === launch.launchBindingSha256
        && getArtifactStringField(details, 'reviewer_launch_attempt_id', 'reviewerLaunchAttemptId')
            === launch.reviewerLaunchAttemptId
        && getArtifactStringField(details, 'prepared_launch_event_sha256', 'preparedLaunchEventSha256').toLowerCase()
            === launch.preparedLaunchEventSha256;
}

/** The input REVIEWER_LAUNCH_INPUT_PINNED recorded for this attempt before any later restart of the lane. */
function findPreparedReviewerLaunchInputPin(
    lane: LaunchedReviewLane, launch: PreparedReviewerLaunch
): PreparedReviewerLaunchInputPin | null {
    const preparedInputArtifactPath = resolveReviewerLaunchArtifactPathFromTelemetry(
        lane.repoRoot,
        getArtifactStringField(
            launch.preparedDetails,
            'reviewer_launch_input_artifact_path',
            'reviewerLaunchInputArtifactPath'
        )
    );
    if (!preparedInputArtifactPath) {
        return null;
    }
    const route = routeQueryForEntries(lane.lines);
    const indices = route ? routeLaunchInputPinIndices(route, lane.taskId, lane.reviewType,
        launch.preparedLaunchEventSha256, launch.preparedEventIndex)
        : nativeForwardEntryIndices(lane.lines, launch.preparedEventIndex);
    for (const index of indices) {
        try {
            const event = lane.lines[index].record;
            if (!event) {
                continue;
            }
            if (isAuthenticatedReviewRestartBoundary(event, lane.taskId, lane.reviewType)) {
                return null;
            }
            if (String(event.event_type || '').trim() !== 'REVIEWER_LAUNCH_INPUT_PINNED') {
                continue;
            }
            const details = isPlainRecord(event.details) ? event.details : {};
            const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
            const inputArtifactPath = resolveReviewerLaunchArtifactPathFromTelemetry(
                lane.repoRoot,
                getArtifactStringField(
                    details,
                    'reviewer_launch_input_artifact_path',
                    'reviewerLaunchInputArtifactPath'
                )
            );
            const pinnedLaunchArtifactPath = resolveReviewerLaunchArtifactPathFromTelemetry(
                lane.repoRoot,
                getArtifactStringField(
                    details,
                    'reviewer_launch_artifact_path',
                    'reviewerLaunchArtifactPath'
                )
            );
            const inputArtifactSha256 = getArtifactStringField(
                details,
                'reviewer_launch_input_artifact_sha256',
                'reviewerLaunchInputArtifactSha256'
            ).toLowerCase();
            const eventSha256 = getArtifactStringField(integrity, 'event_sha256').toLowerCase();
            const eventTaskSequence = Number(integrity.task_sequence);
            if (
                !isLaunchInputPinOfLaunch(lane, launch, details)
                || !inputArtifactPath
                || !reviewerLaunchEvidencePathsEqual(inputArtifactPath, preparedInputArtifactPath)
                || !pinnedLaunchArtifactPath
                || !reviewerLaunchEvidencePathsEqual(pinnedLaunchArtifactPath, launch.artifactPath)
                || !/^[0-9a-f]{64}$/.test(inputArtifactSha256)
                || !/^[0-9a-f]{64}$/.test(eventSha256)
                || !Number.isInteger(eventTaskSequence)
                || eventTaskSequence < 1
            ) {
                continue;
            }
            return {
                path: inputArtifactPath,
                sha256: inputArtifactSha256,
                eventSha256,
                eventTaskSequence
            };
        } catch {
            // Timeline integrity is verified before prepared launch evidence is inspected.
        }
    }
    return null;
}

/** The pinned input of this attempt, or null unless the control artifact names exactly that pin. */
export function readAuthenticatedLaunchInputPin(
    lane: LaunchedReviewLane, launch: PreparedReviewerLaunch
): PreparedReviewerLaunchInputPin | null {
    const { artifact } = launch;
    const controlInputArtifactPath = resolveReviewerLaunchArtifactPathFromTelemetry(
        lane.repoRoot,
        getArtifactStringField(
            artifact,
            'reviewer_launch_input_artifact_path',
            'reviewerLaunchInputArtifactPath'
        )
    );
    const pin = findPreparedReviewerLaunchInputPin(lane, launch);
    if (!pin || !controlInputArtifactPath || !reviewerLaunchEvidencePathsEqual(controlInputArtifactPath, pin.path)) {
        return null;
    }
    const controlInputArtifactSha256 = getArtifactStringField(
        artifact,
        'reviewer_launch_input_artifact_sha256',
        'reviewerLaunchInputArtifactSha256'
    ).toLowerCase();
    const controlInputPinnedEventSha256 = getArtifactStringField(
        artifact,
        'reviewer_launch_input_pinned_event_sha256',
        'reviewerLaunchInputPinnedEventSha256'
    ).toLowerCase();
    const controlInputPinnedEventTaskSequence = Number(
        artifact.reviewer_launch_input_pinned_event_task_sequence
        ?? artifact.reviewerLaunchInputPinnedEventTaskSequence
    );
    // Lost reviewer-facing bytes do not authorize repair of launch-control authority.
    return controlInputArtifactSha256 === pin.sha256
        && controlInputPinnedEventSha256 === pin.eventSha256
        && controlInputPinnedEventTaskSequence === pin.eventTaskSequence ? pin : null;
}

/** The pinned input with its prompt digest, or null unless the control artifact carries the digest of that prompt. */
export function readPinnedLaunchInput(
    inputPath: string, launchArtifact: Record<string, unknown>
): { artifact: Record<string, unknown>; copyPastePromptSha256: string } | null {
    const artifact = safeReadJson(inputPath);
    const copyPastePrompt = artifact
        ? getArtifactStringField(
            artifact,
            'copy_paste_reviewer_launch_prompt',
            'copyPasteReviewerLaunchPrompt'
        )
        : '';
    const copyPastePromptSha256 = artifact ? readCopyPastePromptSha256(artifact) : '';
    const controlCopyPastePromptSha256 = readCopyPastePromptSha256(launchArtifact);
    return artifact
        && /^[0-9a-f]{64}$/.test(copyPastePromptSha256)
        && stringSha256(copyPastePrompt) === copyPastePromptSha256
        && controlCopyPastePromptSha256 === copyPastePromptSha256 ? { artifact, copyPastePromptSha256 } : null;
}

function readCopyPastePromptSha256(artifact: Record<string, unknown>): string {
    return getArtifactStringField(
        artifact,
        'copy_paste_reviewer_launch_prompt_sha256',
        'copyPasteReviewerLaunchPromptSha256'
    ).toLowerCase();
}

/** The input a started launch attests, or null when it is neither the pinned artifact nor its exact prompt. */
export function resolveAttestedLaunchInput(
    repoRoot: string,
    launchArtifact: Record<string, unknown>,
    pin: PreparedReviewerLaunchInputPin,
    copyPastePromptSha256: string
): AttestedLaunchInput | null {
    const launchInputMode = getArtifactStringField(
        launchArtifact,
        'launch_input_mode',
        'launchInputMode'
    ).toLowerCase();
    if (launchInputMode === 'launch_artifact_path') {
        const attestedPath = resolveReviewerLaunchArtifactPathFromTelemetry(
            repoRoot,
            getArtifactStringField(
                launchArtifact,
                'launch_input_artifact_path',
                'launchInputArtifactPath'
            )
        );
        const attestedInputSha256 = readLaunchInputSha256(launchArtifact);
        const attestedArtifactSha256 = getArtifactStringField(
            launchArtifact,
            'launch_input_artifact_sha256',
            'launchInputArtifactSha256'
        ).toLowerCase();
        return attestedPath
            && reviewerLaunchEvidencePathsEqual(attestedPath, pin.path)
            && attestedInputSha256 === pin.sha256
            && attestedArtifactSha256 === pin.sha256
            ? {
                launchInputArtifactPath: pin.path,
                launchInputArtifactSha256: pin.sha256,
                launchInputMode,
                launchInputSha256: attestedInputSha256
            }
            : null;
    }
    if (launchInputMode === 'copy_paste_prompt') {
        const attestedInputSha256 = readLaunchInputSha256(launchArtifact);
        const controlCopyPastePromptSha256 = readCopyPastePromptSha256(launchArtifact);
        return /^[0-9a-f]{64}$/.test(attestedInputSha256)
            && attestedInputSha256 === controlCopyPastePromptSha256
            && controlCopyPastePromptSha256 === copyPastePromptSha256
            ? {
                launchInputArtifactPath: null,
                launchInputArtifactSha256: null,
                launchInputMode,
                launchInputSha256: attestedInputSha256
            }
            : null;
    }
    return null;
}

function readLaunchInputSha256(launchArtifact: Record<string, unknown>): string {
    return getArtifactStringField(launchArtifact, 'launch_input_sha256', 'launchInputSha256').toLowerCase();
}
