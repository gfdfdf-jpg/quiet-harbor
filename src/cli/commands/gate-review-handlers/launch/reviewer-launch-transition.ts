import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlannedReviewerIdentity } from '../../../../gate-runtime/review/reviewer-identity-contract';
import { type ParsedOptionsRecord } from '../../shared-command-utils';
import {
    assertReviewExecutionRuntimeBindings,
    resolveReviewExecutionRuntimeBindings,
    type ReviewExecutionRuntimeBindings
} from '../context/review-context-runtime-validation';
import { readDependencyTimelineEvents } from '../result/review-dependency-timeline';
import {
    assertArtifactReviewLaneEvidence,
    resolveAuthenticatedReviewLaneContract
} from '../review-lane-contract';
import {
    getStringField,
    isForbiddenReviewerLaunchAttestationSource,
    normalizeReviewerLaunchAttestationSource,
    readReviewerLaunchTransitionArtifact,
    type ReviewerLaunchPublicationDigest
} from './review-launch-artifact-fields';
import {
    assertReviewTreeStateFresh,
    fileSha256,
    gateHelpers,
    normalizePath,
    resolveReviewerPromptArtifactBinding,
    type ReviewDependencyTimelineEvent
} from './review-launch-entrypoints';
import type { ReviewerLaunchInputAttestation } from './review-launch-input-attestation';
import { bindReviewerHandoffInputsOrRecordRejection } from './reviewer-handoff-input-rejection';
import type { ParsedReviewerIdentity } from './reviewer-identity-options';
import type { getReviewerInputDigests, ReviewerLaunchIdentity } from './reviewer-launch-attempt';
import { requireReviewerRoutingEvent, type ReviewerLaunchGateRequest } from './reviewer-launch-gate-context';
import { getReviewerLaunchLaneReservationPath } from './reviewer-launch-lane-transaction';

/** A gate that moves a launch attempt to its next state; `subject` names it in refusal messages. */
export interface ReviewerLaunchTransitionGate {
    readonly name: 'record-reviewer-delegation-started' | 'complete-reviewer-launch';
    readonly subject: 'Reviewer delegation start' | 'Reviewer launch completion';
}

export interface ReviewerLaunchTransitionDependencies {
    findMatchingRoutingEvent: typeof import('../index').findMatchingRoutingEvent;
    getReviewTreeStateSha256: typeof import('../index').getReviewTreeStateSha256;
    readJsonFile: typeof import('../index').readJsonFile;
    resolveReviewerHandoffBindings: typeof import('../index').resolveReviewerHandoffBindings;
    resolveReviewerLaunchArtifactPathForWrite: typeof import('../index').resolveReviewerLaunchArtifactPathForWrite;
    resolveReviewerLaunchInputArtifactPath: typeof import('../index').resolveReviewerLaunchInputArtifactPath;
    resolveReviewerLaunchInputAttestation: typeof import('../index').resolveReviewerLaunchInputAttestation;
}

export interface ReviewerLaunchInvocation {
    readonly providerInvocationId: string;
    readonly controllerInvocationId: string;
}

/** The launch artifact as the gate found it, together with the current review inputs it must stay bound to. */
export interface ReviewerLaunchTransitionEvidence {
    readonly launchArtifactPath: string;
    readonly launchInputArtifactPath: string;
    readonly originalArtifactText: string;
    readonly artifact: Record<string, unknown>;
    readonly recoveryDigest: ReviewerLaunchPublicationDigest | null;
    readonly contextSha256: string;
    readonly inputDigests: ReturnType<typeof getReviewerInputDigests>;
    readonly reviewTreeStateSha256: string;
    readonly reviewExecutionBindings: ReviewExecutionRuntimeBindings;
}

/** The recorded routing of the attempt; `identity` names the reviewer that was routed, not the resolved one. */
export interface ReviewerLaunchTransitionRouting {
    readonly identity: ReviewerLaunchIdentity;
    readonly routingEventSequence: number;
    readonly timelinePath: string;
    readonly timelineEvents: ReviewDependencyTimelineEvent[];
}

/** One state change of a launch attempt: the artifact to persist and what the caller attested for it. */
export interface ReviewerLaunchTransition extends ReviewerLaunchInvocation {
    readonly artifact: Record<string, unknown>;
    readonly attestationSource: string;
    readonly launchInputAttestation: ReviewerLaunchInputAttestation;
    readonly delegationStartedAtUtc: string;
}

export function parseCleanLaunchAttestationSource(options: ParsedOptionsRecord): string {
    const attestationSource = normalizeReviewerLaunchAttestationSource(options.attestationSource);
    if (!attestationSource) {
        throw new Error('AttestationSource is required (provider/controller source).');
    }
    if (isForbiddenReviewerLaunchAttestationSource(attestationSource)) {
        throw new Error(
            `AttestationSource '${attestationSource}' is not a valid provider/controller-owned attestation source. ` +
            'Use the actual provider or controller identifier (e.g., claude_task_tool_launch, codex_agent_launch).'
        );
    }
    const freshContext = options.freshContext === true || options.isolatedContext === true || options.forkContext === false;
    if (!freshContext) {
        throw new Error(
            'At least one of --fresh-context, --isolated-context, or --fork-context false must attest clean reviewer context.'
        );
    }
    return attestationSource;
}

/** Prove that the launch artifact, its reviewer input and the lane reservation belong to the current review context. */
export async function authenticateReviewerLaunchTransition(
    gate: ReviewerLaunchTransitionGate,
    { options, taskId, reviewType, repoRoot }: ReviewerLaunchGateRequest,
    paths: { preflightPath: string; contextPath: string; canonicalLaunchArtifactPath: string },
    deps: ReviewerLaunchTransitionDependencies
): Promise<ReviewerLaunchTransitionEvidence> {
    const { contextPath } = paths;
    const launchArtifactPath = deps.resolveReviewerLaunchArtifactPathForWrite({
        repoRoot,
        taskId,
        reviewType,
        artifactPathValue: options.reviewerLaunchArtifactPath
    });
    const launchInputArtifactPath = deps.resolveReviewerLaunchInputArtifactPath(launchArtifactPath);
    const { originalArtifactText, artifact, recoveryDigest } =
        readReviewerLaunchTransitionArtifact(launchArtifactPath, options.recoverPublicationSha256);

    const contextSha256 = fileSha256(contextPath);
    if (!contextSha256) {
        throw new Error(`${gate.subject} requires a hashable review-context artifact: ${normalizePath(contextPath)}.`);
    }
    const reviewContext = JSON.parse(fs.readFileSync(contextPath, 'utf8')) as Record<string, unknown>;
    const reviewExecutionBindings = resolveReviewExecutionRuntimeBindings(reviewContext);
    const reviewLaneContract = resolveAuthenticatedReviewLaneContract({
        preflight: deps.readJsonFile(paths.preflightPath, 'Preflight artifact'),
        reviewContext,
        reviewType
    });
    assertReviewTreeStateFresh({ repoRoot, reviewContext, contextPath, gateName: gate.name });
    const { promptBinding, handoffBindings } = await bindReviewerHandoffInputsOrRecordRejection({
        repoRoot,
        taskId,
        reviewType,
        contextPath,
        contextSha256,
        gateName: gate.name,
        reviewContext
    }, () => {
        const bindingOptions = { repoRoot, contextPath, reviewContext, gateName: gate.name };
        return {
            promptBinding: resolveReviewerPromptArtifactBinding(bindingOptions),
            handoffBindings: deps.resolveReviewerHandoffBindings(bindingOptions)
        };
    });
    const reviewTreeStateSha256 = deps.getReviewTreeStateSha256(reviewContext);
    const launchInputArtifact = deps.readJsonFile(launchInputArtifactPath, 'Reviewer launch input artifact');
    const laneReservation = deps.readJsonFile(
        getReviewerLaunchLaneReservationPath(paths.canonicalLaunchArtifactPath),
        'Reviewer launch lane reservation'
    );
    const laneArtifacts = [
        [artifact, 'Reviewer launch artifact'],
        [launchInputArtifact, 'Reviewer launch input artifact'],
        [laneReservation, 'Reviewer launch lane reservation']
    ] as const;
    for (const [laneArtifact, label] of laneArtifacts) {
        assertArtifactReviewLaneEvidence(laneArtifact, reviewLaneContract, label);
    }
    for (const [laneArtifact, label] of laneArtifacts) {
        assertReviewExecutionRuntimeBindings(laneArtifact, reviewExecutionBindings, label);
    }
    return {
        launchArtifactPath,
        launchInputArtifactPath,
        originalArtifactText,
        artifact,
        recoveryDigest,
        contextSha256,
        inputDigests: {
            reviewerPromptSha256: promptBinding.reviewerPromptSha256,
            rolePromptSha256: handoffBindings.rolePromptSha256,
            promptTemplateSha256: handoffBindings.promptTemplateSha256,
            outputTemplateSha256: handoffBindings.outputTemplateSha256,
            evidenceManifestSha256: handoffBindings.evidenceManifestSha256
        },
        reviewTreeStateSha256,
        reviewExecutionBindings
    };
}

/** An attempt prepared under a pending identity was routed under it, whatever reviewer the provider launched. */
export function authenticateTransitionRouting(
    gate: ReviewerLaunchTransitionGate,
    { taskId, reviewType, repoRoot }: ReviewerLaunchGateRequest,
    { reviewerExecutionMode, reviewerIdentity }: Pick<ParsedReviewerIdentity, 'reviewerExecutionMode' | 'reviewerIdentity'>,
    plannedReviewerIdentity: string,
    reviewContextSha256: string,
    deps: Pick<ReviewerLaunchTransitionDependencies, 'findMatchingRoutingEvent'>
): ReviewerLaunchTransitionRouting {
    const timelinePath = gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
    const timelineEvents = readDependencyTimelineEvents(timelinePath);
    const routingReviewerIdentity = isPlannedReviewerIdentity(plannedReviewerIdentity)
        ? plannedReviewerIdentity
        : reviewerIdentity;
    const routing = requireReviewerRoutingEvent(
        gate.subject,
        deps.findMatchingRoutingEvent(timelineEvents, reviewType, reviewerExecutionMode, routingReviewerIdentity, null),
        reviewType,
        routingReviewerIdentity
    );
    return {
        identity: {
            taskId,
            reviewType,
            reviewerExecutionMode,
            reviewerIdentity: routingReviewerIdentity,
            reviewContextSha256,
            routingEventSha256: routing.eventSha256
        },
        routingEventSequence: routing.sequence,
        timelinePath,
        timelineEvents
    };
}

/** Options name the launch input explicitly; otherwise the artifact's own attestation is verified again. */
export function attestTransitionLaunchInput(
    { options, repoRoot }: ReviewerLaunchGateRequest,
    { launchArtifactPath, artifact }: ReviewerLaunchTransitionEvidence,
    preparedLaunchArtifactSha256: string,
    deps: Pick<ReviewerLaunchTransitionDependencies, 'resolveReviewerLaunchInputAttestation'>
): ReviewerLaunchInputAttestation {
    return deps.resolveReviewerLaunchInputAttestation({
        repoRoot,
        launchArtifactPath,
        preparedArtifact: artifact,
        preparedLaunchArtifactSha256,
        rawMode: options.launchInputMode || artifact.launch_input_mode,
        rawSha256: options.launchInputSha256 || artifact.launch_input_sha256,
        rawArtifactPath: options.launchInputArtifactPath || artifact.launch_input_artifact_path
    });
}

/** Add the attested launch input, invocation and clean-context flags; the field order is part of the artifact bytes. */
export function recordTransitionAttestation(transition: ReviewerLaunchTransition, options: ParsedOptionsRecord): void {
    const { artifact, launchInputAttestation } = transition;
    if (launchInputAttestation.artifactPath) {
        artifact.launch_input_artifact_path = normalizePath(launchInputAttestation.artifactPath);
    }
    if (launchInputAttestation.artifactSha256) {
        artifact.launch_input_artifact_sha256 = launchInputAttestation.artifactSha256;
        artifact.prepared_reviewer_launch_artifact_sha256 = launchInputAttestation.artifactSha256;
    }
    if (transition.providerInvocationId) {
        artifact.provider_invocation_id = transition.providerInvocationId;
    } else {
        artifact.controller_invocation_id = transition.controllerInvocationId;
    }
    if (options.freshContext === true) {
        artifact.fresh_context = true;
    }
    if (options.isolatedContext === true) {
        artifact.isolated_context = true;
    }
    if (options.forkContext !== undefined) {
        artifact.fork_context = options.forkContext;
    }
}

/** Telemetry fields shared by the start and the completion of an attempt, in their recorded order. */
export function buildTransitionEventFields(transition: ReviewerLaunchTransition): Record<string, unknown> {
    const { artifact, launchInputAttestation, delegationStartedAtUtc } = transition;
    return {
        reviewer_launch_attestation_source: transition.attestationSource,
        launch_tool: getStringField(artifact, 'launch_tool', 'launchTool'),
        provider_invocation_id: transition.providerInvocationId || null,
        controller_invocation_id: transition.controllerInvocationId || null,
        launch_input_mode: launchInputAttestation.mode,
        launch_input_sha256: launchInputAttestation.sha256,
        launch_input_artifact_path: launchInputAttestation.artifactPath
            ? normalizePath(launchInputAttestation.artifactPath)
            : null,
        launch_input_artifact_sha256: launchInputAttestation.artifactSha256,
        copy_paste_reviewer_launch_prompt_sha256: launchInputAttestation.copyPasteReviewerLaunchPromptSha256,
        launch_prepared_at_utc: getStringField(artifact, 'launch_prepared_at_utc', 'launchPreparedAtUtc'),
        delegation_started_at_utc: delegationStartedAtUtc,
        launched_at_utc: delegationStartedAtUtc
    };
}

export function hasLaunchAttemptEvent(
    { timelineEvents, routingEventSequence }: ReviewerLaunchTransitionRouting,
    eventType: 'REVIEWER_DELEGATION_STARTED' | 'REVIEWER_LAUNCH_COMPLETED' | 'REVIEWER_LAUNCH_FAILED',
    reviewerLaunchAttemptId: string
): boolean {
    return timelineEvents.some((event) => (
        event.event_type === eventType
        && event.sequence > routingEventSequence
        && getStringField(
            event.details || {},
            'reviewer_launch_attempt_id',
            'reviewerLaunchAttemptId'
        ).toLowerCase() === reviewerLaunchAttemptId.toLowerCase()
    ));
}
