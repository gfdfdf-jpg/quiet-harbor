import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    assertReviewLifecycleGuard,
    assertValidTaskId,
    fileSha256,
    gateHelpers,
    normalizePath,
    resolveCanonicalReviewContextPath
} from './review-launch-entrypoints';
import { parseOptions, normalizePathValue } from '../../cli-helpers';
import { type ParsedOptionsRecord } from '../../shared-command-utils';
import { LOST_LAUNCH_CONTROL_RECOVERY } from '../../../../gates/review/review-artifact-recovery';
import { buildOperatorNextActionBlock } from '../../../../gates/shared/operator-action-output';
import { readDependencyTimelineEvents } from '../result/review-dependency-timeline';
import { describeUnusedReviewOutput } from '../result/review-unused-output';
import { resolveTaskOwnedReviewerScratchArtifactPath } from './review-artifact-path-support';
import {
    getReviewerLaunchLaneReservationPath,
    withReviewerLaunchLaneTransaction
} from './reviewer-launch-lane-transaction';
import {
    getStringField,
    isValidUtcIso8601Timestamp
} from './review-launch-artifact-fields';
import {
    assertAuthenticatedDelegationStart,
    assertNoConflictingLaunchFailure,
    assertTaskTimelineIntegrity,
    type ReviewerLaunchFailure
} from './review-launch-failure-evidence';
import { publishReviewerLaunchFailure, type StartedLaunchArtifact } from './review-launch-failed-publication';
import {
    assertArtifactReviewLaneEvidence,
    assertArtifactReviewLaneEvidenceMatchesAuthority,
    assertCanonicalReviewTypeId,
    resolveAuthenticatedReviewLaneContract
} from '../review-lane-contract';
import {
    assertReviewExecutionRuntimeBindings,
    readReviewExecutionRuntimeBindings,
    resolveReviewExecutionRuntimeBindings,
    type ReviewExecutionRuntimeBindings
} from '../context/review-context-runtime-validation';
import type { ParsedReviewerIdentity } from './reviewer-identity-options';
import type { ReviewerLaunchGateRequest } from './reviewer-launch-gate-context';
import type { ReviewerLaunchInvocation } from './reviewer-launch-transition';

export { persistReviewerLaunchFailedTransition } from './review-launch-failed-publication';

export interface ReviewerLaunchFailedHandlerDependencies {
    parseReviewerIdentity: typeof import('../index').parseReviewerIdentity;
    readJsonFile: typeof import('../index').readJsonFile;
    resolveCanonicalPreflightArtifactPath: typeof import('../index').resolveCanonicalPreflightArtifactPath;
    resolveReviewerLaunchArtifactPathForWrite: typeof import('../index').resolveReviewerLaunchArtifactPathForWrite;
    resolveReviewerLaunchInputArtifactPath: typeof import('../index').resolveReviewerLaunchInputArtifactPath;
}

interface ReviewerLaunchFailureRequest extends ReviewerLaunchGateRequest {
    readonly reviewer: ParsedReviewerIdentity;
    readonly invocation: ReviewerLaunchInvocation;
    readonly failureReason: string;
}

function parseReviewerLaunchFailureRequest(
    gateArgv: string[],
    parseReviewerIdentity: ReviewerLaunchFailedHandlerDependencies['parseReviewerIdentity']
): ReviewerLaunchFailureRequest {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--review-type': { key: 'reviewType', type: 'string' },
        '--review-context-path': { key: 'reviewContextPath', type: 'string' },
        '--reviewer-execution-mode': { key: 'reviewerExecutionMode', type: 'string' },
        '--reviewer-identity': { key: 'reviewerIdentity', type: 'string' },
        '--reviewer-launch-artifact-path': { key: 'reviewerLaunchArtifactPath', type: 'string' },
        '--provider-invocation-id': { key: 'providerInvocationId', type: 'string' },
        '--controller-invocation-id': { key: 'controllerInvocationId', type: 'string' },
        '--failure-reason': { key: 'failureReason', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    const { options: rawOptions } = parseOptions(gateArgv, defs, { allowPositionals: false });
    const options = rawOptions as ParsedOptionsRecord;
    const taskId = assertValidTaskId(options.taskId);
    const reviewType = assertCanonicalReviewTypeId(options.reviewType);
    const failureReason = String(options.failureReason || '').trim();
    if (failureReason.length < 12 || /^<[^<>]*>$/u.test(failureReason)) {
        throw new Error('FailureReason must explain the provider/controller launch failure in at least 12 characters.');
    }
    const reviewer = parseReviewerIdentity(
        options,
        "ReviewerExecutionMode is required. Expected 'delegated_subagent'.",
        { requireResolvedIdentity: true }
    );
    const providerInvocationId = String(options.providerInvocationId || '').trim();
    const controllerInvocationId = String(options.controllerInvocationId || '').trim();
    if (!providerInvocationId && !controllerInvocationId) {
        throw new Error('ProviderInvocationId or ControllerInvocationId is required for explicit failed-launch recovery.');
    }
    if (providerInvocationId && controllerInvocationId) {
        throw new Error('Provide either --provider-invocation-id or --controller-invocation-id, not both.');
    }
    return {
        options,
        taskId,
        reviewType,
        failureReason,
        reviewer,
        invocation: { providerInvocationId, controllerInvocationId },
        repoRoot: normalizePathValue(options.repoRoot || '.')
    };
}

type UnusedReviewOutput = ReturnType<typeof describeUnusedReviewOutput>;

/** The control files of a started attempt as they are on disk. */
interface StartedLaunchControlFiles extends StartedLaunchArtifact {
    readonly contextPath: string;
    readonly preflightPath: string;
    readonly launchInputArtifact: Record<string, unknown>;
    readonly laneReservation: Record<string, unknown>;
}

function readStartedLaunchControlFiles(
    { options, taskId, reviewType, repoRoot }: ReviewerLaunchGateRequest,
    canonicalLaunchArtifactPath: string,
    deps: ReviewerLaunchFailedHandlerDependencies
): StartedLaunchControlFiles {
    const { readJsonFile } = deps;
    const preflightPath = deps.resolveCanonicalPreflightArtifactPath(repoRoot, taskId);
    const contextPath = resolveCanonicalReviewContextPath({
        reviewsRoot: path.dirname(preflightPath),
        taskId,
        reviewType,
        explicitPath: options.reviewContextPath ? String(options.reviewContextPath) : '',
        repoRoot
    });
    const launchArtifactPath = deps.resolveReviewerLaunchArtifactPathForWrite({
        repoRoot,
        taskId,
        reviewType,
        artifactPathValue: options.reviewerLaunchArtifactPath
    });
    const launchInputArtifactPath = resolveTaskOwnedReviewerScratchArtifactPath({
        repoRoot,
        taskId,
        artifactPath: deps.resolveReviewerLaunchInputArtifactPath(launchArtifactPath),
        label: 'Reviewer launch input artifact'
    });
    if (!fs.existsSync(launchArtifactPath) || !fs.statSync(launchArtifactPath).isFile()) {
        throw new Error(`Reviewer launch artifact not found: ${normalizePath(launchArtifactPath)}. ${LOST_LAUNCH_CONTROL_RECOVERY}`);
    }
    const originalArtifactText = fs.readFileSync(launchArtifactPath, 'utf8');
    const artifact = readJsonFile(launchArtifactPath, 'Reviewer launch artifact');
    const launchInputArtifact = readJsonFile(
        launchInputArtifactPath,
        'Reviewer launch input artifact'
    );
    const laneReservationPath = resolveTaskOwnedReviewerScratchArtifactPath({
        repoRoot,
        taskId,
        artifactPath: getReviewerLaunchLaneReservationPath(canonicalLaunchArtifactPath),
        label: 'Reviewer launch lane reservation'
    });
    const laneReservation = readJsonFile(
        laneReservationPath,
        'Reviewer launch lane reservation'
    );
    return {
        contextPath,
        preflightPath,
        launchArtifactPath,
        originalArtifactText,
        artifact,
        launchInputArtifact,
        laneReservation
    };
}

function authenticateStartedLaunchLane(
    { contextPath, preflightPath, artifact, launchInputArtifact, laneReservation }: StartedLaunchControlFiles,
    reviewType: string,
    readJsonFile: ReviewerLaunchFailedHandlerDependencies['readJsonFile']
): { isLaneContractCurrent: boolean; reviewExecutionBindings: ReviewExecutionRuntimeBindings } {
    let reviewLaneContract: ReturnType<typeof resolveAuthenticatedReviewLaneContract> | null = null;
    let currentReviewExecutionBindings: ReviewExecutionRuntimeBindings | null = null;
    // A started attempt can outlive the context that prepared it: lost, or rebuilt for newer code. Its provider-owned
    // start event then authenticates the immutable launch artifact before attempt-bound fallback.
    if (fileSha256(contextPath) === getStringField(artifact, 'review_context_sha256', 'reviewContextSha256').toLowerCase()) {
        try {
            const reviewContext = readJsonFile(contextPath, 'Review context artifact');
            currentReviewExecutionBindings = resolveReviewExecutionRuntimeBindings(reviewContext);
            reviewLaneContract = resolveAuthenticatedReviewLaneContract({
                preflight: readJsonFile(preflightPath, 'Preflight artifact'),
                reviewContext,
                reviewType
            });
        } catch {
            // The preflight can be lost or replaced as well.
        }
    }
    if (reviewLaneContract) {
        assertArtifactReviewLaneEvidence(artifact, reviewLaneContract, 'Reviewer launch artifact');
        assertArtifactReviewLaneEvidence(
            launchInputArtifact,
            reviewLaneContract,
            'Reviewer launch input artifact'
        );
        assertArtifactReviewLaneEvidence(
            laneReservation,
            reviewLaneContract,
            'Reviewer launch lane reservation'
        );
    }
    const reviewExecutionBindings = readReviewExecutionRuntimeBindings(
        artifact,
        'Reviewer launch artifact'
    );
    if (currentReviewExecutionBindings) {
        assertReviewExecutionRuntimeBindings(
            artifact,
            currentReviewExecutionBindings,
            'Reviewer launch artifact'
        );
    }
    assertReviewExecutionRuntimeBindings(
        launchInputArtifact,
        reviewExecutionBindings,
        'Reviewer launch input artifact'
    );
    assertReviewExecutionRuntimeBindings(
        laneReservation,
        reviewExecutionBindings,
        'Reviewer launch lane reservation'
    );
    return { isLaneContractCurrent: reviewLaneContract !== null, reviewExecutionBindings };
}

function assertLaunchArtifactNamesReviewer(
    artifact: Record<string, unknown>,
    { taskId, reviewType, repoRoot, reviewer }: ReviewerLaunchFailureRequest,
    contextPath: string
): void {
    if (getStringField(artifact, 'task_id', 'taskId') !== taskId) {
        throw new Error('Reviewer launch artifact task_id does not match the requested task.');
    }
    if (getStringField(artifact, 'review_type', 'reviewType').toLowerCase() !== reviewType) {
        throw new Error('Reviewer launch artifact review_type does not match the requested lane.');
    }
    if (getStringField(artifact, 'reviewer_execution_mode', 'reviewerExecutionMode') !== reviewer.reviewerExecutionMode) {
        throw new Error('Reviewer launch artifact execution mode does not match failed-launch recovery input.');
    }
    if (getStringField(artifact, 'reviewer_identity', 'reviewerIdentity') !== reviewer.reviewerIdentity) {
        throw new Error('Reviewer launch artifact identity does not match failed-launch recovery input.');
    }
    const artifactContextPath = getStringField(artifact, 'review_context_path', 'reviewContextPath');
    const comparablePath = (value: string): string => {
        const absolutePath = path.isAbsolute(value) ? value : path.resolve(repoRoot, value);
        const normalizedPath = normalizePath(path.resolve(absolutePath));
        return process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
    };
    if (!artifactContextPath || comparablePath(artifactContextPath) !== comparablePath(contextPath)) {
        throw new Error('Reviewer launch artifact review context path does not match the requested canonical context.');
    }
}

/** A persisted failure is republished as it is, so its reason, time and recorder must be the ones this gate wrote. */
function readPersistedLaunchFailedAtUtc(artifact: Record<string, unknown>, failureReason: string): string {
    if (getStringField(artifact, 'launch_failure_reason', 'launchFailureReason') !== failureReason) {
        throw new Error(
            'Failed-launch recovery reason must exactly match the durable failed launch artifact.'
        );
    }
    const persistedLaunchFailedAtUtc = getStringField(
        artifact,
        'launch_failed_at_utc',
        'launchFailedAtUtc'
    );
    if (!isValidUtcIso8601Timestamp(persistedLaunchFailedAtUtc)) {
        throw new Error(
            'Recoverable failed launch artifact is missing a valid immutable launch_failed_at_utc.'
        );
    }
    if (
        getStringField(artifact, 'launch_failure_recorded_by', 'launchFailureRecordedBy')
        !== 'record-reviewer-launch-failed'
    ) {
        throw new Error(
            'Recoverable failed launch artifact has an invalid immutable launch_failure_recorded_by.'
        );
    }
    return persistedLaunchFailedAtUtc;
}

/** Resolve the failure from the immutable fields of the attempt; a caller may only name the attempt and the reason. */
function resolveReviewerLaunchFailure(
    request: ReviewerLaunchFailureRequest,
    artifact: Record<string, unknown>,
    contextPath: string
): ReviewerLaunchFailure {
    const { taskId, reviewType, reviewer, failureReason } = request;
    const { providerInvocationId, controllerInvocationId } = request.invocation;
    const attestationState = getStringField(artifact, 'attestation_state', 'attestationState');
    const isPersisted = attestationState === 'launch_failed';
    if (attestationState !== 'delegation_started' && !isPersisted) {
        throw new Error(
            `record-reviewer-launch-failed requires attestation_state 'delegation_started' or a recoverable ` +
            `'launch_failed' artifact, got '${attestationState || 'missing'}'.`
        );
    }
    assertLaunchArtifactNamesReviewer(artifact, request, contextPath);
    const reviewContextSha256 = getStringField(artifact, 'review_context_sha256', 'reviewContextSha256').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(reviewContextSha256)) {
        throw new Error('Reviewer launch artifact is missing a valid immutable review_context_sha256.');
    }
    const reviewerLaunchAttemptId = getStringField(
        artifact,
        'reviewer_launch_attempt_id',
        'reviewerLaunchAttemptId'
    );
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(reviewerLaunchAttemptId)) {
        throw new Error('Reviewer launch artifact is missing a valid immutable reviewer_launch_attempt_id.');
    }
    const artifactProviderInvocationId = getStringField(artifact, 'provider_invocation_id', 'providerInvocationId');
    const artifactControllerInvocationId = getStringField(artifact, 'controller_invocation_id', 'controllerInvocationId');
    if (providerInvocationId !== artifactProviderInvocationId || controllerInvocationId !== artifactControllerInvocationId) {
        throw new Error('Failed-launch invocation identity must exactly match the delegation-started attempt.');
    }
    const launchFailedAtUtc = isPersisted
        ? readPersistedLaunchFailedAtUtc(artifact, failureReason)
        : new Date().toISOString();
    const routingEventSha256 = getStringField(
        artifact,
        'routing_event_sha256',
        'routingEventSha256'
    ).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(routingEventSha256)) {
        throw new Error('Reviewer launch artifact is missing a valid immutable routing_event_sha256.');
    }
    const delegationStartedAtUtc = getStringField(
        artifact,
        'delegation_started_at_utc',
        'delegationStartedAtUtc'
    );
    if (!isValidUtcIso8601Timestamp(delegationStartedAtUtc)) {
        throw new Error('Reviewer launch artifact is missing a valid immutable delegation_started_at_utc.');
    }
    return {
        identity: {
            taskId,
            reviewType,
            reviewerExecutionMode: reviewer.reviewerExecutionMode,
            reviewerIdentity: reviewer.reviewerIdentity,
            reviewContextSha256,
            routingEventSha256
        },
        reviewerLaunchAttemptId,
        providerInvocationId,
        controllerInvocationId,
        delegationStartedAtUtc,
        launchFailedAtUtc,
        failureReason,
        isPersisted
    };
}

function printReviewerLaunchFailure(
    repoRoot: string,
    launchArtifactPath: string,
    failedArtifactSha256: string,
    { identity: { taskId, reviewType, reviewerIdentity }, reviewerLaunchAttemptId, launchFailedAtUtc }: ReviewerLaunchFailure,
    unusedOutput: UnusedReviewOutput
): void {
    const navigatorCommand = `${gateHelpers.isOrchestratorSourceCheckout(repoRoot)
        ? 'node bin/garda.js'
        : 'node garda-agent-orchestrator/bin/garda.js'} next-step "${taskId}" --repo-root "."`;
    console.log(buildOperatorNextActionBlock({
        status: 'PASSED',
        gate: 'record-reviewer-launch-failed',
        action: 'Restart the failed reviewer launch cycle',
        reason: `Immutable reviewer launch attempt '${reviewerLaunchAttemptId}' was terminally marked failed.`,
        command: navigatorCommand,
        detailsPath: launchArtifactPath,
        detailsHint: 'The failed attempt remains preserved and cannot be completed or reused.'
    }).join('\n'));
    console.log('');
    console.log(`REVIEWER_LAUNCH_FAILED: ${reviewType}`);
    console.log(`ReviewerIdentity: ${reviewerIdentity}`);
    console.log(`ReviewerLaunchAttemptId: ${reviewerLaunchAttemptId}`);
    console.log(`LaunchArtifactPath: ${normalizePath(launchArtifactPath)}`);
    console.log(`LaunchArtifactSha256: ${failedArtifactSha256}`);
    console.log(`LaunchFailedAtUtc: ${launchFailedAtUtc}`);
    if (unusedOutput.unused_review_output_status) {
        console.log(`UnusedReviewOutput: ${unusedOutput.unused_review_output_status}, verdict ${unusedOutput.unused_review_output_verdict ?? 'n/a'}, SHA-256 ${unusedOutput.unused_review_output_sha256 ?? 'unavailable'}. It is not a review result.`);
    }
    console.log(`NextStep: ${navigatorCommand}`);
}

async function recordReviewerLaunchFailureInLane(
    request: ReviewerLaunchFailureRequest,
    canonicalLaunchArtifactPath: string,
    deps: ReviewerLaunchFailedHandlerDependencies
): Promise<void> {
    const { taskId, reviewType, repoRoot } = request;
    const control = readStartedLaunchControlFiles(request, canonicalLaunchArtifactPath, deps);
    const { artifact, launchArtifactPath } = control;
    const { isLaneContractCurrent, reviewExecutionBindings } =
        authenticateStartedLaunchLane(control, reviewType, deps.readJsonFile);
    const failure = resolveReviewerLaunchFailure(request, artifact, control.contextPath);
    const timelinePath = gateHelpers.joinOrchestratorPath(
        repoRoot,
        path.join('runtime', 'task-events', `${taskId}.jsonl`)
    );
    assertTaskTimelineIntegrity(timelinePath, taskId, reviewType);
    const timelineEvents = readDependencyTimelineEvents(timelinePath);
    assertAuthenticatedDelegationStart(timelineEvents, launchArtifactPath, artifact, failure);
    if (!isLaneContractCurrent) {
        assertArtifactReviewLaneEvidenceMatchesAuthority(
            artifact,
            control.launchInputArtifact,
            'Reviewer launch input artifact'
        );
        assertArtifactReviewLaneEvidenceMatchesAuthority(
            artifact,
            control.laneReservation,
            'Reviewer launch lane reservation'
        );
    }
    assertNoConflictingLaunchFailure(timelineEvents, launchArtifactPath, failure);
    const unusedOutput = describeUnusedReviewOutput(getStringField(artifact, 'review_output_path', 'reviewOutputPath'),
        { repoRoot, taskId, reviewType, contextPath: control.contextPath, preflightPath: control.preflightPath });
    const failedArtifactSha256 = await publishReviewerLaunchFailure(
        repoRoot, control, failure, unusedOutput, reviewExecutionBindings, timelinePath, timelineEvents
    );
    printReviewerLaunchFailure(repoRoot, launchArtifactPath, failedArtifactSha256, failure, unusedOutput);
}

export function createReviewerLaunchFailedHandler(deps: ReviewerLaunchFailedHandlerDependencies) {
    return async function handleRecordReviewerLaunchFailed(gateArgv: string[]): Promise<void> {
        const request = parseReviewerLaunchFailureRequest(gateArgv, deps.parseReviewerIdentity);
        const { taskId, reviewType, repoRoot } = request;
        assertReviewLifecycleGuard(repoRoot, taskId, 'record-reviewer-launch-failed', 'review_phase');
        const canonicalLaunchArtifactPath = deps.resolveReviewerLaunchArtifactPathForWrite({
            repoRoot,
            taskId,
            reviewType,
            artifactPathValue: undefined
        });
        return await withReviewerLaunchLaneTransaction(canonicalLaunchArtifactPath, () => recordReviewerLaunchFailureInLane(
            request, canonicalLaunchArtifactPath, deps
        ));
    };
}
