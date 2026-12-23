import { readDependencyTimelineEvents } from '../result/review-dependency-timeline';
import { removeArtifactIfExists } from '../../shared-command-utils';
import type { SupersededReviewerLaunchArtifactSnapshot } from './review-launch-artifact-fields';
import {
    fileSha256,
    normalizePath,
    writeReviewArtifactJson
} from './review-launch-entrypoints';
import {
    buildPreparedLaunchCommandFields,
    buildPreparedReviewerLaunchCommandSet,
    buildReviewerInputFileFields,
    buildReviewerLaunchHandoff,
    buildReviewerLaunchInputArtifact,
    getReviewerInputDigests,
    type PreparedReviewerLaunchCommandSet,
    recordReviewerLaunchInputPinned,
    recordReviewerLaunchPrepared,
    type ReviewerLaunchAttempt,
    type ReviewerLaunchAttemptDependencies,
    type ReviewerLaunchEventBinding,
    type ReviewerLaunchHandoff
} from './reviewer-launch-attempt';
import { buildPreparedReviewerLaunchNextAction } from './reviewer-launch-command-templates';
import { REVIEWER_LAUNCH_LANE_RESERVATION_EVIDENCE_TYPE } from './reviewer-launch-lane-transaction';

export interface ReviewerLaunchPublicationDependencies extends ReviewerLaunchAttemptDependencies {
    assertPreparedReviewerLaunchArtifact: typeof import('../index').assertPreparedReviewerLaunchArtifact;
    buildRecordReviewInvocationCommand: typeof import('../index').buildRecordReviewInvocationCommand;
    COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE: typeof import('../index').COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE;
    PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE: typeof import('../index').PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE;
}

export interface PublishedReviewerLaunch {
    readonly handoff: ReviewerLaunchHandoff;
    readonly commands: PreparedReviewerLaunchCommandSet;
    readonly recordInvocationCommand: string;
    readonly preservePreparedFields: readonly string[];
    readonly preparedLaunchEventSha256: string;
    readonly launchArtifactSha256: string;
    readonly launchInputArtifactSha256: string;
}

function getPreservedPreparedFields(attempt: ReviewerLaunchAttempt): string[] {
    return [
        'reviewer_launch_attempt_id',
        'review_context_sha256',
        'routing_event_sha256',
        'reviewer_prompt_sha256',
        ...(attempt.inputs.handoffBindings.rolePromptSha256 ? ['role_prompt_sha256'] : []),
        'prompt_template_sha256',
        'output_template_sha256',
        'evidence_manifest_sha256',
        'copy_paste_reviewer_launch_prompt_sha256',
        'review_output_attempt_sha256',
        'review_tree_state_sha256',
        ...Object.keys(attempt.reviewExecutionBindings),
        'launch_binding_sha256',
        'prepared_launch_event_sha256',
        'prepared_launch_event_task_sequence',
        'reviewer_launch_input_artifact_sha256',
        'reviewer_launch_input_pinned_event_sha256',
        'reviewer_launch_input_pinned_event_task_sequence',
        ...Object.keys(attempt.reviewLaneArtifactEvidence)
    ];
}

function buildPreparedControlArtifact(
    attempt: ReviewerLaunchAttempt,
    handoff: ReviewerLaunchHandoff,
    details: {
        launchPreparedAtUtc: string;
        preservePreparedFields: string[];
        recordInvocationCommand: string;
        supersededLaunchArtifact: SupersededReviewerLaunchArtifactSnapshot | null;
    },
    deps: ReviewerLaunchPublicationDependencies
): Record<string, unknown> {
    const { identity, inputs, providerLaunch } = attempt;
    const handoffArtifactNames = inputs.handoffBindings.rolePromptPath
        ? 'role_prompt_path, prompt_template_path, reviewer_prompt_path, output_template_path, and evidence_manifest_path'
        : 'prompt_template_path, reviewer_prompt_path, output_template_path, and evidence_manifest_path';
    return {
        schema_version: 1,
        evidence_type: deps.PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE,
        attestation_state: 'prepared',
        task_id: identity.taskId,
        reviewer_launch_attempt_id: attempt.reviewerLaunchAttemptId,
        review_type: identity.reviewType,
        reviewer_execution_mode: identity.reviewerExecutionMode,
        reviewer_identity: identity.reviewerIdentity,
        planned_reviewer_identity: identity.reviewerIdentity,
        review_context_path: normalizePath(attempt.contextPath),
        review_context_sha256: identity.reviewContextSha256,
        routing_event_sha256: identity.routingEventSha256,
        routing_event_task_sequence: attempt.routingEventTaskSequence,
        ...buildReviewerInputFileFields(inputs),
        review_output_path: normalizePath(handoff.reviewOutputPath),
        review_output_attempt_sha256: attempt.reviewOutputAttemptSha256,
        reviewer_launch_artifact_path: normalizePath(attempt.launchArtifactPath),
        reviewer_launch_input_artifact_path: normalizePath(attempt.launchInputArtifactPath),
        copy_paste_reviewer_launch_prompt: handoff.copyPasteReviewerLaunchPrompt,
        copy_paste_reviewer_launch_prompt_sha256: handoff.copyPasteReviewerLaunchPromptSha256,
        review_tree_state_sha256: inputs.reviewTreeStateSha256 || null,
        review_tree_state: inputs.reviewTreeStateSummary,
        ...attempt.reviewExecutionBindings,
        launch_binding_sha256: attempt.launchBindingSha256,
        ...attempt.reviewLaneArtifactEvidence,
        launch_prepared_at_utc: details.launchPreparedAtUtc,
        provider: providerLaunch.provider,
        launch_tool: providerLaunch.launchTool,
        launch_instruction: providerLaunch.launchInstruction,
        fresh_context_required: true,
        isolated_context_required: true,
        local_trust_boundary: deps.LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY,
        after_launch_required_updates: {
            evidence_type: deps.COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE,
            attestation_state: 'launched',
            attestation_source: '<provider/controller source, not garda_prepare_reviewer_launch/manual/mock>',
            launch_tool: providerLaunch.launchTool,
            provider_invocation_id_or_controller_invocation_id: '<actual delegated reviewer invocation id>',
            delegation_started_at_utc: '<gate-owned UTC timestamp recorded by record-reviewer-delegation-started>',
            launched_at_utc: '<same delegation_started_at_utc value for compatibility>',
            launch_completed_at_utc: '<gate-owned ISO-8601 completion timestamp>',
            launch_input_mode: 'launch_artifact_path or copy_paste_prompt',
            launch_input_sha256: '<ReviewerLaunchInputArtifactSha256 for launch_artifact_path, or CopyPasteReviewerLaunchPromptSha256>',
            launch_input_artifact_path: '<ReviewerLaunchInputArtifactPath when launch_input_mode is launch_artifact_path>',
            launch_input_artifact_sha256: '<ReviewerLaunchInputArtifactSha256 when launch_input_mode is launch_artifact_path>',
            copy_paste_reviewer_launch_prompt_sha256: handoff.copyPasteReviewerLaunchPromptSha256,
            fresh_context: true,
            isolated_context: true,
            fork_context: false
        },
        preserve_prepared_fields: details.preservePreparedFields,
        record_invocation_command: details.recordInvocationCommand,
        attestation_source: deps.PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE,
        superseded_launch_artifact: details.supersededLaunchArtifact,
        generated_by: 'garda prepare-reviewer-launch',
        generated_at_utc: details.launchPreparedAtUtc,
        next_action: buildPreparedReviewerLaunchNextAction(handoffArtifactNames)
    };
}

function writeLaneReservation(
    attempt: ReviewerLaunchAttempt,
    laneReservationPath: string,
    reservedAtUtc: string
): void {
    const { identity } = attempt;
    writeReviewArtifactJson(laneReservationPath, {
        schema_version: 1,
        evidence_type: REVIEWER_LAUNCH_LANE_RESERVATION_EVIDENCE_TYPE,
        task_id: identity.taskId,
        review_type: identity.reviewType,
        reviewer_launch_attempt_id: attempt.reviewerLaunchAttemptId,
        reviewer_launch_artifact_path: normalizePath(attempt.launchArtifactPath),
        review_context_sha256: identity.reviewContextSha256,
        routing_event_sha256: identity.routingEventSha256,
        ...attempt.reviewExecutionBindings,
        launch_binding_sha256: attempt.launchBindingSha256,
        ...attempt.reviewLaneArtifactEvidence,
        reserved_at_utc: reservedAtUtc,
        generated_by: 'garda prepare-reviewer-launch'
    });
}

/** Write the reviewer input and pin its bytes in the timeline; an unpinned input must not stay on disk. */
async function publishPinnedLaunchInput(
    attempt: ReviewerLaunchAttempt,
    handoff: ReviewerLaunchHandoff,
    preparedEvent: ReviewerLaunchEventBinding,
    deps: ReviewerLaunchPublicationDependencies
): Promise<{ inputArtifactSha256: string; pinnedEvent: ReviewerLaunchEventBinding }> {
    const { launchInputArtifactPath } = attempt;
    writeReviewArtifactJson(
        launchInputArtifactPath,
        buildReviewerLaunchInputArtifact(attempt, handoff, preparedEvent, deps)
    );
    const inputArtifactSha256 = fileSha256(launchInputArtifactPath) || '';
    if (!inputArtifactSha256) {
        throw new Error('Reviewer launch input artifact must be hashable immediately after prepare-reviewer-launch.');
    }
    const pinnedEvent = await recordReviewerLaunchInputPinned(attempt, preparedEvent.sha256, inputArtifactSha256);
    if (!pinnedEvent) {
        removeArtifactIfExists(launchInputArtifactPath);
        throw new Error(
            `Reviewer launch preparation requires REVIEWER_LAUNCH_INPUT_PINNED telemetry for '${attempt.identity.reviewType}'. ` +
            'The immutable reviewer-facing handoff hash could not be persisted; ' +
            'the prepared control artifact was retained for a safe retry.'
        );
    }
    return { inputArtifactSha256, pinnedEvent };
}

function assertPublishedLaunchIsCurrent(
    attempt: ReviewerLaunchAttempt,
    handoff: ReviewerLaunchHandoff,
    inputArtifactSha256: string,
    timelinePath: string,
    deps: ReviewerLaunchPublicationDependencies
): void {
    deps.assertPreparedReviewerLaunchArtifact({
        artifactPath: attempt.launchArtifactPath,
        ...attempt.identity,
        ...getReviewerInputDigests(attempt.inputs),
        ...handoff,
        reviewerLaunchInputArtifactPath: attempt.launchInputArtifactPath,
        reviewerLaunchInputArtifactSha256: inputArtifactSha256,
        reviewTreeStateSha256: attempt.inputs.reviewTreeStateSha256,
        timelineEvents: readDependencyTimelineEvents(timelinePath)
    });
    if ((fileSha256(attempt.launchInputArtifactPath) || '') !== inputArtifactSha256) {
        throw new Error(
            'Reviewer launch input artifact must remain byte-for-byte identical to the immutable prepare-time handoff copy.'
        );
    }
}

/**
 * Publish a new attempt. The write order is the crash-recovery contract: the reservation and the control artifact come
 * before the prepared event, and that event comes before the pinned reviewer input.
 */
export async function publishReviewerLaunch(
    attempt: ReviewerLaunchAttempt,
    laneReservationPath: string,
    timelinePath: string,
    supersededLaunchArtifact: SupersededReviewerLaunchArtifactSnapshot | null,
    deps: ReviewerLaunchPublicationDependencies
): Promise<PublishedReviewerLaunch> {
    const { identity, launchArtifactPath } = attempt;
    const recordInvocationCommand = deps.buildRecordReviewInvocationCommand({
        repoRoot: attempt.repoRoot,
        taskId: identity.taskId,
        reviewType: identity.reviewType,
        reviewerExecutionMode: identity.reviewerExecutionMode,
        reviewerIdentity: identity.reviewerIdentity,
        reviewContextPath: attempt.contextPath,
        reviewerLaunchArtifactPath: launchArtifactPath
    });
    const handoff = buildReviewerLaunchHandoff(attempt, deps);
    const launchPreparedAtUtc = new Date().toISOString();
    const preservePreparedFields = getPreservedPreparedFields(attempt);
    const preparedArtifact = buildPreparedControlArtifact(attempt, handoff, {
        launchPreparedAtUtc,
        preservePreparedFields,
        recordInvocationCommand,
        supersededLaunchArtifact
    }, deps);
    writeLaneReservation(attempt, laneReservationPath, launchPreparedAtUtc);
    writeReviewArtifactJson(launchArtifactPath, preparedArtifact);
    const preparedEvent = await recordReviewerLaunchPrepared(
        attempt,
        launchPreparedAtUtc,
        handoff.copyPasteReviewerLaunchPromptSha256,
        deps
    );
    if (!preparedEvent) {
        throw new Error(
            `Reviewer launch preparation requires REVIEWER_LAUNCH_PREPARED telemetry for '${identity.reviewType}'. ` +
            'The lifecycle event could not be persisted; the reserved control artifact was retained for a safe retry.'
        );
    }
    const preparedArtifactWithEvent = {
        ...preparedArtifact,
        reviewer_launch_prepared_event_recorded_at_utc: launchPreparedAtUtc,
        prepared_launch_event_sha256: preparedEvent.sha256,
        prepared_launch_event_task_sequence: preparedEvent.taskSequence
    };
    writeReviewArtifactJson(launchArtifactPath, preparedArtifactWithEvent);
    const { inputArtifactSha256, pinnedEvent } = await publishPinnedLaunchInput(attempt, handoff, preparedEvent, deps);
    const preparedArtifactWithPinnedInput = {
        ...preparedArtifactWithEvent,
        reviewer_launch_input_artifact_sha256: inputArtifactSha256,
        reviewer_launch_input_pinned_event_sha256: pinnedEvent.sha256,
        reviewer_launch_input_pinned_event_task_sequence: pinnedEvent.taskSequence
    };
    writeReviewArtifactJson(launchArtifactPath, preparedArtifactWithPinnedInput);
    assertPublishedLaunchIsCurrent(attempt, handoff, inputArtifactSha256, timelinePath, deps);
    const commands = buildPreparedReviewerLaunchCommandSet(
        attempt,
        inputArtifactSha256,
        handoff.copyPasteReviewerLaunchPromptSha256
    );
    writeReviewArtifactJson(launchArtifactPath, {
        ...preparedArtifactWithPinnedInput,
        ...buildPreparedLaunchCommandFields(commands)
    });
    return {
        handoff,
        commands,
        recordInvocationCommand,
        preservePreparedFields,
        preparedLaunchEventSha256: preparedEvent.sha256,
        launchArtifactSha256: fileSha256(launchArtifactPath) || '',
        launchInputArtifactSha256: inputArtifactSha256
    };
}
