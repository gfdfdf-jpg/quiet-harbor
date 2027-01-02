import * as path from 'node:path';
import {
    assertReviewLifecycleGuard,
    assertValidTaskId,
    emitReviewerDelegationStartedEventAsync,
    fileSha256,
    gateHelpers,
    normalizePath,
    taskEventAppendHasBlockingFailure,
    writeReviewArtifactJson
} from './review-launch-entrypoints';
import {
    isPlannedReviewerIdentity
} from '../../../../gate-runtime/review/reviewer-identity-contract';
import { writeFileAtomically } from '../../../../core/filesystem';
import {
    findReviewerProviderModelConflict,
    formatReviewerAttempt,
    parseReviewerProviderModelOptions,
    readReviewerProviderModel
} from '../../../../gate-runtime/review/reviewer-provider-model';
import {
    resolveRuntimeReviewerIdentity
} from '../../../../gates/review/reviewer-routing';
import { LOST_LAUNCH_CONTROL_RECOVERY } from '../../../../gates/review/review-artifact-recovery';
import { parseOptions, normalizePathValue } from '../../cli-helpers';
import {
    type ParsedOptionsRecord
} from '../../shared-command-utils';
import { readDependencyTimelineEvents } from '../result/review-dependency-timeline';
import { buildOperatorNextActionBlock } from '../../../../gates/shared/operator-action-output';
import {
    buildCompleteReviewerLaunchCommand,
    buildRecordReviewerLaunchFailedCommand
} from './reviewer-handoff-support';
import { withReviewerLaunchLaneTransaction } from './reviewer-launch-lane-transaction';
import { submittedOutputDigest } from '../../../../gates/review/review-output-copy';
import {
    assertReviewerLaunchPublicationRecovery,
    type ReviewerLaunchPublicationDigest,
    findMatchingReviewerDelegationStartedEvent,
    getStringField,
    isValidUtcIso8601Timestamp,
    PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE
} from './review-launch-artifact-fields';
import { assertCanonicalReviewTypeId } from '../review-lane-contract';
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

const DELEGATION_START_GATE: ReviewerLaunchTransitionGate = {
    name: 'record-reviewer-delegation-started',
    subject: 'Reviewer delegation start'
};

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export async function persistReviewerDelegationStartedTransition(options: {
    artifactPath: string;
    originalArtifactText: string;
    recoveryDigest?: ReviewerLaunchPublicationDigest | null;
    startedArtifact: Record<string, unknown>;
    recoveringPersistedDelegationStart: boolean;
    reviewType: string;
    emitStartedEvent: (startedArtifactSha256: string) => Promise<boolean>;
    hasMatchingStartedEvent: (startedArtifactSha256: string) => boolean;
}): Promise<{
    startedArtifactSha256: string;
    reusedExistingEvent: boolean;
}> {
    if (!options.recoveringPersistedDelegationStart) {
        writeReviewArtifactJson(options.artifactPath, options.startedArtifact);
    }
    options.recoveryDigest?.assertCurrent();
    const startedArtifactSha256 = options.recoveryDigest?.sha256 ?? (fileSha256(options.artifactPath) || '');
    if (!startedArtifactSha256) {
        if (!options.recoveringPersistedDelegationStart) {
            writeFileAtomically(options.artifactPath, options.originalArtifactText, { encoding: 'utf8' });
        }
        throw new Error(
            `Reviewer delegation start requires a hashable launch artifact for '${options.reviewType}'.`
        );
    }
    if (options.hasMatchingStartedEvent(startedArtifactSha256)) {
        return {
            startedArtifactSha256,
            reusedExistingEvent: true
        };
    }

    let appendFailure: unknown = null;
    let appendCommitted = false;
    try {
        appendCommitted = await options.emitStartedEvent(startedArtifactSha256);
    } catch (error) {
        appendFailure = error;
    }
    if (appendCommitted || options.hasMatchingStartedEvent(startedArtifactSha256)) {
        return {
            startedArtifactSha256,
            reusedExistingEvent: false
        };
    }

    const appendFailureSuffix = appendFailure
        ? ` Cause: ${getErrorMessage(appendFailure)}`
        : '';
    if (options.recoveringPersistedDelegationStart) {
        throw new Error(
            `Reviewer delegation start requires REVIEWER_DELEGATION_STARTED telemetry for '${options.reviewType}'. ` +
            'The recoverable delegation-started artifact was retained so the same start attempt can be retried.' +
            appendFailureSuffix
        );
    }
    try {
        writeFileAtomically(options.artifactPath, options.originalArtifactText, { encoding: 'utf8' });
    } catch (rollbackError) {
        throw new Error(
            `Reviewer delegation start requires REVIEWER_DELEGATION_STARTED telemetry for '${options.reviewType}'. ` +
            `Telemetry persistence failed and the prepared artifact rollback also failed: ` +
            `${getErrorMessage(rollbackError)}.` +
            appendFailureSuffix
        );
    }
    throw new Error(
        `Reviewer delegation start requires REVIEWER_DELEGATION_STARTED telemetry for '${options.reviewType}'. ` +
        'The original prepared artifact was restored because telemetry could not be persisted.' +
        appendFailureSuffix
    );
}

export interface ReviewerDelegationStartedHandlerDependencies extends ReviewerLaunchTransitionDependencies {
    assertPreparedReviewerLaunchArtifact: typeof import('../index').assertPreparedReviewerLaunchArtifact;
    buildRecordReviewInvocationCommand: typeof import('../index').buildRecordReviewInvocationCommand;
    parseReviewerIdentity: typeof import('../index').parseReviewerIdentity;
    resolveCanonicalPreflightArtifactPath: typeof import('../index').resolveCanonicalPreflightArtifactPath;
}

type ReviewerProviderModel = ReturnType<typeof parseReviewerProviderModelOptions>;

interface ReviewerDelegationStartRequest extends ReviewerLaunchGateRequest {
    readonly reviewerProviderModel: ReviewerProviderModel;
}

function parseReviewerDelegationStartRequest(gateArgv: string[]): ReviewerDelegationStartRequest {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--review-type': { key: 'reviewType', type: 'string' },
        '--review-context-path': { key: 'reviewContextPath', type: 'string' },
        '--reviewer-execution-mode': { key: 'reviewerExecutionMode', type: 'string' },
        '--reviewer-identity': { key: 'reviewerIdentity', type: 'string' },
        '--reviewer-fallback-reason': { key: 'reviewerFallbackReason', type: 'string' },
        '--reviewer-provider': { key: 'reviewerProvider', type: 'string' },
        '--reviewer-model': { key: 'reviewerModel', type: 'string' },
        '--reviewer-launch-artifact-path': { key: 'reviewerLaunchArtifactPath', type: 'string' },
        '--recover-publication-sha256': { key: 'recoverPublicationSha256', type: 'string' },
        '--provider-invocation-id': { key: 'providerInvocationId', type: 'string' },
        '--controller-invocation-id': { key: 'controllerInvocationId', type: 'string' },
        '--delegation-started-at-utc': { key: 'delegationStartedAtUtc', type: 'string' },
        '--attestation-source': { key: 'attestationSource', type: 'string' },
        '--launch-input-mode': { key: 'launchInputMode', type: 'string' },
        '--launch-input-sha256': { key: 'launchInputSha256', type: 'string' },
        '--launch-input-artifact-path': { key: 'launchInputArtifactPath', type: 'string' },
        '--fresh-context': { key: 'freshContext', type: 'boolean' },
        '--isolated-context': { key: 'isolatedContext', type: 'boolean' },
        '--fork-context': { key: 'forkContext', type: 'boolean' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    const { options: rawOptions } = parseOptions(gateArgv, defs, { allowPositionals: false });
    const options = rawOptions as ParsedOptionsRecord;
    const taskId = assertValidTaskId(options.taskId);
    const reviewType = assertCanonicalReviewTypeId(options.reviewType);
    const reviewerProviderModel = parseReviewerProviderModelOptions(options);
    return { options, taskId, reviewType, reviewerProviderModel, repoRoot: normalizePathValue(options.repoRoot || '.') };
}

function assertReviewerSubagentLaunchable({ options, taskId, reviewType, repoRoot }: ReviewerLaunchGateRequest): void {
    const runtimeIdentity = resolveRuntimeReviewerIdentity({
        repoRoot,
        taskId,
        taskModePath: String(options.taskModePath || '').trim(),
        allowLegacyFallback: true
    });
    if (runtimeIdentity.identity_status !== 'resolved') {
        throw new Error(
            `Reviewer delegation start requires resolved runtime reviewer identity, got '${runtimeIdentity.identity_status}'.`
        );
    }
    if (runtimeIdentity.violations.length > 0) {
        throw new Error(runtimeIdentity.violations.join(' '));
    }
    if (runtimeIdentity.reviewer_subagent_launch_status !== 'launchable') {
        const launchReason = runtimeIdentity.reviewer_subagent_launch_reason
            || 'Reviewer subagent launch is not currently attested.';
        const launchRemediation = runtimeIdentity.reviewer_subagent_launch_remediation
            ? ` ${runtimeIdentity.reviewer_subagent_launch_remediation}`
            : '';
        throw new Error(
            `Reviewer delegation start for review '${reviewType}' is blocked because reviewer subagent launch is ` +
            `'${runtimeIdentity.reviewer_subagent_launch_status}'. ${launchReason}${launchRemediation}`
        );
    }
}

function parseStartedInvocation(options: ParsedOptionsRecord): ReviewerLaunchInvocation {
    const providerInvocationId = String(options.providerInvocationId || '').trim();
    const controllerInvocationId = String(options.controllerInvocationId || '').trim();
    if (!providerInvocationId && !controllerInvocationId) {
        throw new Error('ProviderInvocationId or ControllerInvocationId is required (the actual delegated reviewer invocation id).');
    }
    if (providerInvocationId && controllerInvocationId) {
        throw new Error('Provide either --provider-invocation-id or --controller-invocation-id, not both.');
    }
    if (Object.prototype.hasOwnProperty.call(options, 'delegationStartedAtUtc')) {
        throw new Error(
            'Caller-supplied --delegation-started-at-utc is not accepted. ' +
            'Omit the flag so the gate records its own UTC timestamp.'
        );
    }
    return { providerInvocationId, controllerInvocationId };
}

/** The started reviewer is the prepared one, or the resolved identity of a pending one. */
function requirePlannedIdentityOfStartedReviewer(
    preparedArtifact: Record<string, unknown>,
    reviewerIdentity: string
): string {
    const plannedReviewerIdentity = getPlannedReviewerIdentity(preparedArtifact);
    if (!plannedReviewerIdentity) {
        throw new Error('Reviewer launch artifact is missing planned reviewer identity metadata.');
    }
    if (!isPlannedReviewerIdentity(plannedReviewerIdentity) && plannedReviewerIdentity !== reviewerIdentity) {
        throw new Error(
            `Reviewer delegation start requires the prepared launch artifact reviewer identity to match '${reviewerIdentity}'.`
        );
    }
    if (isPlannedReviewerIdentity(plannedReviewerIdentity) && reviewerIdentity === plannedReviewerIdentity) {
        throw new Error(
            'Reviewer delegation start requires a resolved agent-scoped reviewer identity from the provider launch result; ' +
            'planned pending identities are not valid here.'
        );
    }
    return plannedReviewerIdentity;
}

/** A new start needs an intact prepared attempt; a recovery needs the start it republishes to be intact. */
function assertLaunchReadyForStart(
    reviewerIdentity: string,
    evidence: ReviewerLaunchTransitionEvidence,
    { identity, timelineEvents }: ReviewerLaunchTransitionRouting,
    recovering: boolean,
    deps: Pick<ReviewerDelegationStartedHandlerDependencies, 'assertPreparedReviewerLaunchArtifact'>
): void {
    deps.assertPreparedReviewerLaunchArtifact({
        ...identity,
        ...evidence.inputDigests,
        artifactPath: evidence.launchArtifactPath,
        recoveryArtifact: evidence.recoveryDigest ? evidence.artifact : undefined,
        ...(reviewerIdentity !== identity.reviewerIdentity
            ? { resolvedReviewerIdentity: reviewerIdentity }
            : {}),
        reviewerLaunchInputArtifactPath: evidence.launchInputArtifactPath,
        reviewTreeStateSha256: evidence.reviewTreeStateSha256,
        allowedAttestationStates: recovering
            ? ['delegation_started']
            : ['prepared'],
        timelineEvents
    });
}

/** A recovery republishes the persisted start, so it must name the same invocation, source and provider/model. */
function assertDelegationStartRecoveryMatches(
    persistedArtifact: Record<string, unknown>,
    { providerInvocationId, controllerInvocationId }: ReviewerLaunchInvocation,
    attestationSource: string,
    reviewerProviderModel: ReviewerProviderModel
): void {
    if (
        providerInvocationId !== getStringField(persistedArtifact, 'provider_invocation_id', 'providerInvocationId')
        || controllerInvocationId !== getStringField(persistedArtifact, 'controller_invocation_id', 'controllerInvocationId')
    ) {
        throw new Error(
            'Delegation start recovery invocation identity must exactly match the persisted attempt.'
        );
    }
    if (getStringField(persistedArtifact, 'attestation_source', 'attestationSource') !== attestationSource) {
        throw new Error(
            'Delegation start recovery attestation source must match the persisted attempt.'
        );
    }
    const reviewerProviderModelConflict = findReviewerProviderModelConflict(
        readReviewerProviderModel(persistedArtifact), reviewerProviderModel
    );
    if (reviewerProviderModelConflict) {
        throw new Error(`Delegation start recovery reviewer provider/model must match the persisted attempt: ${reviewerProviderModelConflict}`);
    }
    const persistedFreshContext = persistedArtifact.fresh_context === true
        || persistedArtifact.freshContext === true
        || persistedArtifact.isolated_context === true
        || persistedArtifact.isolatedContext === true
        || persistedArtifact.fork_context === false
        || persistedArtifact.forkContext === false;
    if (!persistedFreshContext) {
        throw new Error(
            'Delegation start recovery requires persisted clean-context attestation.'
        );
    }
}

/** A recovery republishes the persisted start as it is; otherwise the start is stamped now. */
function createReviewerDelegationStart(
    preparedArtifact: Record<string, unknown>,
    transition: Omit<ReviewerLaunchTransition, 'artifact' | 'delegationStartedAtUtc'>,
    reviewerIdentity: string,
    recoveringPersistedDelegationStart: boolean
): ReviewerLaunchTransition {
    const { attestationSource, launchInputAttestation } = transition;
    const delegationStartedAtUtc = recoveringPersistedDelegationStart
        ? getStringField(
            preparedArtifact,
            'delegation_started_at_utc',
            'delegationStartedAtUtc'
        )
        : new Date().toISOString();
    if (
        !delegationStartedAtUtc
        || !isValidUtcIso8601Timestamp(delegationStartedAtUtc)
    ) {
        throw new Error(
            'Delegation start recovery requires a valid persisted delegation_started_at_utc timestamp.'
        );
    }
    return {
        ...transition,
        delegationStartedAtUtc,
        artifact: recoveringPersistedDelegationStart
            ? preparedArtifact
            : {
                ...preparedArtifact,
                reviewer_identity: reviewerIdentity,
                attestation_state: 'delegation_started',
                attestation_source: attestationSource,
                launch_input_mode: launchInputAttestation.mode,
                launch_input_sha256: launchInputAttestation.sha256,
                launch_input_attestation_source: DELEGATION_START_GATE.name,
                launch_input_verified_at_utc: delegationStartedAtUtc,
                launch_input_copy_paste_reviewer_launch_prompt_sha256: launchInputAttestation.copyPasteReviewerLaunchPromptSha256,
                delegation_started_at_utc: delegationStartedAtUtc,
                launched_at_utc: delegationStartedAtUtc
            }
    };
}

/** Bind a new start to the reviewer that was launched for it; the field order is part of the artifact bytes. */
function recordStartedReviewer(
    start: ReviewerLaunchTransition,
    { options, reviewerProviderModel }: ReviewerDelegationStartRequest,
    plannedReviewerIdentity: string,
    reviewerIdentity: string
): void {
    const { artifact } = start;
    // Only this start attempt declares the reviewer provider/model; nothing is inherited from a prepared artifact.
    delete artifact.reviewer_provider;
    delete artifact.reviewer_model;
    Object.assign(artifact, reviewerProviderModel);
    if (isPlannedReviewerIdentity(plannedReviewerIdentity) && reviewerIdentity !== plannedReviewerIdentity) {
        artifact.planned_reviewer_identity = plannedReviewerIdentity;
        artifact.reviewer_identity_resolved_at_utc = start.delegationStartedAtUtc;
    }
    recordTransitionAttestation(start, options);
}

function buildStartedReviewerCommands(
    { options, taskId, reviewType, repoRoot }: ReviewerLaunchGateRequest,
    reviewerIdentity: string,
    paths: { reviewContextPath: string; reviewerLaunchArtifactPath: string },
    { providerInvocationId, controllerInvocationId, attestationSource, launchInputAttestation }: ReviewerLaunchTransition
): { completeReviewerLaunch: string; recordReviewerLaunchFailed: string } {
    const launch = {
        repoRoot,
        taskId,
        reviewType,
        reviewerExecutionMode: 'delegated_subagent' as const,
        reviewerIdentity,
        ...paths,
        providerInvocationId: providerInvocationId || null,
        controllerInvocationId: controllerInvocationId || null
    };
    return {
        completeReviewerLaunch: buildCompleteReviewerLaunchCommand({
            ...launch,
            attestationSource,
            launchInputMode: launchInputAttestation.mode,
            launchInputArtifactPath: launchInputAttestation.artifactPath,
            launchInputSha256: launchInputAttestation.sha256,
            forkContext: options.forkContext === true,
            recordInvocation: true
        }),
        recordReviewerLaunchFailed: buildRecordReviewerLaunchFailedCommand({
            ...launch,
            failureReason: '<replace with provider/controller failure reason>'
        })
    };
}

/** Persist the started artifact and its telemetry as one transition; returns the published artifact digest. */
async function publishReviewerDelegationStart(
    repoRoot: string,
    reviewerIdentity: string,
    evidence: ReviewerLaunchTransitionEvidence,
    routing: ReviewerLaunchTransitionRouting,
    start: ReviewerLaunchTransition,
    attempt: { reviewerLaunchAttemptId: string; preparedLaunchArtifactSha256: string; recovering: boolean }
): Promise<string> {
    const { launchArtifactPath } = evidence;
    const { identity } = routing;
    const { reviewerLaunchAttemptId } = attempt;
    const findPersistedStartedEvent = (reviewerLaunchArtifactSha256: string) => findMatchingReviewerDelegationStartedEvent(
        readDependencyTimelineEvents(routing.timelinePath),
        {
            ...identity,
            reviewerLaunchAttemptId,
            launchBindingSha256: getStringField(start.artifact, 'launch_binding_sha256', 'launchBindingSha256'),
            preparedLaunchEventSha256: getStringField(
                start.artifact,
                'prepared_launch_event_sha256',
                'preparedLaunchEventSha256'
            ),
            reviewerLaunchArtifactSha256,
            providerInvocationId: start.providerInvocationId || start.controllerInvocationId,
            delegationStartedAtUtc: start.delegationStartedAtUtc,
            minSequenceExclusive: routing.routingEventSequence
        }
    );
    if (
        hasLaunchAttemptEvent(routing, 'REVIEWER_DELEGATION_STARTED', reviewerLaunchAttemptId)
        && !findPersistedStartedEvent(attempt.preparedLaunchArtifactSha256)
    ) {
        throw new Error(
            'Delegation start recovery found conflicting REVIEWER_DELEGATION_STARTED telemetry for the same immutable launch attempt. '
            + LOST_LAUNCH_CONTROL_RECOVERY
        );
    }
    const { startedArtifactSha256 } = await persistReviewerDelegationStartedTransition({
        artifactPath: launchArtifactPath,
        originalArtifactText: evidence.originalArtifactText,
        recoveryDigest: evidence.recoveryDigest,
        startedArtifact: start.artifact,
        recoveringPersistedDelegationStart: attempt.recovering,
        reviewType: identity.reviewType,
        hasMatchingStartedEvent: (artifactSha256) =>
            Boolean(findPersistedStartedEvent(artifactSha256)),
        emitStartedEvent: async (artifactSha256) => {
            const startedEvent = await emitReviewerDelegationStartedEventAsync(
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
                        reviewer_launch_artifact_sha256: artifactSha256,
                        reviewer_launch_input_artifact_path: normalizePath(evidence.launchInputArtifactPath),
                        ...buildTransitionEventFields(start),
                        review_tree_state_sha256: evidence.reviewTreeStateSha256 || null,
                        ...evidence.reviewExecutionBindings
                    }
                }
            );
            return Boolean(
                startedEvent
                && !taskEventAppendHasBlockingFailure(startedEvent, false)
            );
        }
    });
    return startedArtifactSha256;
}

function printReviewerDelegationStart(
    reviewType: string,
    reviewerIdentity: string,
    launchArtifact: { path: string; sha256: string; reviewerLaunchAttemptId: string },
    start: ReviewerLaunchTransition,
    commands: ReturnType<typeof buildStartedReviewerCommands>
): void {
    const { launchInputAttestation, providerInvocationId } = start;
    console.log(buildOperatorNextActionBlock({
        status: 'PASSED',
        gate: DELEGATION_START_GATE.name,
        action: 'Wait for delegated reviewer completion',
        reason: `Delegated reviewer start recorded for '${reviewType}'.`,
        command: commands.completeReviewerLaunch,
        detailsPath: launchArtifact.path,
        detailsHint: 'Delegation identity, invocation id, and launch-input evidence are listed below.'
    }).join('\n'));
    console.log('');
    console.log(`REVIEWER_DELEGATION_STARTED: ${reviewType}`);
    const { reviewer_provider } = readReviewerProviderModel(start.artifact);
    console.log(`ReviewerAttempt: ${formatReviewerAttempt(reviewer_provider, start.attestationSource)}`);
    console.log(`ReviewerIdentity: ${reviewerIdentity}`);
    console.log(`ReviewerLaunchAttemptId: ${launchArtifact.reviewerLaunchAttemptId}`);
    console.log(`LaunchArtifactPath: ${normalizePath(launchArtifact.path)}`);
    console.log(`LaunchArtifactSha256: ${launchArtifact.sha256}`);
    console.log(providerInvocationId
        ? `ProviderInvocationId: ${providerInvocationId}`
        : `ControllerInvocationId: ${start.controllerInvocationId}`);
    console.log(`DelegationStartedAtUtc: ${start.delegationStartedAtUtc}`);
    console.log(`LaunchInputMode: ${launchInputAttestation.mode}`);
    console.log(`LaunchInputSha256: ${launchInputAttestation.sha256}`);
    if (launchInputAttestation.artifactPath) {
        console.log(`LaunchInputArtifactPath: ${normalizePath(launchInputAttestation.artifactPath)}`);
    }
    console.log(`CompleteReviewerLaunchCommand: ${commands.completeReviewerLaunch}`);
    console.log(`RecordReviewerLaunchFailedCommand: ${commands.recordReviewerLaunchFailed}`);
    console.log('NextStep: check the receipt first. Only for fallback, pipe the exact final JSON to complete-reviewer-launch with --review-output-stdin and the assigned --review-output-path. Garda saves the report at the assigned path. If the reviewer returns a transport or runtime error without valid review output, run record-reviewer-launch-failed and do not run complete-reviewer-launch.');
}

async function recordReviewerDelegationStartInLane(
    request: ReviewerDelegationStartRequest,
    canonicalLaunchArtifactPath: string,
    deps: ReviewerDelegationStartedHandlerDependencies
): Promise<Record<string, unknown> | null> {
    const { options, taskId, reviewType, repoRoot } = request;
    const preflightPath = deps.resolveCanonicalPreflightArtifactPath(repoRoot, taskId);
    const contextPath = resolveExistingReviewContextPath(request, path.dirname(preflightPath));
    assertReviewerSubagentLaunchable(request);
    const reviewer = deps.parseReviewerIdentity(
        options,
        "ReviewerExecutionMode is required. Expected 'delegated_subagent'.",
        { requireResolvedIdentity: true }
    );
    const { reviewerIdentity } = reviewer;
    const invocation = parseStartedInvocation(options);
    const attestationSource = parseCleanLaunchAttestationSource(options);
    const evidence = await authenticateReviewerLaunchTransition(
        DELEGATION_START_GATE, request, { preflightPath, contextPath, canonicalLaunchArtifactPath }, deps
    );
    const { artifact: preparedArtifact, launchArtifactPath, recoveryDigest } = evidence;
    const recovering =
        getStringField(preparedArtifact, 'evidence_type', 'evidenceType', 'artifact_type', 'artifactType')
            === PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE
        && getStringField(preparedArtifact, 'attestation_state', 'attestationState')
            === 'delegation_started';
    if (recoveryDigest) assertReviewerLaunchPublicationRecovery('delegation_started', recovering);
    const plannedReviewerIdentity = requirePlannedIdentityOfStartedReviewer(preparedArtifact, reviewerIdentity);
    const routing = authenticateTransitionRouting(
        DELEGATION_START_GATE, request, reviewer, plannedReviewerIdentity, evidence.contextSha256, deps
    );
    assertLaunchReadyForStart(reviewerIdentity, evidence, routing, recovering, deps);
    const preparedLaunchArtifactSha256 = recoveryDigest?.sha256 ?? (fileSha256(launchArtifactPath) || '');
    if (recovering) assertDelegationStartRecoveryMatches(preparedArtifact, invocation, attestationSource, request.reviewerProviderModel);
    const start = createReviewerDelegationStart(preparedArtifact, {
        ...invocation,
        attestationSource,
        launchInputAttestation: attestTransitionLaunchInput(request, evidence, preparedLaunchArtifactSha256, deps)
    }, reviewerIdentity, recovering);
    const launchPaths = { reviewContextPath: contextPath, reviewerLaunchArtifactPath: launchArtifactPath };
    if (!recovering) {
        recordStartedReviewer(start, request, plannedReviewerIdentity, reviewerIdentity);
        start.artifact.record_invocation_command = deps.buildRecordReviewInvocationCommand({
            repoRoot,
            taskId,
            reviewType,
            reviewerExecutionMode: 'delegated_subagent',
            reviewerIdentity,
            ...launchPaths
        });
    }
    const commands = buildStartedReviewerCommands(request, reviewerIdentity, launchPaths, start);
    start.artifact.complete_reviewer_launch_command = commands.completeReviewerLaunch;
    const reviewerLaunchAttemptId = getStringField(
        preparedArtifact,
        'reviewer_launch_attempt_id',
        'reviewerLaunchAttemptId'
    );
    // Validate the early submission under the lane lock before publishing any start evidence.
    const submitted = submittedOutputDigest(repoRoot, getStringField(start.artifact, 'review_output_path'));
    const startedLaunchArtifactSha256 = await publishReviewerDelegationStart(
        repoRoot, reviewerIdentity, evidence, routing, start,
        { reviewerLaunchAttemptId, preparedLaunchArtifactSha256, recovering }
    );
    if (submitted) return start.artifact;
    printReviewerDelegationStart(reviewType, reviewerIdentity, {
        path: launchArtifactPath, sha256: startedLaunchArtifactSha256, reviewerLaunchAttemptId
    }, start, commands);
    return null;
}

export function createReviewerDelegationStartedHandler(deps: ReviewerDelegationStartedHandlerDependencies) {
    return async function handleRecordReviewerDelegationStarted(gateArgv: string[]): Promise<void> {
        const request = parseReviewerDelegationStartRequest(gateArgv);
        const { taskId, reviewType, repoRoot } = request;
        assertReviewLifecycleGuard(repoRoot, taskId, 'record-reviewer-delegation-started', 'review_phase');
        const canonicalLaunchArtifactPath = deps.resolveReviewerLaunchArtifactPathForWrite({
            repoRoot,
            taskId,
            reviewType,
            artifactPathValue: undefined
        });
        const submitted = await withReviewerLaunchLaneTransaction(canonicalLaunchArtifactPath, () => recordReviewerDelegationStartInLane(
            request, canonicalLaunchArtifactPath, deps
        ));
        if (submitted) {
            const { finishSubmittedReview } = await import('../../task-composite/reviewer-submission');
            await finishSubmittedReview(request, submitted);
        }
    };
}
