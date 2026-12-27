import * as fs from 'node:fs';
import {
    fileSha256,
    gateHelpers,
    normalizePath,
    type ReviewDependencyTimelineEvent
} from './review-launch-entrypoints';
import { LOST_LAUNCH_CONTROL_RECOVERY } from '../../../../gates/review/review-artifact-recovery';
import { isTaskOwnedReviewTempPath } from '../../../gate-cli/gates-artifacts';
import {
    resolveLaunchBindingReviewerIdentity
} from '../../../../gate-runtime/review/reviewer-identity-contract';
import { buildReviewerLaunchBindingSha256 } from './review-launch-input-attestation';
import {
    COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE,
    PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE,
    buildReviewerLaunchCompletionHint,
    getStringField,
    isForbiddenReviewerLaunchAttestationSource,
    isValidUtcIso8601Timestamp,
    readJsonFile,
    type ReviewerLaunchArtifactValidationResult
} from './review-launch-artifact-fields';
import {
    getLaunchInputFidelityViolations,
    readLaunchInputFields,
    resolveReviewerInputArtifactPath,
    type LaunchInputFields
} from './review-launch-input-fidelity';
import {
    findMatchingReviewerLaunchInputPinnedEvent,
    getReviewerInputDigestViolations
} from './review-launch-prepared-artifact';
import {
    findMatchingReviewerDelegationStartedEvent,
    findMatchingReviewerLaunchCompletedEvent,
    findMatchingReviewerLaunchPreparedEvent,
    isPreparedTimeFromPreparedEvent
} from './review-launch-artifact-fields';
import type { ReviewerLaunchBinding } from './reviewer-launch-attempt';

export function isCurrentCompletedReviewerLaunchArtifact(options: {
    repoRoot: string;
    artifactPath: string;
    taskId: string;
    reviewType: string;
    reviewerExecutionMode: 'delegated_subagent';
    reviewerIdentity: string;
    reviewContextSha256: string;
    routingEventSha256: string;
    reviewerPromptSha256: string | null;
    rolePromptSha256?: string | null;
    promptTemplateSha256?: string | null;
    outputTemplateSha256?: string | null;
    evidenceManifestSha256?: string | null;
    reviewTreeStateSha256: string | null;
    routingEventSequence: number;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
}): boolean {
    try {
        validateReviewerLaunchArtifact({
            repoRoot: options.repoRoot,
            taskId: options.taskId,
            reviewType: options.reviewType,
            reviewerExecutionMode: options.reviewerExecutionMode,
            reviewerIdentity: options.reviewerIdentity,
            reviewContextSha256: options.reviewContextSha256,
            routingEventSha256: options.routingEventSha256,
            reviewerPromptSha256: options.reviewerPromptSha256,
            rolePromptSha256: options.rolePromptSha256,
            promptTemplateSha256: options.promptTemplateSha256,
            outputTemplateSha256: options.outputTemplateSha256,
            evidenceManifestSha256: options.evidenceManifestSha256,
            reviewTreeStateSha256: options.reviewTreeStateSha256,
            routingEventSequence: options.routingEventSequence,
            timelineEvents: options.timelineEvents,
            artifactPathValue: options.artifactPath
        });
        return true;
    } catch {
        return false;
    }
}

type ReviewerLaunchArtifactValidationOptions = Parameters<typeof validateReviewerLaunchArtifact>[0];

function resolveTaskOwnedLaunchArtifactPath(
    { repoRoot, taskId, artifactPathValue }: Pick<ReviewerLaunchArtifactValidationOptions, 'repoRoot' | 'taskId' | 'artifactPathValue'>
): string {
    const rawArtifactPath = String(artifactPathValue || '').trim();
    if (!rawArtifactPath) {
        throw new Error('ReviewerLaunchArtifactPath is required.');
    }
    const artifactPath = gateHelpers.resolvePathInsideRepo(rawArtifactPath, repoRoot, { allowMissing: true });
    if (!artifactPath || !fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        throw new Error(`Reviewer launch artifact not found: ${normalizePath(rawArtifactPath)}. ${LOST_LAUNCH_CONTROL_RECOVERY}`);
    }
    if (!isTaskOwnedReviewTempPath(repoRoot, taskId, artifactPath)) {
        throw new Error(
            `ReviewerLaunchArtifactPath must be task-owned under reviewer scratch storage for '${taskId}'. ` +
            `Got ${normalizePath(artifactPath)}.`
        );
    }
    return artifactPath;
}

function readCompletedLaunchFields(artifact: Record<string, unknown>) {
    return {
        evidenceType: String(artifact.evidence_type || artifact.artifact_type || '').trim(),
        attestationState: getStringField(artifact, 'attestation_state', 'attestationState'),
        reviewerIdentity: String(
            artifact.reviewer_identity || artifact.reviewerIdentity || artifact.reviewer_session_id || artifact.reviewerSessionId || ''
        ).trim(),
        reviewerLaunchAttemptId: getStringField(
            artifact,
            'reviewer_launch_attempt_id',
            'reviewerLaunchAttemptId'
        ).toLowerCase(),
        attestationSource: String(
            artifact.attestation_source || artifact.attestationSource || artifact.source || ''
        ).trim().toLowerCase(),
        launchTool: String(artifact.launch_tool || artifact.launchTool || '').trim(),
        providerInvocationId: getStringField(
            artifact,
            'provider_invocation_id',
            'providerInvocationId',
            'controller_invocation_id',
            'controllerInvocationId'
        ),
        launchPreparedAtUtc: getStringField(artifact, 'launch_prepared_at_utc', 'launchPreparedAtUtc') || null,
        delegationStartedAtUtc: getStringField(
            artifact,
            'delegation_started_at_utc',
            'delegationStartedAtUtc'
        ) || null,
        launchedAtUtc: getStringField(artifact, 'launched_at_utc', 'launchedAtUtc'),
        launchCompletedAtUtc: getStringField(artifact, 'launch_completed_at_utc', 'launchCompletedAtUtc') || null,
        launchBindingSha256: getStringField(artifact, 'launch_binding_sha256', 'launchBindingSha256').toLowerCase(),
        preparedLaunchEventSha256: getStringField(
            artifact,
            'prepared_launch_event_sha256',
            'preparedLaunchEventSha256'
        ).toLowerCase()
    };
}

type CompletedLaunchFields = ReturnType<typeof readCompletedLaunchFields>;

/** The binding this launch must have been prepared with; a pending reviewer identity stays part of it. */
function resolveExpectedLaunchBinding(
    artifact: Record<string, unknown>,
    launch: CompletedLaunchFields,
    options: ReviewerLaunchArtifactValidationOptions
): ReviewerLaunchBinding {
    const identity = {
        taskId: options.taskId,
        reviewType: options.reviewType,
        reviewerExecutionMode: options.reviewerExecutionMode,
        reviewerIdentity: resolveLaunchBindingReviewerIdentity({
            taskId: options.taskId,
            reviewType: options.reviewType,
            artifactReviewerIdentity: launch.reviewerIdentity,
            plannedReviewerIdentity: getStringField(
                artifact,
                'planned_reviewer_identity',
                'plannedReviewerIdentity'
            )
        }),
        reviewContextSha256: options.reviewContextSha256,
        routingEventSha256: options.routingEventSha256
    };
    return {
        identity,
        launchBindingSha256: buildReviewerLaunchBindingSha256({
            ...identity,
            reviewerPromptSha256: options.reviewerPromptSha256
                || getStringField(artifact, 'reviewer_prompt_sha256', 'reviewerPromptSha256').toLowerCase()
                || null
        }),
        routingEventSequence: options.routingEventSequence
    };
}

function getLaunchIdentityViolations(
    artifact: Record<string, unknown>,
    { evidenceType, attestationState, reviewerIdentity, reviewerLaunchAttemptId }: CompletedLaunchFields,
    options: ReviewerLaunchArtifactValidationOptions
): string[] {
    const reviewType = String(artifact.review_type || artifact.reviewType || '').trim().toLowerCase();
    const taskId = String(artifact.task_id || artifact.taskId || '').trim();
    const reviewerExecutionMode = String(
        artifact.reviewer_execution_mode || artifact.reviewerExecutionMode || ''
    ).trim();
    const reviewContextSha256 = String(
        artifact.review_context_sha256 || artifact.reviewContextSha256 || ''
    ).trim().toLowerCase();
    const routingEventSha256 = String(
        artifact.routing_event_sha256 || artifact.routingEventSha256 || ''
    ).trim().toLowerCase();
    const violations: string[] = [];
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(reviewerLaunchAttemptId)) {
        violations.push('reviewer_launch_attempt_id must be an immutable UUID v4');
    }
    if (Number(artifact.schema_version) !== 1) {
        violations.push('schema_version must be 1');
    }
    if (evidenceType === PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE || attestationState === 'prepared') {
        violations.push(
            'prepared reviewer launch metadata cannot satisfy REVIEWER_INVOCATION_ATTESTED; ' +
            'launch a real delegated reviewer and persist provider/controller invocation evidence first'
        );
    }
    if (evidenceType !== COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE) {
        violations.push(`evidence_type must be '${COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE}'`);
    }
    if (attestationState !== 'launched') {
        violations.push("attestation_state must be 'launched'");
    }
    if (taskId !== options.taskId) {
        violations.push(`task_id must be '${options.taskId}'`);
    }
    if (reviewType !== options.reviewType) {
        violations.push(`review_type must be '${options.reviewType}'`);
    }
    if (reviewerExecutionMode !== options.reviewerExecutionMode) {
        violations.push(`reviewer_execution_mode must be '${options.reviewerExecutionMode}'`);
    }
    if (reviewerIdentity !== options.reviewerIdentity) {
        violations.push(`reviewer_identity must be '${options.reviewerIdentity}'`);
    }
    if (reviewContextSha256 !== options.reviewContextSha256) {
        violations.push('review_context_sha256 must match the current review context');
    }
    if (routingEventSha256 !== options.routingEventSha256) {
        violations.push('routing_event_sha256 must match the current routing event');
    }
    return violations;
}

function getLaunchBindingViolations(
    artifact: Record<string, unknown>,
    { reviewerLaunchAttemptId, launchBindingSha256, preparedLaunchEventSha256 }: CompletedLaunchFields,
    expected: ReviewerLaunchBinding,
    options: Pick<ReviewerLaunchArtifactValidationOptions, 'reviewTreeStateSha256' | 'timelineEvents'>
): string[] {
    const reviewTreeStateSha256 = getStringField(
        artifact,
        'review_tree_state_sha256',
        'reviewTreeStateSha256'
    ).toLowerCase();
    const violations: string[] = [];
    if (options.reviewTreeStateSha256 && reviewTreeStateSha256 !== options.reviewTreeStateSha256) {
        violations.push('review_tree_state_sha256 must match the current review context tree_state');
    }
    if (!launchBindingSha256) {
        violations.push('launch_binding_sha256 is required');
    } else if (launchBindingSha256 !== expected.launchBindingSha256) {
        violations.push('launch_binding_sha256 must match the current prepared launch binding');
    }
    if (!preparedLaunchEventSha256) {
        violations.push('prepared_launch_event_sha256 is required');
    } else if (!/^[0-9a-f]{64}$/.test(preparedLaunchEventSha256)) {
        violations.push('prepared_launch_event_sha256 must be a lowercase sha256 hex digest');
    } else {
        const preparedEvent = findMatchingReviewerLaunchPreparedEvent(options.timelineEvents, {
            ...expected.identity,
            reviewerLaunchAttemptId,
            launchBindingSha256: expected.launchBindingSha256,
            preparedLaunchEventSha256,
            minSequenceExclusive: expected.routingEventSequence
        });
        if (!preparedEvent) {
            violations.push('prepared_launch_event_sha256 must reference current REVIEWER_LAUNCH_PREPARED telemetry');
        } else if (!isPreparedTimeFromPreparedEvent(artifact, preparedEvent)) {
            violations.push('launch_prepared_at_utc must match the REVIEWER_LAUNCH_PREPARED telemetry');
        }
    }
    return violations;
}

function findLaunchInputPinViolation(
    repoRoot: string,
    artifactPath: string,
    artifact: Record<string, unknown>,
    launch: CompletedLaunchFields,
    launchInput: LaunchInputFields,
    expected: ReviewerLaunchBinding,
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
    const reviewerLaunchInputArtifactPath = resolveReviewerInputArtifactPath(repoRoot, launchInput);
    if (!reviewerLaunchInputArtifactPath) {
        return 'reviewer_launch_input_artifact_path is required for immutable input pin validation';
    }
    if (!/^[0-9a-f]{64}$/.test(launchInput.reviewerInputArtifactSha256)) {
        return 'reviewer_launch_input_artifact_sha256 must be a lowercase sha256 hex digest';
    }
    if (
        !/^[0-9a-f]{64}$/.test(pinnedEventSha256)
        || !Number.isInteger(pinnedEventTaskSequence)
        || pinnedEventTaskSequence < 1
    ) {
        return 'reviewer launch input pin event binding is required';
    }
    return findMatchingReviewerLaunchInputPinnedEvent({
        ...expected.identity,
        artifactPath,
        launchBindingSha256: expected.launchBindingSha256,
        reviewerLaunchAttemptId: launch.reviewerLaunchAttemptId,
        preparedLaunchEventSha256: launch.preparedLaunchEventSha256,
        reviewerLaunchInputArtifactPath,
        reviewerLaunchInputArtifactSha256: launchInput.reviewerInputArtifactSha256,
        timelineEvents,
        pinnedEventSha256,
        pinnedEventTaskSequence
    })
        ? null
        : 'reviewer launch input pin must reference current REVIEWER_LAUNCH_INPUT_PINNED telemetry';
}

function getReviewerInvocationViolations(
    artifact: Record<string, unknown>,
    { attestationSource, launchTool, providerInvocationId }: CompletedLaunchFields
): string[] {
    const freshContext = artifact.fresh_context === true
        || artifact.freshContext === true
        || artifact.isolated_context === true
        || artifact.isolatedContext === true
        || artifact.fork_context === false
        || artifact.forkContext === false;
    const violations: string[] = [];
    if (!freshContext) {
        violations.push('fresh_context, isolated_context, or fork_context=false must attest clean reviewer context');
    }
    if (!attestationSource) {
        violations.push('attestation_source is required');
    } else if (isForbiddenReviewerLaunchAttestationSource(attestationSource)) {
        violations.push('attestation_source must be provider/controller-owned completed launch evidence');
    }
    if (!launchTool) {
        violations.push('launch_tool is required');
    }
    if (!providerInvocationId) {
        violations.push('provider_invocation_id or controller_invocation_id is required');
    }
    return violations;
}

function getDelegationStartViolations(
    { delegationStartedAtUtc, launchedAtUtc, ...launch }: CompletedLaunchFields,
    expected: ReviewerLaunchBinding,
    timelineEvents: readonly ReviewDependencyTimelineEvent[]
): string[] {
    const violations: string[] = [];
    if (!delegationStartedAtUtc) {
        violations.push('delegation_started_at_utc is required');
    } else if (!isValidUtcIso8601Timestamp(delegationStartedAtUtc)) {
        violations.push('delegation_started_at_utc must be a valid UTC ISO-8601 timestamp');
    }
    if (!launchedAtUtc) {
        violations.push('launched_at_utc is required');
    } else if (!isValidUtcIso8601Timestamp(launchedAtUtc)) {
        violations.push('launched_at_utc must be a valid UTC ISO-8601 timestamp');
    } else if (delegationStartedAtUtc && launchedAtUtc !== delegationStartedAtUtc) {
        violations.push('launched_at_utc must match delegation_started_at_utc for compatibility');
    }
    if (
        delegationStartedAtUtc
        && isValidUtcIso8601Timestamp(delegationStartedAtUtc)
        && launch.providerInvocationId
        && /^[0-9a-f]{64}$/.test(launch.preparedLaunchEventSha256)
        && /^[0-9a-f]{64}$/.test(launch.launchBindingSha256)
        && !findMatchingReviewerDelegationStartedEvent(timelineEvents, {
            ...expected.identity,
            reviewerLaunchAttemptId: launch.reviewerLaunchAttemptId,
            launchBindingSha256: expected.launchBindingSha256,
            preparedLaunchEventSha256: launch.preparedLaunchEventSha256,
            providerInvocationId: launch.providerInvocationId,
            delegationStartedAtUtc,
            minSequenceExclusive: expected.routingEventSequence
        })
    ) {
        violations.push('delegation_started_at_utc must reference current REVIEWER_DELEGATION_STARTED telemetry');
    }
    return violations;
}

function getLaunchCompletionViolations(
    { launchPreparedAtUtc, delegationStartedAtUtc, launchCompletedAtUtc, providerInvocationId, ...launch }: CompletedLaunchFields,
    reviewerLaunchArtifactSha256: string,
    expected: ReviewerLaunchBinding,
    options: Pick<ReviewerLaunchArtifactValidationOptions, 'allowMissingCompletedEventForRecovery' | 'timelineEvents'>
): string[] {
    const violations: string[] = [];
    if (launchPreparedAtUtc && !isValidUtcIso8601Timestamp(launchPreparedAtUtc)) {
        violations.push('launch_prepared_at_utc must be a valid UTC ISO-8601 timestamp');
    }
    if (launchCompletedAtUtc && !isValidUtcIso8601Timestamp(launchCompletedAtUtc)) {
        violations.push('launch_completed_at_utc must be a valid UTC ISO-8601 timestamp');
    }
    if (!launchCompletedAtUtc) {
        violations.push('launch_completed_at_utc is required');
    } else if (
        isValidUtcIso8601Timestamp(launchCompletedAtUtc)
        && delegationStartedAtUtc
        && isValidUtcIso8601Timestamp(delegationStartedAtUtc)
        && providerInvocationId
        && reviewerLaunchArtifactSha256
        && options.allowMissingCompletedEventForRecovery !== true
        && !findMatchingReviewerLaunchCompletedEvent(options.timelineEvents, {
            ...expected.identity,
            reviewerLaunchAttemptId: launch.reviewerLaunchAttemptId,
            reviewerLaunchArtifactSha256,
            providerInvocationId,
            delegationStartedAtUtc,
            launchCompletedAtUtc,
            minSequenceExclusive: expected.routingEventSequence
        })
    ) {
        violations.push('launch_completed_at_utc must reference current REVIEWER_LAUNCH_COMPLETED telemetry');
    }
    return violations;
}

export function validateReviewerLaunchArtifact(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerExecutionMode: 'delegated_subagent';
    reviewerIdentity: string;
    reviewContextSha256: string;
    routingEventSha256: string;
    reviewerPromptSha256?: string | null;
    rolePromptSha256?: string | null;
    promptTemplateSha256?: string | null;
    outputTemplateSha256?: string | null;
    evidenceManifestSha256?: string | null;
    reviewTreeStateSha256?: string | null;
    routingEventSequence: number;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    artifactPathValue: unknown;
    allowMissingCompletedEventForRecovery?: boolean;
    recoveryArtifact?: { artifact: Record<string, unknown>; sha256: string };
}): ReviewerLaunchArtifactValidationResult {
    const { repoRoot, timelineEvents } = options;
    const artifactPath = resolveTaskOwnedLaunchArtifactPath(options);
    const artifact = options.recoveryArtifact?.artifact ?? readJsonFile(artifactPath, 'ReviewerLaunchArtifactPath');
    const reviewerLaunchArtifactSha256 = options.recoveryArtifact?.sha256 ?? (fileSha256(artifactPath) || '');
    const launch = readCompletedLaunchFields(artifact);
    const launchInput = readLaunchInputFields(artifact);
    const expected = resolveExpectedLaunchBinding(artifact, launch, options);
    const isLaunched = launch.evidenceType === COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE
        || launch.attestationState === 'launched';
    const violations = [
        ...getLaunchIdentityViolations(artifact, launch, options),
        ...getReviewerInputDigestViolations(artifact, options),
        ...getLaunchInputFidelityViolations(repoRoot, launchInput, isLaunched),
        ...getLaunchBindingViolations(artifact, launch, expected, options),
        findLaunchInputPinViolation(repoRoot, artifactPath, artifact, launch, launchInput, expected, timelineEvents),
        ...getReviewerInvocationViolations(artifact, launch),
        ...getDelegationStartViolations(launch, expected, timelineEvents),
        ...getLaunchCompletionViolations(launch, reviewerLaunchArtifactSha256, expected, options)
    ].filter((violation) => violation !== null);
    if (violations.length > 0) {
        throw new Error(
            'Reviewer launch artifact is not eligible for invocation attestation:\n' +
            violations.map((violation) => `- ${violation}`).join('\n') +
            '\n\n' +
            buildReviewerLaunchCompletionHint()
        );
    }

    return {
        artifactPath,
        artifactSha256: reviewerLaunchArtifactSha256,
        reviewerLaunchAttemptId: launch.reviewerLaunchAttemptId,
        attestationSource: launch.attestationSource,
        launchTool: launch.launchTool,
        providerInvocationId: launch.providerInvocationId,
        launchPreparedAtUtc: launch.launchPreparedAtUtc,
        delegationStartedAtUtc: launch.delegationStartedAtUtc,
        launchedAtUtc: launch.launchedAtUtc,
        launchCompletedAtUtc: launch.launchCompletedAtUtc,
        launchInputMode: launchInput.mode || null,
        launchInputSha256: launchInput.sha256 || null,
        copyPasteReviewerLaunchPromptSha256: launchInput.copyPastePromptSha256 || null
    };
}
