import * as path from 'node:path';
import {
    assertReviewLifecycleGuard,
    assertValidTaskId,
    emitReviewerLaunchCompletedEventAsync,
    fileSha256,
    gateHelpers,
    normalizePath,
    taskEventAppendHasBlockingFailure,
    writeReviewArtifactJson
} from './review-launch-entrypoints';
import { parseOptions, normalizePathValue } from '../../cli-helpers';
import {
    type ParsedOptionsRecord
} from '../../shared-command-utils';
import { readDependencyTimelineEvents } from '../result/review-dependency-timeline';
import { buildRecordReviewResultCommand } from './reviewer-handoff-support';
import { writeFileAtomically } from '../../../../core/filesystem';
import { LOST_LAUNCH_CONTROL_RECOVERY } from '../../../../gates/review/review-artifact-recovery';
import { REVIEWER_RETURNED_OUTPUT_SAVE_NOTE } from '../../../../gates/review/reviewer-execution-contract';
import { buildReviewerReturnedCommand } from '../../../../gates/next-step/next-step-recommended-action';
import { buildOperatorNextActionBlock } from '../../../../gates/shared/operator-action-output';
import { resolveGardaCliPrefix } from '../../../../core/garda-cli-prefix';
import { withReviewerLaunchLaneTransaction } from './reviewer-launch-lane-transaction';
import {
    assertReviewerLaunchPublicationRecovery,
    COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE,
    findMatchingReviewerLaunchCompletedEvent,
    getStringField,
    LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY,
    type ReviewerLaunchPublicationDigest
} from './review-launch-artifact-fields';
import {
    validateReviewerLaunchArtifact
} from './review-launch-completed-artifact';
import { bindCompletionReviewOutput } from './review-launch-completion-output';
import { assertCanonicalReviewTypeId } from '../review-lane-contract';
import type { ParsedReviewerIdentity } from './reviewer-identity-options';
import {
    getPlannedReviewerIdentity,
    resolveExistingReviewContextPath,
    type ReviewerLaunchGateRequest
} from './reviewer-launch-gate-context';
import {
    attestTransitionLaunchInput,
    authenticateReviewerLaunchTransition,
    authenticateTransitionRouting,
    buildTransitionEventFields,
    hasLaunchAttemptEvent,
    parseCleanLaunchAttestationSource,
    recordTransitionAttestation,
    type ReviewerLaunchInvocation,
    type ReviewerLaunchTransition,
    type ReviewerLaunchTransitionDependencies,
    type ReviewerLaunchTransitionEvidence,
    type ReviewerLaunchTransitionGate,
    type ReviewerLaunchTransitionRouting
} from './reviewer-launch-transition';

const COMPLETION_GATE: ReviewerLaunchTransitionGate = {
    name: 'complete-reviewer-launch',
    subject: 'Reviewer launch completion'
};

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export async function persistReviewerLaunchCompletionTransition(options: {
    artifactPath: string;
    originalArtifactText: string;
    recoveryDigest?: ReviewerLaunchPublicationDigest | null;
    completedArtifact: Record<string, unknown>;
    recoveringPersistedCompletion: boolean;
    reviewType: string;
    emitCompletedEvent: (completedArtifactSha256: string) => Promise<boolean>;
    hasMatchingCompletedEvent: (completedArtifactSha256: string) => boolean;
}): Promise<{
    completedArtifactSha256: string;
    reusedExistingEvent: boolean;
}> {
    if (!options.recoveringPersistedCompletion) {
        writeReviewArtifactJson(options.artifactPath, options.completedArtifact);
    }
    options.recoveryDigest?.assertCurrent();
    const completedArtifactSha256 = options.recoveryDigest?.sha256 ?? (fileSha256(options.artifactPath) || '');
    if (!completedArtifactSha256) {
        if (!options.recoveringPersistedCompletion) {
            writeFileAtomically(options.artifactPath, options.originalArtifactText, { encoding: 'utf8' });
        }
        throw new Error(
            `Reviewer launch completion requires a hashable completed launch artifact for '${options.reviewType}'.`
        );
    }
    if (options.hasMatchingCompletedEvent(completedArtifactSha256)) {
        return {
            completedArtifactSha256,
            reusedExistingEvent: true
        };
    }

    let appendFailure: unknown = null;
    let appendCommitted = false;
    try {
        appendCommitted = await options.emitCompletedEvent(completedArtifactSha256);
    } catch (error) {
        appendFailure = error;
    }
    if (appendCommitted || options.hasMatchingCompletedEvent(completedArtifactSha256)) {
        return {
            completedArtifactSha256,
            reusedExistingEvent: false
        };
    }

    const appendFailureSuffix = appendFailure
        ? ` Cause: ${getErrorMessage(appendFailure)}`
        : '';
    if (options.recoveringPersistedCompletion) {
        throw new Error(
            `Reviewer launch completion requires REVIEWER_LAUNCH_COMPLETED telemetry for '${options.reviewType}'. ` +
            'The recoverable launched artifact was retained so the same completion attempt can be retried.' +
            appendFailureSuffix
        );
    }
    try {
        writeFileAtomically(options.artifactPath, options.originalArtifactText, { encoding: 'utf8' });
    } catch (rollbackError) {
        throw new Error(
            `Reviewer launch completion requires REVIEWER_LAUNCH_COMPLETED telemetry for '${options.reviewType}'. ` +
            `Telemetry persistence failed and the delegation-started artifact rollback also failed: ` +
            `${getErrorMessage(rollbackError)}.` +
            appendFailureSuffix
        );
    }
    throw new Error(
        `Reviewer launch completion requires REVIEWER_LAUNCH_COMPLETED telemetry for '${options.reviewType}'. ` +
        'The original delegation-started artifact was restored because telemetry could not be persisted.' +
        appendFailureSuffix
    );
}

export interface CompleteReviewerLaunchHandlerDependencies extends ReviewerLaunchTransitionDependencies {
    assertPreparedReviewerLaunchArtifact: typeof import('../index').assertPreparedReviewerLaunchArtifact;
    handleRecordReviewInvocationWithLaneHeld: (gateArgv: string[]) => Promise<void>;
    parseReviewerIdentity: typeof import('../index').parseReviewerIdentity;
    resolveCanonicalPreflightArtifactPath: typeof import('../index').resolveCanonicalPreflightArtifactPath;
}

interface ReviewerLaunchCompletion extends ReviewerLaunchTransition {
    readonly reviewerLaunchAttemptId: string;
    readonly launchCompletedAtUtc: string;
}

interface ResolvedReviewerLaunchCompletion {
    readonly evidence: ReviewerLaunchTransitionEvidence;
    readonly routing: ReviewerLaunchTransitionRouting;
    readonly completion: ReviewerLaunchCompletion;
    readonly preparedLaunchArtifactSha256: string;
    readonly recoveringPersistedCompletion: boolean;
}

function parseCompleteReviewerLaunchRequest(gateArgv: string[]): ReviewerLaunchGateRequest {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--review-type': { key: 'reviewType', type: 'string' },
        '--review-context-path': { key: 'reviewContextPath', type: 'string' },
        '--reviewer-execution-mode': { key: 'reviewerExecutionMode', type: 'string' },
        '--reviewer-identity': { key: 'reviewerIdentity', type: 'string' },
        '--reviewer-fallback-reason': { key: 'reviewerFallbackReason', type: 'string' },
        '--reviewer-launch-artifact-path': { key: 'reviewerLaunchArtifactPath', type: 'string' },
        '--recover-publication-sha256': { key: 'recoverPublicationSha256', type: 'string' },
        '--provider-invocation-id': { key: 'providerInvocationId', type: 'string' },
        '--controller-invocation-id': { key: 'controllerInvocationId', type: 'string' },
        '--launched-at-utc': { key: 'launchedAtUtc', type: 'string' },
        '--attestation-source': { key: 'attestationSource', type: 'string' },
        '--launch-input-mode': { key: 'launchInputMode', type: 'string' },
        '--launch-input-sha256': { key: 'launchInputSha256', type: 'string' },
        '--launch-input-artifact-path': { key: 'launchInputArtifactPath', type: 'string' },
        '--fresh-context': { key: 'freshContext', type: 'boolean' },
        '--isolated-context': { key: 'isolatedContext', type: 'boolean' },
        '--fork-context': { key: 'forkContext', type: 'boolean' },
        '--record-invocation': { key: 'recordInvocation', type: 'boolean' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    const { options: rawOptions } = parseOptions(gateArgv, defs, { allowPositionals: false });
    const options = rawOptions as ParsedOptionsRecord;
    const taskId = assertValidTaskId(options.taskId);
    const reviewType = assertCanonicalReviewTypeId(options.reviewType);
    return { options, taskId, reviewType, repoRoot: normalizePathValue(options.repoRoot || '.') };
}

function parseCompletionInvocation(options: ParsedOptionsRecord): ReviewerLaunchInvocation {
    const providerInvocationId = String(options.providerInvocationId || '').trim();
    const controllerInvocationId = String(options.controllerInvocationId || '').trim();
    if (providerInvocationId && controllerInvocationId) {
        throw new Error('Provide either --provider-invocation-id or --controller-invocation-id, not both.');
    }
    if (Object.prototype.hasOwnProperty.call(options, 'launchedAtUtc')) {
        throw new Error(
            'Caller-supplied --launched-at-utc is not accepted for complete-reviewer-launch. ' +
            'This is spoof-like launch freshness input; omit the flag so the gate records its own UTC timestamp.'
        );
    }
    return { providerInvocationId, controllerInvocationId };
}

/** A persisted completion must still validate as one; a new completion needs an intact delegation-started attempt. */
function assertLaunchReadyForCompletion(
    repoRoot: string,
    reviewerIdentity: string,
    evidence: ReviewerLaunchTransitionEvidence,
    { identity, routingEventSequence, timelineEvents }: ReviewerLaunchTransitionRouting,
    recoveringPersistedCompletion: boolean,
    deps: Pick<CompleteReviewerLaunchHandlerDependencies, 'assertPreparedReviewerLaunchArtifact'>
): void {
    const { launchArtifactPath, artifact, recoveryDigest, inputDigests, reviewTreeStateSha256 } = evidence;
    if (recoveringPersistedCompletion) {
        validateReviewerLaunchArtifact({
            ...identity,
            ...inputDigests,
            repoRoot,
            reviewerIdentity,
            reviewTreeStateSha256,
            routingEventSequence,
            timelineEvents,
            artifactPathValue: launchArtifactPath,
            allowMissingCompletedEventForRecovery: true,
            recoveryArtifact: recoveryDigest ? { artifact, sha256: recoveryDigest.sha256 } : undefined
        });
        return;
    }
    deps.assertPreparedReviewerLaunchArtifact({
        ...identity,
        ...inputDigests,
        artifactPath: launchArtifactPath,
        ...(reviewerIdentity !== identity.reviewerIdentity
            ? { resolvedReviewerIdentity: reviewerIdentity }
            : {}),
        reviewerLaunchInputArtifactPath: evidence.launchInputArtifactPath,
        reviewTreeStateSha256,
        allowedAttestationStates: ['delegation_started'],
        timelineEvents
    });
}

/** The invocation that ran the reviewer: the recorded start names it, and a recovery cannot replace or re-attest it. */
function resolveCompletionInvocation(
    startedArtifact: Record<string, unknown>,
    { providerInvocationId, controllerInvocationId }: ReviewerLaunchInvocation,
    attestationSource: string,
    recoveringPersistedCompletion: boolean
): ReviewerLaunchInvocation {
    const artifactProviderInvocationId = getStringField(startedArtifact, 'provider_invocation_id', 'providerInvocationId');
    const artifactControllerInvocationId = getStringField(startedArtifact, 'controller_invocation_id', 'controllerInvocationId');
    if (providerInvocationId && artifactProviderInvocationId && providerInvocationId !== artifactProviderInvocationId) {
        throw new Error('ProviderInvocationId must match the recorded reviewer delegation start artifact.');
    }
    if (controllerInvocationId && artifactControllerInvocationId && controllerInvocationId !== artifactControllerInvocationId) {
        throw new Error('ControllerInvocationId must match the recorded reviewer delegation start artifact.');
    }
    if (recoveringPersistedCompletion) {
        if (providerInvocationId && !artifactProviderInvocationId) {
            throw new Error('Completion recovery cannot replace a controller invocation with a provider invocation.');
        }
        if (controllerInvocationId && !artifactControllerInvocationId) {
            throw new Error('Completion recovery cannot replace a provider invocation with a controller invocation.');
        }
        if (getStringField(startedArtifact, 'attestation_source', 'attestationSource') !== attestationSource) {
            throw new Error('Completion recovery attestation source must match the persisted launched artifact.');
        }
    }
    const invocation = {
        providerInvocationId: providerInvocationId || artifactProviderInvocationId,
        controllerInvocationId: controllerInvocationId || artifactControllerInvocationId
    };
    if (!invocation.providerInvocationId && !invocation.controllerInvocationId) {
        throw new Error(
            'ProviderInvocationId or ControllerInvocationId is required. ' +
            'Run record-reviewer-delegation-started after launching the delegated reviewer.'
        );
    }
    return invocation;
}

/** A recovery republishes the persisted completion as it is; otherwise the completion is stamped now. */
function createReviewerLaunchCompletion(
    startedArtifact: Record<string, unknown>,
    transition: Omit<ReviewerLaunchTransition, 'artifact'>,
    recoveringPersistedCompletion: boolean
): ReviewerLaunchCompletion {
    const { launchInputAttestation, delegationStartedAtUtc } = transition;
    const launchCompletedAtUtc = recoveringPersistedCompletion
        ? getStringField(startedArtifact, 'launch_completed_at_utc', 'launchCompletedAtUtc')
        : new Date().toISOString();
    if (!launchCompletedAtUtc) {
        throw new Error('Completion recovery requires persisted launch_completed_at_utc metadata.');
    }
    return {
        ...transition,
        reviewerLaunchAttemptId: getStringField(
            startedArtifact,
            'reviewer_launch_attempt_id',
            'reviewerLaunchAttemptId'
        ),
        launchCompletedAtUtc,
        artifact: recoveringPersistedCompletion
            ? startedArtifact
            : {
                ...startedArtifact,
                evidence_type: COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE,
                attestation_state: 'launched',
                attestation_source: transition.attestationSource,
                launch_input_mode: launchInputAttestation.mode,
                launch_input_sha256: launchInputAttestation.sha256,
                launch_input_attestation_source: COMPLETION_GATE.name,
                launch_input_verified_at_utc: launchCompletedAtUtc,
                launch_input_copy_paste_reviewer_launch_prompt_sha256: launchInputAttestation.copyPasteReviewerLaunchPromptSha256,
                delegation_started_at_utc: delegationStartedAtUtc,
                launched_at_utc: delegationStartedAtUtc,
                launch_completed_at_utc: launchCompletedAtUtc
            }
    };
}

/** Persist the completed artifact and its telemetry as one transition; returns the published artifact digest. */
async function publishReviewerLaunchCompletion(
    repoRoot: string,
    reviewerIdentity: string,
    { evidence, routing, completion, preparedLaunchArtifactSha256, recoveringPersistedCompletion }: ResolvedReviewerLaunchCompletion
): Promise<string> {
    const { launchArtifactPath } = evidence;
    const { identity, timelinePath, timelineEvents } = routing;
    const { reviewerLaunchAttemptId, launchCompletedAtUtc } = completion;
    const expectedEvent = {
        ...identity,
        reviewerLaunchAttemptId,
        providerInvocationId: completion.providerInvocationId || completion.controllerInvocationId,
        delegationStartedAtUtc: completion.delegationStartedAtUtc,
        launchCompletedAtUtc,
        minSequenceExclusive: routing.routingEventSequence
    };
    if (hasLaunchAttemptEvent(routing, 'REVIEWER_LAUNCH_FAILED', reviewerLaunchAttemptId)) {
        throw new Error('This reviewer launch attempt is already recorded as failed and cannot be completed. Run next-step to continue.');
    }
    if (
        hasLaunchAttemptEvent(routing, 'REVIEWER_LAUNCH_COMPLETED', reviewerLaunchAttemptId)
        && !findMatchingReviewerLaunchCompletedEvent(timelineEvents, {
            ...expectedEvent,
            reviewerLaunchArtifactSha256: preparedLaunchArtifactSha256
        })
    ) {
        throw new Error(
            'Completion recovery found conflicting REVIEWER_LAUNCH_COMPLETED telemetry for the same immutable launch attempt. '
            + LOST_LAUNCH_CONTROL_RECOVERY
        );
    }
    const { completedArtifactSha256 } = await persistReviewerLaunchCompletionTransition({
        artifactPath: launchArtifactPath,
        originalArtifactText: evidence.originalArtifactText,
        recoveryDigest: evidence.recoveryDigest,
        completedArtifact: completion.artifact,
        recoveringPersistedCompletion,
        reviewType: identity.reviewType,
        hasMatchingCompletedEvent: (reviewerLaunchArtifactSha256) => Boolean(findMatchingReviewerLaunchCompletedEvent(
            readDependencyTimelineEvents(timelinePath),
            { ...expectedEvent, reviewerLaunchArtifactSha256 }
        )),
        emitCompletedEvent: async (reviewerLaunchArtifactSha256) => {
            const completedEvent = await emitReviewerLaunchCompletedEventAsync(
                gateHelpers.joinOrchestratorPath(repoRoot, ''),
                identity.taskId,
                identity.reviewType,
                identity.reviewerExecutionMode,
                reviewerIdentity,
                identity.reviewContextSha256,
                identity.routingEventSha256,
                {
                    launchDetails: {
                        reviewer_launch_artifact_path: normalizePath(launchArtifactPath),
                        reviewer_launch_attempt_id: reviewerLaunchAttemptId,
                        reviewer_launch_artifact_sha256: reviewerLaunchArtifactSha256,
                        ...buildTransitionEventFields(completion),
                        launch_completed_at_utc: launchCompletedAtUtc,
                        review_tree_state_sha256: evidence.reviewTreeStateSha256 || null,
                        ...evidence.reviewExecutionBindings
                    }
                }
            );
            return Boolean(
                completedEvent
                && !taskEventAppendHasBlockingFailure(completedEvent, false)
            );
        }
    });
    return completedArtifactSha256;
}

/** `recordReviewResultCommand` is set when this gate also attests the invocation, so the result comes next. */
function printReviewerLaunchCompletion(
    reviewType: string,
    reviewerIdentity: string,
    launchArtifact: { path: string; sha256: string },
    completion: ReviewerLaunchCompletion,
    commands: { recordInvocationCommand: string; recordReviewResultCommand: string | null }
): void {
    const { launchInputAttestation, providerInvocationId, delegationStartedAtUtc } = completion;
    const { recordInvocationCommand, recordReviewResultCommand } = commands;
    const recordsInvocation = recordReviewResultCommand !== null;
    console.log(buildOperatorNextActionBlock({
        status: 'PASSED',
        gate: COMPLETION_GATE.name,
        action: recordsInvocation
            ? 'Record delegated review result'
            : 'Record delegated review invocation',
        reason: `Reviewer launch completion recorded for '${reviewType}'.`,
        command: recordsInvocation
            ? recordReviewResultCommand
            : (recordInvocationCommand || undefined),
        commandReference: recordsInvocation
            ? undefined
            : 'run RecordInvocationCommand below',
        detailsPath: launchArtifact.path,
        detailsHint: 'Completion attestation and next review-recording command are listed below.'
    }).join('\n'));
    console.log('');
    console.log(`REVIEWER_LAUNCH_COMPLETED: ${reviewType}`);
    console.log(`ReviewerIdentity: ${reviewerIdentity}`);
    console.log(`LaunchArtifactPath: ${normalizePath(launchArtifact.path)}`);
    console.log(`LaunchArtifactSha256: ${launchArtifact.sha256}`);
    console.log(providerInvocationId
        ? `ProviderInvocationId: ${providerInvocationId}`
        : `ControllerInvocationId: ${completion.controllerInvocationId}`);
    console.log(`DelegationStartedAtUtc: ${delegationStartedAtUtc}`);
    console.log(`LaunchedAtUtc: ${delegationStartedAtUtc}`);
    console.log(`LaunchCompletedAtUtc: ${completion.launchCompletedAtUtc}`);
    console.log(`AttestationSource: ${completion.attestationSource}`);
    console.log(`LaunchInputMode: ${launchInputAttestation.mode}`);
    console.log(`LaunchInputSha256: ${launchInputAttestation.sha256}`);
    console.log(`CopyPasteReviewerLaunchPromptSha256: ${launchInputAttestation.copyPasteReviewerLaunchPromptSha256}`);
    if (launchInputAttestation.artifactPath) {
        console.log(`LaunchInputArtifactPath: ${normalizePath(launchInputAttestation.artifactPath)}`);
    }
    if (launchInputAttestation.artifactSha256) {
        console.log(`LaunchInputArtifactSha256: ${launchInputAttestation.artifactSha256}`);
    }
    console.log(`TrustBoundary: ${LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY}`);
    if (recordInvocationCommand && !recordsInvocation) {
        console.log(`RecordInvocationCommand: ${recordInvocationCommand}`);
    }
}

/** Resolve the completion of the recorded attempt, or the persisted one a recovery republishes. */
async function resolveReviewerLaunchCompletion(
    request: ReviewerLaunchGateRequest,
    reviewer: ParsedReviewerIdentity,
    paths: { preflightPath: string; contextPath: string; canonicalLaunchArtifactPath: string },
    requiredReviewOutputPath: string | undefined,
    deps: CompleteReviewerLaunchHandlerDependencies
): Promise<ResolvedReviewerLaunchCompletion> {
    const { options, repoRoot } = request;
    const requestedInvocation = parseCompletionInvocation(options);
    const attestationSource = parseCleanLaunchAttestationSource(options);
    const evidence = await authenticateReviewerLaunchTransition(COMPLETION_GATE, request, paths, deps);
    const { artifact: startedArtifact, recoveryDigest } = evidence;
    const recoveringPersistedCompletion =
        getStringField(startedArtifact, 'evidence_type', 'evidenceType', 'artifact_type', 'artifactType')
            === COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE
        && getStringField(startedArtifact, 'attestation_state', 'attestationState') === 'launched';
    if (recoveryDigest) {
        assertReviewerLaunchPublicationRecovery(
            'launched', recoveringPersistedCompletion
        );
    }
    const plannedReviewerIdentity = getPlannedReviewerIdentity(startedArtifact);
    if (!plannedReviewerIdentity) {
        throw new Error('Reviewer launch artifact is missing planned reviewer identity metadata.');
    }
    const routing = authenticateTransitionRouting(
        COMPLETION_GATE, request, reviewer, plannedReviewerIdentity, evidence.contextSha256, deps
    );
    assertLaunchReadyForCompletion(
        repoRoot, reviewer.reviewerIdentity, evidence, routing, recoveringPersistedCompletion, deps
    );
    const preparedLaunchArtifactSha256 = recoveryDigest?.sha256 ?? (fileSha256(evidence.launchArtifactPath) || '');
    const invocation = resolveCompletionInvocation(
        startedArtifact, requestedInvocation, attestationSource, recoveringPersistedCompletion
    );
    const delegationStartedAtUtc = getStringField(
        startedArtifact,
        'delegation_started_at_utc',
        'delegationStartedAtUtc'
    );
    if (!delegationStartedAtUtc) {
        throw new Error(
            'delegation_started_at_utc is required. Run record-reviewer-delegation-started before complete-reviewer-launch.'
        );
    }
    const completion = createReviewerLaunchCompletion(startedArtifact, {
        ...invocation,
        attestationSource,
        launchInputAttestation: attestTransitionLaunchInput(request, evidence, preparedLaunchArtifactSha256, deps),
        delegationStartedAtUtc
    }, recoveringPersistedCompletion);
    bindCompletionReviewOutput(
        request, completion, evidence.launchInputArtifactPath, recoveringPersistedCompletion, requiredReviewOutputPath
    );
    if (!recoveringPersistedCompletion) {
        recordTransitionAttestation(completion, options);
    }
    return { evidence, routing, completion, preparedLaunchArtifactSha256, recoveringPersistedCompletion };
}

/**
 * The command next-step states for this returned review. `advance` finds the attempt through the default artifact
 * paths and records only a report bound to the completion; otherwise null, and the result gate records it.
 */
function buildReturnedReviewCommand(
    { options, taskId, reviewType, repoRoot }: ReviewerLaunchGateRequest,
    reviewerIdentity: string,
    { artifact, launchInputAttestation, providerInvocationId, controllerInvocationId, attestationSource }: ReviewerLaunchCompletion,
    paths: { preflightPath: string; contextPath: string; launchArtifactPath: string }
): string | null {
    const reviewsRoot = path.dirname(paths.preflightPath);
    const usesDefaultPaths = path.resolve(paths.contextPath) === path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`)
        && (!options.taskModePath || path.resolve(repoRoot, String(options.taskModePath)) === path.join(reviewsRoot, `${taskId}-task-mode.json`));
    if (!usesDefaultPaths || !getStringField(artifact, 'review_output_sha256', 'reviewOutputSha256')) return null;
    return buildReviewerReturnedCommand(resolveGardaCliPrefix(repoRoot), {
        task_id: taskId, review_type: reviewType, preflight_path: paths.preflightPath, task_mode_path: null,
        launch_artifact_path: paths.launchArtifactPath, reviewer_identity: reviewerIdentity,
        provider_invocation_id: providerInvocationId || null, controller_invocation_id: controllerInvocationId || null,
        attestation_source: attestationSource, launch_input_mode: launchInputAttestation.mode,
        launch_input_sha256: launchInputAttestation.sha256, launch_input_artifact_path: launchInputAttestation.artifactPath,
        review_output_path: getStringField(artifact, 'review_output_path', 'reviewOutputPath') || null
    });
}

async function completeReviewerLaunchInLane(
    request: ReviewerLaunchGateRequest,
    canonicalLaunchArtifactPath: string,
    requiredReviewOutputPath: string | undefined,
    deps: CompleteReviewerLaunchHandlerDependencies
): Promise<void> {
    const { options, taskId, reviewType, repoRoot } = request;
    const preflightPath = deps.resolveCanonicalPreflightArtifactPath(repoRoot, taskId);
    const contextPath = resolveExistingReviewContextPath(request, path.dirname(preflightPath));
    const reviewer = deps.parseReviewerIdentity(
        options,
        "ReviewerExecutionMode is required. Expected 'delegated_subagent'."
    );
    const { reviewerExecutionMode, reviewerIdentity } = reviewer;
    const resolved = await resolveReviewerLaunchCompletion(
        request, reviewer, { preflightPath, contextPath, canonicalLaunchArtifactPath }, requiredReviewOutputPath, deps
    );
    const { completion, evidence: { launchArtifactPath, artifact: startedArtifact } } = resolved;
    const completedLaunchArtifactSha256 = await publishReviewerLaunchCompletion(repoRoot, reviewerIdentity, resolved);
    const recordReviewResultCommand = options.recordInvocation === true
        ? buildReturnedReviewCommand(request, reviewerIdentity, completion, { preflightPath, contextPath, launchArtifactPath })
            ?? buildRecordReviewResultCommand({
                repoRoot,
                taskId,
                reviewType,
                reviewerExecutionMode,
                reviewerIdentity,
                preflightPath,
                reviewContextPath: contextPath,
                reviewOutputPath: getStringField(completion.artifact, 'review_output_path', 'reviewOutputPath')
                    || '<ReviewOutputPath>',
                taskModePath: options.taskModePath ? String(options.taskModePath) : null
            })
        : null;
    printReviewerLaunchCompletion(
        reviewType,
        reviewerIdentity,
        { path: launchArtifactPath, sha256: completedLaunchArtifactSha256 },
        completion,
        {
            recordInvocationCommand: getStringField(startedArtifact, 'record_invocation_command', 'recordInvocationCommand'),
            recordReviewResultCommand
        }
    );
    if (recordReviewResultCommand === null) {
        console.log('NextStep: run RecordInvocationCommand to attest the invocation.');
        return;
    }
    await deps.handleRecordReviewInvocationWithLaneHeld([
        '--task-id', taskId,
        '--review-type', reviewType,
        '--reviewer-execution-mode', reviewerExecutionMode,
        '--reviewer-identity', reviewerIdentity,
        '--reviewer-launch-artifact-path', launchArtifactPath,
        ...(options.reviewContextPath ? ['--review-context-path', String(options.reviewContextPath)] : []),
        ...(options.taskModePath ? ['--task-mode-path', String(options.taskModePath)] : []),
        '--repo-root', repoRoot
    ]);
    console.log(`RecordReviewResultCommand: ${recordReviewResultCommand}`);
    console.log(`NextStep: record-review-invocation was attested by complete-reviewer-launch; run RecordReviewResultCommand after the delegated reviewer returns. ${REVIEWER_RETURNED_OUTPUT_SAVE_NOTE}`);
}

export function createCompleteReviewerLaunchHandler(deps: CompleteReviewerLaunchHandlerDependencies) {
    return async function handleCompleteReviewerLaunch(
        gateArgv: string[],
        requiredReviewOutputPath?: string
    ): Promise<void> {
        const request = parseCompleteReviewerLaunchRequest(gateArgv);
        const { taskId, reviewType, repoRoot } = request;
        assertReviewLifecycleGuard(repoRoot, taskId, 'complete-reviewer-launch', 'review_phase');
        const canonicalLaunchArtifactPath = deps.resolveReviewerLaunchArtifactPathForWrite({
            repoRoot,
            taskId,
            reviewType,
            artifactPathValue: undefined
        });
        return await withReviewerLaunchLaneTransaction(canonicalLaunchArtifactPath, () => completeReviewerLaunchInLane(
            request, canonicalLaunchArtifactPath, requiredReviewOutputPath, deps
        ));
    };
}
