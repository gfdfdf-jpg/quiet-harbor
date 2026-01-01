import * as fs from 'node:fs';
import { hasSameBoundPath } from '../../../../core/paths';
import { normalizePath, type ReviewDependencyTimelineEvent } from './review-launch-entrypoints';
import { buildReviewerLaunchBindingSha256, stringSha256 } from './review-launch-input-attestation';
import {
    isPlannedReviewerIdentity,
    isResolvedReviewerIdentity,
    resolveLaunchBindingReviewerIdentity
} from '../../../../gate-runtime/review/reviewer-identity-contract';
import {
    PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE,
    PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE,
    findMatchingReviewerLaunchPreparedEvent,
    isPreparedTimeFromPreparedEvent,
    getStringField,
    readJsonFile
} from './review-launch-artifact-fields';
import { getReviewerLaunchInputPinMismatches } from './review-launch-input-pin';
import type { ReviewerLaunchIdentity } from './reviewer-launch-attempt';

export {
    findMatchingReviewerLaunchInputPinnedEvent,
    type ReviewerLaunchInputPinnedEventEvidence
} from './review-launch-input-pin';
export { getCurrentPreparedReviewerLaunchMismatches } from './review-launch-prepared-mismatches';

export function findRecoverableReviewerLaunchPreparedEvent(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    options: {
        artifactPath: string;
        reviewerLaunchInputArtifactPath: string;
        taskId: string;
        reviewType: string;
        reviewerExecutionMode: 'delegated_subagent';
        reviewerIdentity: string;
        reviewContextSha256: string;
        routingEventSha256: string;
        reviewerLaunchAttemptId: string;
        launchBindingSha256: string;
        reviewerPromptSha256: string;
        launchPreparedAtUtc: string;
        minSequenceExclusive: number;
    }
): ReviewDependencyTimelineEvent | null {
    for (let index = timelineEvents.length - 1; index >= 0; index -= 1) {
        const event = timelineEvents[index];
        const eventSha256 = String(event.integrity?.event_sha256 || '').trim().toLowerCase();
        const details = event.details || {};
        if (
            event.event_type !== 'REVIEWER_LAUNCH_PREPARED'
            || !/^[0-9a-f]{64}$/.test(eventSha256)
            || getStringField(details, 'task_id', 'taskId') !== options.taskId
            || getStringField(details, 'reviewer_launch_artifact_path', 'reviewerLaunchArtifactPath')
                !== normalizePath(options.artifactPath)
            || getStringField(
                details,
                'reviewer_launch_input_artifact_path',
                'reviewerLaunchInputArtifactPath'
            ) !== normalizePath(options.reviewerLaunchInputArtifactPath)
            || getStringField(details, 'reviewer_prompt_sha256', 'reviewerPromptSha256').toLowerCase()
                !== options.reviewerPromptSha256
            || getStringField(details, 'launch_prepared_at_utc', 'launchPreparedAtUtc')
                !== options.launchPreparedAtUtc
            || getStringField(details, 'attestation_source', 'attestationSource')
                !== PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE
        ) {
            continue;
        }
        const matchingEvent = findMatchingReviewerLaunchPreparedEvent(timelineEvents, {
            taskId: options.taskId,
            reviewType: options.reviewType,
            reviewerExecutionMode: options.reviewerExecutionMode,
            reviewerIdentity: options.reviewerIdentity,
            reviewContextSha256: options.reviewContextSha256,
            routingEventSha256: options.routingEventSha256,
            reviewerLaunchAttemptId: options.reviewerLaunchAttemptId,
            launchBindingSha256: options.launchBindingSha256,
            preparedLaunchEventSha256: eventSha256,
            minSequenceExclusive: options.minSequenceExclusive
        });
        if (matchingEvent === event) {
            return event;
        }
    }
    return null;
}

type PreparedReviewerLaunchArtifactOptions = Parameters<typeof assertPreparedReviewerLaunchArtifact>[0];

/** An input digest is compared only when the current review context provides it. */
export function getReviewerInputDigestViolations(
    artifact: Record<string, unknown>,
    expected: Pick<PreparedReviewerLaunchArtifactOptions,
        'reviewerPromptSha256' | 'rolePromptSha256' | 'promptTemplateSha256' | 'outputTemplateSha256' | 'evidenceManifestSha256'>
): string[] {
    const inputs = [
        ['reviewer_prompt_sha256', 'reviewerPromptSha256', 'prompt'],
        ['role_prompt_sha256', 'rolePromptSha256', 'role prompt'],
        ['prompt_template_sha256', 'promptTemplateSha256', 'prompt template'],
        ['output_template_sha256', 'outputTemplateSha256', 'output template'],
        ['evidence_manifest_sha256', 'evidenceManifestSha256', 'evidence manifest']
    ] as const;
    return inputs.flatMap(([field, camelCaseField, label]) => {
        const expectedSha256 = expected[camelCaseField];
        return expectedSha256 && getStringField(artifact, field, camelCaseField).toLowerCase() !== expectedSha256
            ? [`${field} must match the current review context ${label} artifact`]
            : [];
    });
}

function findPreparedReviewerIdentityViolation(
    artifactReviewerIdentity: string,
    plannedReviewerIdentity: string,
    options: Pick<PreparedReviewerLaunchArtifactOptions, 'reviewerIdentity' | 'resolvedReviewerIdentity'>
): string | null {
    const resolvedReviewerIdentity = String(options.resolvedReviewerIdentity || '').trim();
    if (!resolvedReviewerIdentity) {
        return artifactReviewerIdentity !== options.reviewerIdentity
            ? `reviewer_identity must be '${options.reviewerIdentity}'`
            : null;
    }
    if (!isResolvedReviewerIdentity(resolvedReviewerIdentity)) {
        return 'resolved reviewer identity must be an agent-scoped identity from the provider launch result';
    }
    if (!isPlannedReviewerIdentity(plannedReviewerIdentity)) {
        return 'planned reviewer identity must be present before resolving delegated reviewer identity';
    }
    if (artifactReviewerIdentity !== plannedReviewerIdentity && artifactReviewerIdentity !== resolvedReviewerIdentity) {
        return 'reviewer_identity must match the planned or resolved delegated reviewer identity';
    }
    return resolvedReviewerIdentity === plannedReviewerIdentity
        ? 'resolved reviewer identity must not reuse the planned pending identity'
        : null;
}

function getPreparedLaunchIdentityViolations(
    artifact: Record<string, unknown>,
    reviewerLaunchAttemptId: string,
    attestationState: string,
    reviewerIdentityViolation: string | null,
    options: PreparedReviewerLaunchArtifactOptions
): string[] {
    const violations: string[] = [];
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(reviewerLaunchAttemptId)) {
        violations.push('reviewer_launch_attempt_id must be an immutable UUID v4');
    }
    if (Number(artifact.schema_version) !== 1) {
        violations.push('schema_version must be 1');
    }
    if (getStringField(artifact, 'evidence_type', 'artifact_type') !== PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE) {
        violations.push(`evidence_type must be '${PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE}'`);
    }
    const allowedAttestationStates = options.allowedAttestationStates || ['prepared'];
    if (!allowedAttestationStates.includes(attestationState)) {
        violations.push(`attestation_state must be one of: ${allowedAttestationStates.join(', ')}`);
    }
    if (getStringField(artifact, 'task_id', 'taskId') !== options.taskId) {
        violations.push(`task_id must be '${options.taskId}'`);
    }
    if (getStringField(artifact, 'review_type', 'reviewType').toLowerCase() !== options.reviewType) {
        violations.push(`review_type must be '${options.reviewType}'`);
    }
    if (getStringField(artifact, 'reviewer_execution_mode', 'reviewerExecutionMode') !== options.reviewerExecutionMode) {
        violations.push(`reviewer_execution_mode must be '${options.reviewerExecutionMode}'`);
    }
    if (reviewerIdentityViolation) {
        violations.push(reviewerIdentityViolation);
    }
    if (getStringField(artifact, 'review_context_sha256', 'reviewContextSha256').toLowerCase() !== options.reviewContextSha256) {
        violations.push('review_context_sha256 must match the current review context');
    }
    if (getStringField(artifact, 'routing_event_sha256', 'routingEventSha256').toLowerCase() !== options.routingEventSha256) {
        violations.push('routing_event_sha256 must match the current routing event');
    }
    return violations;
}

/** The control artifact and the reviewer-facing input file must describe the same launch attempt. */
function getPreparedHandoffViolations(
    artifact: Record<string, unknown>,
    reviewerLaunchAttemptId: string,
    options: Pick<PreparedReviewerLaunchArtifactOptions,
        'reviewOutputPath' | 'reviewerLaunchInputArtifactPath' | 'reviewerLaunchInputArtifactSha256'>
): string[] {
    const violations: string[] = [];
    if (options.reviewOutputPath) {
        const actualReviewOutputPath = getStringField(artifact, 'review_output_path', 'reviewOutputPath');
        if (!hasSameBoundPath(actualReviewOutputPath, normalizePath(options.reviewOutputPath))) {
            violations.push('review_output_path must match the prepared reviewer output path');
        }
    }
    if (options.reviewerLaunchInputArtifactPath) {
        const actualInputArtifactPath = getStringField(
            artifact,
            'reviewer_launch_input_artifact_path',
            'reviewerLaunchInputArtifactPath'
        );
        if (!hasSameBoundPath(actualInputArtifactPath, normalizePath(options.reviewerLaunchInputArtifactPath))) {
            violations.push('reviewer_launch_input_artifact_path must match the immutable reviewer launch input artifact path');
        }
        if (options.reviewerLaunchInputArtifactSha256) {
            const actualInputArtifactSha256 = getStringField(
                artifact,
                'reviewer_launch_input_artifact_sha256',
                'reviewerLaunchInputArtifactSha256'
            ).toLowerCase();
            if (actualInputArtifactSha256 !== options.reviewerLaunchInputArtifactSha256.toLowerCase()) {
                violations.push('reviewer_launch_input_artifact_sha256 must match the immutable reviewer launch input artifact hash');
            }
        }
        if (fs.existsSync(options.reviewerLaunchInputArtifactPath)) {
            const launchInputArtifact = readJsonFile(
                options.reviewerLaunchInputArtifactPath,
                'Reviewer launch input artifact'
            );
            if (
                getStringField(launchInputArtifact, 'reviewer_launch_attempt_id', 'reviewerLaunchAttemptId')
                !== reviewerLaunchAttemptId
            ) {
                violations.push('reviewer launch input artifact must bind the same reviewer_launch_attempt_id');
            }
        }
    }
    return violations;
}

function getPreparedCopyPastePromptViolations(
    artifact: Record<string, unknown>,
    options: Pick<PreparedReviewerLaunchArtifactOptions, 'copyPasteReviewerLaunchPrompt' | 'copyPasteReviewerLaunchPromptSha256'>
): string[] {
    const actualPrompt = getStringField(
        artifact,
        'copy_paste_reviewer_launch_prompt',
        'copyPasteReviewerLaunchPrompt'
    );
    const actualPromptSha256 = getStringField(
        artifact,
        'copy_paste_reviewer_launch_prompt_sha256',
        'copyPasteReviewerLaunchPromptSha256'
    ).toLowerCase();
    const violations: string[] = [];
    if (options.copyPasteReviewerLaunchPrompt) {
        if (actualPrompt !== options.copyPasteReviewerLaunchPrompt) {
            violations.push('copy_paste_reviewer_launch_prompt must match the prepared reviewer launch prompt');
        }
        const expectedPromptSha256 = options.copyPasteReviewerLaunchPromptSha256
            || stringSha256(options.copyPasteReviewerLaunchPrompt);
        if (!actualPromptSha256) {
            violations.push('copy_paste_reviewer_launch_prompt_sha256 is required');
        } else if (actualPromptSha256 !== expectedPromptSha256) {
            violations.push('copy_paste_reviewer_launch_prompt_sha256 must match the prepared reviewer launch prompt');
        }
    } else if (actualPrompt && !actualPromptSha256) {
        violations.push('copy_paste_reviewer_launch_prompt_sha256 is required when copy_paste_reviewer_launch_prompt is present');
    } else if (actualPrompt && actualPromptSha256 !== stringSha256(actualPrompt)) {
        violations.push('copy_paste_reviewer_launch_prompt_sha256 must match copy_paste_reviewer_launch_prompt');
    }
    return violations;
}

function getPreparedLaunchEvidenceViolations(
    artifact: Record<string, unknown>,
    reviewerLaunchAttemptId: string,
    attestationState: string,
    expectedLaunchBindingSha256: string,
    options: Pick<PreparedReviewerLaunchArtifactOptions, 'reviewTreeStateSha256' | 'timelineEvents'>
): string[] {
    const launchBindingSha256 = getStringField(artifact, 'launch_binding_sha256', 'launchBindingSha256').toLowerCase();
    const violations: string[] = [];
    if (options.reviewTreeStateSha256) {
        const actualTreeStateSha256 = getStringField(
            artifact,
            'review_tree_state_sha256',
            'reviewTreeStateSha256'
        ).toLowerCase();
        if (actualTreeStateSha256 !== options.reviewTreeStateSha256) {
            violations.push('review_tree_state_sha256 must match the current review context tree_state');
        }
    }
    const attestationSource = getStringField(artifact, 'attestation_source', 'attestationSource', 'source');
    if (attestationState === 'prepared' && attestationSource !== PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE) {
        violations.push(`attestation_source must be '${PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE}'`);
    } else if (attestationState === 'delegation_started' && !attestationSource) {
        violations.push('attestation_source is required for delegation_started launch artifact');
    }
    if (!launchBindingSha256) {
        violations.push('launch_binding_sha256 is required');
    } else if (expectedLaunchBindingSha256 && launchBindingSha256 !== expectedLaunchBindingSha256) {
        violations.push('launch_binding_sha256 must match the current prepared launch binding');
    }
    const preparedLaunchEventSha256 = getStringField(artifact, 'prepared_launch_event_sha256', 'preparedLaunchEventSha256').toLowerCase();
    if (!preparedLaunchEventSha256) {
        violations.push('prepared_launch_event_sha256 is required');
    } else {
        const preparedEvent = options.timelineEvents.find((event) => event.event_type === 'REVIEWER_LAUNCH_PREPARED'
            && String(event.integrity?.event_sha256 || '').toLowerCase() === preparedLaunchEventSha256
            && getStringField(event.details || {}, 'reviewer_launch_attempt_id', 'reviewerLaunchAttemptId').toLowerCase()
                === reviewerLaunchAttemptId.toLowerCase());
        if (!preparedEvent || !isPreparedTimeFromPreparedEvent(artifact, preparedEvent)) {
            violations.push('launch_prepared_at_utc must match the REVIEWER_LAUNCH_PREPARED telemetry');
        }
    }
    return violations;
}

/** The binding the launch was prepared with, still under its planned reviewer identity; empty without a current prompt. */
function resolveExpectedLaunchBindingSha256(
    artifactReviewerIdentity: string,
    plannedReviewerIdentity: string,
    options: ReviewerLaunchIdentity & Pick<PreparedReviewerLaunchArtifactOptions, 'reviewerPromptSha256'>
): string {
    return options.reviewerPromptSha256
        ? buildReviewerLaunchBindingSha256({
            taskId: options.taskId,
            reviewType: options.reviewType,
            reviewerExecutionMode: options.reviewerExecutionMode,
            reviewerIdentity: resolveLaunchBindingReviewerIdentity({
                taskId: options.taskId,
                reviewType: options.reviewType,
                artifactReviewerIdentity,
                plannedReviewerIdentity
            }),
            reviewContextSha256: options.reviewContextSha256,
            routingEventSha256: options.routingEventSha256,
            reviewerPromptSha256: options.reviewerPromptSha256
        })
        : '';
}

export function assertPreparedReviewerLaunchArtifact(options: ReviewerLaunchIdentity & {
    artifactPath: string;
    recoveryArtifact?: Record<string, unknown>;
    reviewerPromptSha256?: string | null;
    rolePromptSha256?: string | null;
    promptTemplateSha256?: string | null;
    outputTemplateSha256?: string | null;
    evidenceManifestSha256?: string | null;
    reviewOutputPath?: string | null;
    reviewerLaunchInputArtifactPath?: string | null;
    reviewerLaunchInputArtifactSha256?: string | null;
    copyPasteReviewerLaunchPrompt?: string | null;
    copyPasteReviewerLaunchPromptSha256?: string | null;
    reviewTreeStateSha256?: string | null;
    allowedAttestationStates?: readonly string[];
    resolvedReviewerIdentity?: string | null;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
}): void {
    const artifact = options.recoveryArtifact ?? readJsonFile(options.artifactPath, 'Prepared reviewer launch artifact');
    const artifactReviewerIdentity = getStringField(
        artifact,
        'reviewer_identity',
        'reviewerIdentity',
        'reviewer_session_id',
        'reviewerSessionId'
    );
    const plannedReviewerIdentity = getStringField(
        artifact,
        'planned_reviewer_identity',
        'plannedReviewerIdentity'
    ) || artifactReviewerIdentity;
    const reviewerLaunchAttemptId = getStringField(
        artifact,
        'reviewer_launch_attempt_id',
        'reviewerLaunchAttemptId'
    );
    const attestationState = getStringField(artifact, 'attestation_state', 'attestationState');
    const violations = [
        ...getPreparedLaunchIdentityViolations(
            artifact,
            reviewerLaunchAttemptId,
            attestationState,
            findPreparedReviewerIdentityViolation(artifactReviewerIdentity, plannedReviewerIdentity, options),
            options
        ),
        ...getReviewerInputDigestViolations(artifact, options),
        ...getPreparedHandoffViolations(artifact, reviewerLaunchAttemptId, options),
        ...getPreparedCopyPastePromptViolations(artifact, options),
        ...getPreparedLaunchEvidenceViolations(
            artifact,
            reviewerLaunchAttemptId,
            attestationState,
            resolveExpectedLaunchBindingSha256(artifactReviewerIdentity, plannedReviewerIdentity, options),
            options
        ),
        ...getReviewerLaunchInputPinMismatches(artifact, {
            ...options,
            launchBindingSha256: getStringField(artifact, 'launch_binding_sha256', 'launchBindingSha256').toLowerCase(),
            reviewerLaunchAttemptId,
            preparedLaunchEventSha256: getStringField(
                artifact, 'prepared_launch_event_sha256', 'preparedLaunchEventSha256'
            ).toLowerCase()
        }, options.reviewerLaunchInputArtifactSha256, options.timelineEvents)
    ];
    if (violations.length > 0) {
        throw new Error(
            'Prepared reviewer launch artifact failed validation:\n' +
            violations.map((violation) => `- ${violation}`).join('\n')
        );
    }
}
