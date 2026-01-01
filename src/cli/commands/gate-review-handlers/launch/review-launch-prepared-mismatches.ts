import { hasSameBoundPath } from '../../../../core/paths';
import { normalizePath, type ReviewDependencyTimelineEvent } from './review-launch-entrypoints';
import {
    PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE,
    PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE,
    findMatchingReviewerLaunchPreparedEvent,
    getStringField,
    isPreparedTimeFromPreparedEvent
} from './review-launch-artifact-fields';
import { getReviewerLaunchInputPinMismatches } from './review-launch-input-pin';
import type { ReviewerLaunchIdentity } from './reviewer-launch-attempt';

interface CurrentPreparedReviewerLaunch extends ReviewerLaunchIdentity {
    artifactPath: string;
    artifact: Record<string, unknown>;
    reviewerPromptSha256: string | null;
    rolePromptSha256?: string | null;
    promptTemplateSha256?: string | null;
    outputTemplateSha256?: string | null;
    evidenceManifestSha256?: string | null;
    reviewOutputPath?: string | null;
    copyPasteReviewerLaunchPrompt?: string | null;
    copyPasteReviewerLaunchPromptSha256?: string | null;
    reviewTreeStateSha256: string | null;
    launchBindingSha256: string;
    reviewerLaunchInputArtifactSha256?: string | null;
    reviewerLaunchAttemptId: string;
    recordReviewerDelegationStartedLaunchArtifactPathCommand?: string | null;
    recordReviewerDelegationStartedCopyPastePromptCommand?: string | null;
    completeReviewerLaunchLaunchArtifactPathCommand?: string | null;
    completeReviewerLaunchCopyPastePromptCommand?: string | null;
    recordReviewerLaunchFailedCommand?: string | null;
    routingEventSequence: number;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    deferPreparedLaunchEventValidationForRecovery?: boolean;
    deferReviewerLaunchInputPinValidationForRecovery?: boolean;
}

/** A field is compared only when the current launch provides its expected value. */
function getProvidedFieldMismatches<Key extends string>(
    artifact: Record<string, unknown>,
    expected: { readonly [K in Key]?: string | null },
    fields: ReadonlyArray<readonly [field: string, camelCaseField: Key]>
): string[] {
    return fields.flatMap(([field, camelCaseField]) => {
        const recordedValue = getStringField(artifact, field, camelCaseField);
        const comparedValue = field.endsWith('_sha256') ? recordedValue.toLowerCase() : recordedValue;
        return expected[camelCaseField] && comparedValue !== expected[camelCaseField] ? [`${field} mismatch`] : [];
    });
}

function getLaunchIdentityMismatches(artifact: Record<string, unknown>, identity: ReviewerLaunchIdentity): string[] {
    const mismatches: string[] = [];
    if (getStringField(artifact, 'task_id', 'taskId') !== identity.taskId) {
        mismatches.push('task_id mismatch');
    }
    if (getStringField(artifact, 'review_type', 'reviewType').toLowerCase() !== identity.reviewType) {
        mismatches.push('review_type mismatch');
    }
    if (getStringField(artifact, 'reviewer_execution_mode', 'reviewerExecutionMode') !== identity.reviewerExecutionMode) {
        mismatches.push('reviewer_execution_mode mismatch');
    }
    if (
        getStringField(artifact, 'reviewer_identity', 'reviewerIdentity', 'reviewer_session_id', 'reviewerSessionId') !== identity.reviewerIdentity
    ) {
        mismatches.push('reviewer_identity mismatch');
    }
    if (getStringField(artifact, 'review_context_sha256', 'reviewContextSha256').toLowerCase() !== identity.reviewContextSha256) {
        mismatches.push('review_context_sha256 mismatch');
    }
    if (getStringField(artifact, 'routing_event_sha256', 'routingEventSha256').toLowerCase() !== identity.routingEventSha256) {
        mismatches.push('routing_event_sha256 mismatch');
    }
    return mismatches;
}

function getReviewerInputMismatches(
    artifact: Record<string, unknown>,
    expected: Pick<CurrentPreparedReviewerLaunch,
        'reviewerPromptSha256' | 'rolePromptSha256' | 'promptTemplateSha256' | 'outputTemplateSha256' | 'evidenceManifestSha256'
        | 'reviewOutputPath' | 'copyPasteReviewerLaunchPrompt' | 'copyPasteReviewerLaunchPromptSha256' | 'reviewTreeStateSha256'>
): string[] {
    const hasOtherOutputPath = expected.reviewOutputPath
        && !hasSameBoundPath(getStringField(artifact, 'review_output_path', 'reviewOutputPath'), normalizePath(expected.reviewOutputPath));
    return [
        ...getProvidedFieldMismatches(artifact, expected, [
            ['reviewer_prompt_sha256', 'reviewerPromptSha256'],
            ['role_prompt_sha256', 'rolePromptSha256'],
            ['prompt_template_sha256', 'promptTemplateSha256'],
            ['output_template_sha256', 'outputTemplateSha256'],
            ['evidence_manifest_sha256', 'evidenceManifestSha256']
        ]),
        ...(hasOtherOutputPath ? ['review_output_path mismatch'] : []),
        ...getProvidedFieldMismatches(artifact, expected, [
            ['copy_paste_reviewer_launch_prompt', 'copyPasteReviewerLaunchPrompt'],
            ['copy_paste_reviewer_launch_prompt_sha256', 'copyPasteReviewerLaunchPromptSha256'],
            ['review_tree_state_sha256', 'reviewTreeStateSha256']
        ])
    ];
}

function findPreparedEventMismatch(
    artifact: Record<string, unknown>,
    launch: ReviewerLaunchIdentity & Pick<CurrentPreparedReviewerLaunch,
        'reviewerLaunchAttemptId' | 'launchBindingSha256' | 'routingEventSequence' | 'timelineEvents'>,
    preparedLaunchEventSha256: string
): string | null {
    const preparedEvent = findMatchingReviewerLaunchPreparedEvent(launch.timelineEvents, {
        ...launch,
        preparedLaunchEventSha256,
        minSequenceExclusive: launch.routingEventSequence
    });
    if (!preparedEvent) {
        return 'prepared_launch_event_sha256 is not current telemetry';
    }
    return isPreparedTimeFromPreparedEvent(artifact, preparedEvent) ? null : 'launch_prepared_at_utc mismatch';
}

function getPreparedStateMismatches(artifact: Record<string, unknown>, reviewerLaunchAttemptId: string): string[] {
    const mismatches: string[] = [];
    if (Number(artifact.schema_version) !== 1) {
        mismatches.push('schema_version mismatch');
    }
    if (getStringField(artifact, 'evidence_type', 'artifact_type') !== PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE) {
        mismatches.push('evidence_type mismatch');
    }
    if (getStringField(artifact, 'attestation_state', 'attestationState') !== 'prepared') {
        mismatches.push('attestation_state mismatch');
    }
    if (getStringField(artifact, 'reviewer_launch_attempt_id', 'reviewerLaunchAttemptId') !== reviewerLaunchAttemptId) {
        mismatches.push('reviewer_launch_attempt_id mismatch');
    }
    if (getStringField(artifact, 'attestation_source', 'attestationSource', 'source') !== PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE) {
        mismatches.push('attestation_source mismatch');
    }
    return mismatches;
}

export function getCurrentPreparedReviewerLaunchMismatches(options: CurrentPreparedReviewerLaunch): string[] {
    const { artifact } = options;
    const preparedLaunchEventSha256 = getStringField(
        artifact,
        'prepared_launch_event_sha256',
        'preparedLaunchEventSha256'
    ).toLowerCase();
    const mismatches = [
        ...getLaunchIdentityMismatches(artifact, options),
        ...getReviewerInputMismatches(artifact, options)
    ];
    if (getStringField(artifact, 'launch_binding_sha256', 'launchBindingSha256').toLowerCase() !== options.launchBindingSha256) {
        mismatches.push('launch_binding_sha256 mismatch');
    }
    if (!options.deferPreparedLaunchEventValidationForRecovery) {
        const preparedEventMismatch = findPreparedEventMismatch(artifact, options, preparedLaunchEventSha256);
        if (preparedEventMismatch) {
            mismatches.push(preparedEventMismatch);
        }
    }
    mismatches.push(
        ...getPreparedStateMismatches(artifact, options.reviewerLaunchAttemptId),
        ...getProvidedFieldMismatches(artifact, options, [
            ['record_reviewer_delegation_started_launch_artifact_path_command', 'recordReviewerDelegationStartedLaunchArtifactPathCommand'],
            ['record_reviewer_delegation_started_copy_paste_prompt_command', 'recordReviewerDelegationStartedCopyPastePromptCommand'],
            ['complete_reviewer_launch_launch_artifact_path_command', 'completeReviewerLaunchLaunchArtifactPathCommand'],
            ['complete_reviewer_launch_copy_paste_prompt_command', 'completeReviewerLaunchCopyPastePromptCommand'],
            ['record_reviewer_launch_failed_command', 'recordReviewerLaunchFailedCommand']
        ])
    );
    if (!preparedLaunchEventSha256 && !options.deferPreparedLaunchEventValidationForRecovery) {
        mismatches.push('prepared_launch_event_sha256 missing');
    }
    if (!options.deferReviewerLaunchInputPinValidationForRecovery) {
        mismatches.push(...getReviewerLaunchInputPinMismatches(
            artifact,
            { ...options, preparedLaunchEventSha256 },
            options.reviewerLaunchInputArtifactSha256,
            options.timelineEvents
        ));
    }
    return mismatches;
}
