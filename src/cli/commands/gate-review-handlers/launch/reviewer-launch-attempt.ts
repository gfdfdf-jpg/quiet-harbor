import type { ReviewExecutionRuntimeBindings } from '../context/review-context-runtime-validation';
import type { AuthenticatedReviewLaneContract } from '../review-lane-contract';
import {
    emitReviewerLaunchInputPinnedEventAsync,
    emitReviewerLaunchPreparedEventAsync,
    gateHelpers,
    normalizePath,
    taskEventAppendHasBlockingFailure
} from './review-launch-entrypoints';
import type {
    getReviewerScopedDiffHandoffPaths,
    resolveProviderLaunchMetadata,
    ReviewerHandoffBindings,
    ReviewerLaunchPromptOptions
} from './reviewer-handoff-support';
import {
    buildCompleteReviewerLaunchCommandTemplate,
    buildRecordReviewerDelegationStartedCommandTemplate,
    buildRecordReviewerLaunchFailedCommandTemplate
} from './reviewer-launch-command-templates';

export interface ReviewerLaunchAttemptDependencies {
    buildCopyPasteReviewerLaunchPrompt: typeof import('../index').buildCopyPasteReviewerLaunchPrompt;
    buildReviewerLaunchInputHandoffArtifact: typeof import('../index').buildReviewerLaunchInputHandoffArtifact;
    LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY: typeof import('../index').LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY;
    PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE: typeof import('../index').PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE;
    resolveReviewerDraftOutputPath: typeof import('../index').resolveReviewerDraftOutputPath;
    stringSha256: typeof import('../index').stringSha256;
    toReviewerHandoffAbsolutePath: typeof import('../index').toReviewerHandoffAbsolutePath;
}

/** The reviewer, context and routing that launch evidence and telemetry must all agree on. */
export interface ReviewerLaunchIdentity {
    readonly taskId: string;
    readonly reviewType: string;
    readonly reviewerExecutionMode: 'delegated_subagent';
    readonly reviewerIdentity: string;
    readonly reviewContextSha256: string;
    readonly routingEventSha256: string;
}

export interface ReviewerLaunchBinding {
    readonly identity: ReviewerLaunchIdentity;
    readonly launchBindingSha256: string;
    readonly routingEventSequence: number;
}

/** What the current review context hands to the reviewer. */
export interface ReviewerLaunchInputs {
    readonly promptPath: string;
    readonly reviewerPromptSha256: string;
    readonly handoffBindings: ReviewerHandoffBindings;
    readonly scopedDiffHandoffPaths: ReturnType<typeof getReviewerScopedDiffHandoffPaths>;
    readonly reviewTreeStateSha256: string;
    readonly reviewTreeStateSummary: Record<string, unknown> | null;
    readonly reportTemplateJson: string;
}

/** One launch attempt, fully resolved before anything is written for it. */
export interface ReviewerLaunchAttempt extends ReviewerLaunchBinding {
    readonly reviewerLaunchAttemptId: string;
    readonly reviewOutputAttemptSha256: string;
    readonly routingEventTaskSequence: number;
    readonly repoRoot: string;
    readonly contextPath: string;
    readonly launchArtifactPath: string;
    readonly launchInputArtifactPath: string;
    readonly inputs: ReviewerLaunchInputs;
    readonly reviewExecutionBindings: ReviewExecutionRuntimeBindings;
    readonly reviewLaneArtifactEvidence: AuthenticatedReviewLaneContract['artifactEvidence'];
    readonly providerLaunch: ReturnType<typeof resolveProviderLaunchMetadata>;
}

export interface ReviewerLaunchHandoff {
    readonly reviewOutputPath: string;
    readonly copyPasteReviewerLaunchPrompt: string;
    readonly copyPasteReviewerLaunchPromptSha256: string;
}

export interface ReviewerLaunchEventBinding {
    readonly sha256: string;
    readonly taskSequence: number | null;
}

export function createReviewerLaunchAttempt(
    attempt: Omit<ReviewerLaunchAttempt, 'reviewOutputAttemptSha256'>,
    deps: ReviewerLaunchAttemptDependencies
): ReviewerLaunchAttempt {
    const { identity, inputs } = attempt;
    const { handoffBindings } = inputs;
    return {
        ...attempt,
        // The key order is part of the hashed bytes.
        reviewOutputAttemptSha256: deps.stringSha256(JSON.stringify({
            task_id: identity.taskId,
            review_type: identity.reviewType,
            reviewer_launch_attempt_id: attempt.reviewerLaunchAttemptId,
            reviewer_execution_mode: identity.reviewerExecutionMode,
            reviewer_identity: identity.reviewerIdentity,
            review_context_sha256: identity.reviewContextSha256,
            routing_event_sha256: identity.routingEventSha256,
            routing_event_task_sequence: attempt.routingEventTaskSequence,
            reviewer_prompt_sha256: inputs.reviewerPromptSha256,
            role_prompt_sha256: handoffBindings.rolePromptSha256 || null,
            prompt_template_sha256: handoffBindings.promptTemplateSha256,
            output_template_sha256: handoffBindings.outputTemplateSha256,
            evidence_manifest_sha256: handoffBindings.evidenceManifestSha256,
            review_tree_state_sha256: inputs.reviewTreeStateSha256 || null,
            launch_binding_sha256: attempt.launchBindingSha256,
            ...attempt.reviewLaneArtifactEvidence
        }))
    };
}

export function getReviewerInputDigests(inputs: ReviewerLaunchInputs) {
    return {
        reviewerPromptSha256: inputs.reviewerPromptSha256,
        rolePromptSha256: inputs.handoffBindings.rolePromptSha256,
        promptTemplateSha256: inputs.handoffBindings.promptTemplateSha256,
        outputTemplateSha256: inputs.handoffBindings.outputTemplateSha256,
        evidenceManifestSha256: inputs.handoffBindings.evidenceManifestSha256
    };
}

/** Input file fields shared by the control artifact and its preparation telemetry, in their recorded order. */
export function buildReviewerInputFileFields(inputs: ReviewerLaunchInputs): Record<string, unknown> {
    const { handoffBindings } = inputs;
    return {
        reviewer_prompt_path: normalizePath(inputs.promptPath),
        reviewer_prompt_sha256: inputs.reviewerPromptSha256,
        ...(handoffBindings.rolePromptPath && handoffBindings.rolePromptSha256
            ? {
                role_prompt_path: normalizePath(handoffBindings.rolePromptPath),
                role_prompt_sha256: handoffBindings.rolePromptSha256
            }
            : {}),
        prompt_template_path: normalizePath(handoffBindings.promptTemplatePath),
        prompt_template_sha256: handoffBindings.promptTemplateSha256,
        output_template_path: normalizePath(handoffBindings.outputTemplatePath),
        output_template_sha256: handoffBindings.outputTemplateSha256,
        evidence_manifest_path: normalizePath(handoffBindings.evidenceManifestPath),
        evidence_manifest_sha256: handoffBindings.evidenceManifestSha256
    };
}

/** The part of the prompt and of the input artifact that is the same for both handoff modes; paths are absolute. */
function buildReviewerFacingInputs(
    attempt: ReviewerLaunchAttempt,
    reviewOutputPath: string,
    deps: ReviewerLaunchAttemptDependencies
): Omit<ReviewerLaunchPromptOptions, 'executionProvider' | 'reportTemplateJson'> {
    const { promptPath, reviewerPromptSha256, handoffBindings } = attempt.inputs;
    const toAbsolutePath = (artifactPath: string): string =>
        deps.toReviewerHandoffAbsolutePath(attempt.repoRoot, artifactPath);
    return {
        repoRoot: toAbsolutePath(attempt.repoRoot),
        taskId: attempt.identity.taskId,
        reviewType: attempt.identity.reviewType,
        rolePromptPath: handoffBindings.rolePromptPath
            ? toAbsolutePath(handoffBindings.rolePromptPath)
            : null,
        rolePromptSha256: handoffBindings.rolePromptSha256,
        reviewerPromptPath: toAbsolutePath(promptPath),
        reviewerPromptSha256,
        promptTemplatePath: toAbsolutePath(handoffBindings.promptTemplatePath),
        promptTemplateSha256: handoffBindings.promptTemplateSha256,
        outputTemplatePath: toAbsolutePath(handoffBindings.outputTemplatePath),
        outputTemplateSha256: handoffBindings.outputTemplateSha256,
        evidenceManifestPath: toAbsolutePath(handoffBindings.evidenceManifestPath),
        evidenceManifestSha256: handoffBindings.evidenceManifestSha256,
        reviewContextPath: toAbsolutePath(attempt.contextPath),
        reviewOutputPath: toAbsolutePath(reviewOutputPath)
    };
}

export function buildReviewerLaunchHandoff(
    attempt: ReviewerLaunchAttempt,
    deps: ReviewerLaunchAttemptDependencies
): ReviewerLaunchHandoff {
    const reviewOutputPath = deps.resolveReviewerDraftOutputPath(
        attempt.launchArtifactPath,
        attempt.reviewOutputAttemptSha256
    );
    const copyPasteReviewerLaunchPrompt = deps.buildCopyPasteReviewerLaunchPrompt({
        ...buildReviewerFacingInputs(attempt, reviewOutputPath, deps),
        executionProvider: attempt.providerLaunch.provider,
        reportTemplateJson: attempt.inputs.reportTemplateJson
    });
    return {
        reviewOutputPath,
        copyPasteReviewerLaunchPrompt,
        copyPasteReviewerLaunchPromptSha256: deps.stringSha256(copyPasteReviewerLaunchPrompt)
    };
}

export function buildReviewerLaunchInputArtifact(
    attempt: ReviewerLaunchAttempt,
    handoff: ReviewerLaunchHandoff,
    preparedEvent: ReviewerLaunchEventBinding,
    deps: ReviewerLaunchAttemptDependencies
): Record<string, unknown> {
    return deps.buildReviewerLaunchInputHandoffArtifact({
        ...buildReviewerFacingInputs(attempt, handoff.reviewOutputPath, deps),
        ...attempt.identity,
        reviewerLaunchAttemptId: attempt.reviewerLaunchAttemptId,
        routingEventTaskSequence: attempt.routingEventTaskSequence,
        launchBindingSha256: attempt.launchBindingSha256,
        reviewOutputAttemptSha256: attempt.reviewOutputAttemptSha256,
        reviewTreeStateSha256: attempt.inputs.reviewTreeStateSha256 || null,
        reviewExecutionBindings: attempt.reviewExecutionBindings,
        copyPasteReviewerLaunchPrompt: handoff.copyPasteReviewerLaunchPrompt,
        copyPasteReviewerLaunchPromptSha256: handoff.copyPasteReviewerLaunchPromptSha256,
        preparedLaunchEventSha256: preparedEvent.sha256,
        preparedLaunchEventTaskSequence: preparedEvent.taskSequence,
        reviewLaneArtifactEvidence: attempt.reviewLaneArtifactEvidence,
        localTrustBoundary: deps.LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY
    });
}

export function buildPreparedReviewerLaunchCommandSet(
    attempt: ReviewerLaunchAttempt,
    launchInputArtifactSha256: string,
    copyPasteReviewerLaunchPromptSha256: string
) {
    const commonOptions = {
        repoRoot: attempt.repoRoot,
        taskId: attempt.identity.taskId,
        reviewType: attempt.identity.reviewType,
        reviewContextPath: attempt.contextPath,
        launchArtifactPath: attempt.launchArtifactPath,
        launchInputArtifactPath: attempt.launchInputArtifactPath,
        launchInputArtifactSha256,
        copyPasteReviewerLaunchPromptSha256,
        reviewerProvider: null
    };
    return {
        recordDelegationStartedLaunchArtifactPath:
            buildRecordReviewerDelegationStartedCommandTemplate({
                ...commonOptions,
                launchInputMode: 'launch_artifact_path'
            }),
        recordDelegationStartedCopyPastePrompt:
            buildRecordReviewerDelegationStartedCommandTemplate({
                ...commonOptions,
                launchInputMode: 'copy_paste_prompt'
            }),
        completeLaunchArtifactPath:
            buildCompleteReviewerLaunchCommandTemplate({
                ...commonOptions,
                launchInputMode: 'launch_artifact_path'
            }),
        completeCopyPastePrompt:
            buildCompleteReviewerLaunchCommandTemplate({
                ...commonOptions,
                launchInputMode: 'copy_paste_prompt'
            }),
        recordLaunchFailed: buildRecordReviewerLaunchFailedCommandTemplate(commonOptions)
    };
}

export type PreparedReviewerLaunchCommandSet = ReturnType<typeof buildPreparedReviewerLaunchCommandSet>;

export function buildPreparedLaunchCommandFields(commands: PreparedReviewerLaunchCommandSet) {
    return {
        record_reviewer_delegation_started_launch_artifact_path_command:
            commands.recordDelegationStartedLaunchArtifactPath,
        record_reviewer_delegation_started_copy_paste_prompt_command:
            commands.recordDelegationStartedCopyPastePrompt,
        complete_reviewer_launch_launch_artifact_path_command:
            commands.completeLaunchArtifactPath,
        complete_reviewer_launch_copy_paste_prompt_command:
            commands.completeCopyPastePrompt,
        record_reviewer_launch_failed_command: commands.recordLaunchFailed
    };
}

/** Null means the event is not durable in the task timeline; the caller owns the refusal. */
function getDurableEventBinding(
    event: Awaited<ReturnType<typeof emitReviewerLaunchPreparedEventAsync>>
): ReviewerLaunchEventBinding | null {
    if (!event || taskEventAppendHasBlockingFailure(event, false) || !event.integrity?.event_sha256) {
        return null;
    }
    return {
        sha256: String(event.integrity.event_sha256).trim().toLowerCase(),
        taskSequence: event.integrity.task_sequence
    };
}

export async function recordReviewerLaunchPrepared(
    attempt: ReviewerLaunchAttempt,
    launchPreparedAtUtc: string,
    copyPasteReviewerLaunchPromptSha256: string,
    deps: ReviewerLaunchAttemptDependencies
): Promise<ReviewerLaunchEventBinding | null> {
    const { identity } = attempt;
    return getDurableEventBinding(await emitReviewerLaunchPreparedEventAsync(
        gateHelpers.joinOrchestratorPath(attempt.repoRoot, ''),
        identity.taskId,
        identity.reviewType,
        identity.reviewerExecutionMode,
        identity.reviewerIdentity,
        identity.reviewContextSha256,
        identity.routingEventSha256,
        attempt.launchBindingSha256,
        {
            launchDetails: {
                reviewer_launch_artifact_path: normalizePath(attempt.launchArtifactPath),
                reviewer_launch_attempt_id: attempt.reviewerLaunchAttemptId,
                reviewer_launch_input_artifact_path: normalizePath(attempt.launchInputArtifactPath),
                ...buildReviewerInputFileFields(attempt.inputs),
                copy_paste_reviewer_launch_prompt_sha256: copyPasteReviewerLaunchPromptSha256,
                ...attempt.reviewLaneArtifactEvidence,
                launch_tool: attempt.providerLaunch.launchTool,
                launch_prepared_at_utc: launchPreparedAtUtc,
                attestation_source: deps.PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE
            }
        }
    ));
}

export async function recordReviewerLaunchInputPinned(
    attempt: ReviewerLaunchAttempt,
    preparedLaunchEventSha256: string,
    launchInputArtifactSha256: string
): Promise<ReviewerLaunchEventBinding | null> {
    const { identity } = attempt;
    return getDurableEventBinding(await emitReviewerLaunchInputPinnedEventAsync(
        gateHelpers.joinOrchestratorPath(attempt.repoRoot, ''),
        identity.taskId,
        identity.reviewType,
        identity.reviewerExecutionMode,
        identity.reviewerIdentity,
        identity.reviewContextSha256,
        identity.routingEventSha256,
        attempt.launchBindingSha256,
        attempt.reviewerLaunchAttemptId,
        preparedLaunchEventSha256,
        normalizePath(attempt.launchArtifactPath),
        normalizePath(attempt.launchInputArtifactPath),
        launchInputArtifactSha256
    ));
}
