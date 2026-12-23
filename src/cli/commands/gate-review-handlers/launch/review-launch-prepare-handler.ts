import * as fs from 'node:fs';
import * as path from 'node:path';
import { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import { assertFreshReviewPolicyInputs, hasExplicitTaskDepth } from '../../../../gates/required-reviews/required-reviews-check-contracts';
import type { ReviewCoverageContract } from '../../../../gates/review/review-coverage-ledger';
import type { ReviewRemediationReviewContract } from '../../../../gates/review-remediation/review-remediation-review-contract';
import { buildReviewerFindingsOutputTemplateJson } from '../../../../gates/review/reviewer-findings-prompt-contract';
import type { SupersededReviewerLaunchArtifactSnapshot } from './review-launch-artifact-fields';
import {
    buildReviewReceiptReviewerProvenance,
    assertReviewLifecycleGuard,
    assertRequiredUpstreamReviewDependencies,
    assertReviewTreeStateFresh,
    assertValidTaskId,
    fileSha256,
    gateHelpers,
    normalizeCompatibilityReviewerExecutionMode,
    normalizePath,
    resolveCanonicalReviewContextPath,
    resolveReviewerPromptArtifactBinding,
    type ReviewDependencyTimelineEvent
} from './review-launch-entrypoints';
import { bindReviewerHandoffInputsOrRecordRejection } from './reviewer-handoff-input-rejection';
import {
    getReviewerLaunchLaneReservationPath,
    withReviewerLaunchLaneTransaction
} from './reviewer-launch-lane-transaction';
import { parseOptions, normalizePathValue } from '../../cli-helpers';
import { type ParsedReviewerIdentity, resolveReviewerIdentityOption } from './reviewer-identity-options';
import { type ParsedOptionsRecord } from '../../shared-command-utils';
import { readDependencyTimelineEvents } from '../result/review-dependency-timeline';
import {
    assertCanonicalReviewTypeId,
    resolveAuthenticatedReviewLaneContract
} from '../review-lane-contract';
import {
    resolveReviewExecutionRuntimeBindings
} from '../context/review-context-runtime-validation';
import {
    createReviewerLaunchAttempt,
    type ReviewerLaunchBinding,
    type ReviewerLaunchInputs
} from './reviewer-launch-attempt';
import {
    assertExistingReviewerLaunchFinished,
    readReviewerLaunchLaneState,
    resolveReviewerLaunchAttemptId,
    type ReviewerLaunchLane,
    type ReviewerLaunchLaneStateDependencies
} from './reviewer-launch-lane-state';
import {
    printCurrentReviewerLaunch,
    printPublishedReviewerLaunch,
    type ReviewerLaunchOutputDependencies
} from './reviewer-launch-output';
import {
    publishReviewerLaunch,
    type ReviewerLaunchPublicationDependencies
} from './reviewer-launch-publication';
import {
    reconcileExistingReviewerLaunch,
    supersedeExistingReviewerLaunch,
    type ReviewerLaunchRecoveryDependencies
} from './reviewer-launch-recovery';

export type PrepareReviewerLaunchHandler = (gateArgv: string[]) => Promise<void>;
export type PrepareReviewerLaunchDependencyOptions = Parameters<
    typeof assertRequiredUpstreamReviewDependencies
>[0];

export function assertPrepareReviewerLaunchDependencyReadiness(
    options: PrepareReviewerLaunchDependencyOptions
): void {
    assertRequiredUpstreamReviewDependencies(options);
}

// Keep prepare-reviewer-launch dependency injection explicit: each launch step declares what it needs, and only the
// dependencies of this handler itself are listed here.
export interface PrepareReviewerLaunchHandlerDependencies extends
    ReviewerLaunchLaneStateDependencies,
    ReviewerLaunchRecoveryDependencies,
    ReviewerLaunchPublicationDependencies,
    ReviewerLaunchOutputDependencies {
    assertExplicitReviewContextRuntimeIdentity: typeof import('../index').assertExplicitReviewContextRuntimeIdentity;
    assertReviewContextContractOrThrow: typeof import('../index').assertReviewContextContractOrThrow;
    assertRoutingCompatibility: typeof import('../index').assertRoutingCompatibility;
    buildReviewerLaunchBindingSha256: typeof import('../index').buildReviewerLaunchBindingSha256;
    findMatchingRoutingEvent: typeof import('../index').findMatchingRoutingEvent;
    getReviewTreeStateLaunchSummary: typeof import('../index').getReviewTreeStateLaunchSummary;
    getReviewTreeStateSha256: typeof import('../index').getReviewTreeStateSha256;
    getReviewerScopedDiffHandoffPaths: typeof import('../index').getReviewerScopedDiffHandoffPaths;
    parseReviewerIdentity: typeof import('../index').parseReviewerIdentity;
    resolveCanonicalPreflightArtifactPath: typeof import('../index').resolveCanonicalPreflightArtifactPath;
    resolveProviderLaunchMetadata: typeof import('../index').resolveProviderLaunchMetadata;
    resolveReviewerHandoffBindings: typeof import('../index').resolveReviewerHandoffBindings;
    resolveReviewerLaunchInputArtifactPath: typeof import('../index').resolveReviewerLaunchInputArtifactPath;
}

interface PrepareReviewerLaunchRequest {
    readonly options: ParsedOptionsRecord;
    readonly taskId: string;
    readonly reviewType: string;
    readonly repoRoot: string;
}

function parsePrepareReviewerLaunchRequest(gateArgv: string[]): PrepareReviewerLaunchRequest {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--review-type': { key: 'reviewType', type: 'string' },
        '--review-context-path': { key: 'reviewContextPath', type: 'string' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--reviewer-execution-mode': { key: 'reviewerExecutionMode', type: 'string' },
        '--reviewer-identity': { key: 'reviewerIdentity', type: 'string' },
        '--reviewer-fallback-reason': { key: 'reviewerFallbackReason', type: 'string' },
        '--reviewer-launch-artifact-path': { key: 'reviewerLaunchArtifactPath', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    const { options: rawOptions } = parseOptions(gateArgv, defs, { allowPositionals: false });
    const options = rawOptions as ParsedOptionsRecord;
    const taskId = assertValidTaskId(options.taskId);
    const reviewType = assertCanonicalReviewTypeId(options.reviewType);
    return { options, taskId, reviewType, repoRoot: normalizePathValue(options.repoRoot || '.') };
}

/** The reviewer must be the one record-review-routing bound to this context in the current cycle. */
function requireRecordedRouting(
    reviewType: string,
    { reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason }: ParsedReviewerIdentity,
    currentRouting: Record<string, unknown> | null,
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    deps: PrepareReviewerLaunchHandlerDependencies
): { sequence: number; eventSha256: string; taskSequence: number } {
    const currentExecutionMode = normalizeCompatibilityReviewerExecutionMode(currentRouting?.actual_execution_mode);
    const currentReviewerSessionId = currentRouting?.reviewer_session_id != null
        ? String(currentRouting.reviewer_session_id).trim()
        : '';
    if (currentExecutionMode !== reviewerExecutionMode || currentReviewerSessionId !== reviewerIdentity) {
        throw new Error(
            `Reviewer launch preparation requires review-context routing metadata for '${reviewType}' ` +
            `to match reviewer '${reviewerIdentity}' and execution mode '${reviewerExecutionMode}'. ` +
            'Run record-review-routing first.'
        );
    }
    const routingEvent = deps.findMatchingRoutingEvent(
        timelineEvents,
        reviewType,
        reviewerExecutionMode,
        reviewerIdentity,
        reviewerFallbackReason
    );
    if (!routingEvent) {
        throw new Error(
            `Reviewer launch preparation requires current-cycle REVIEWER_DELEGATION_ROUTED telemetry for '${reviewType}' ` +
            `and reviewer '${reviewerIdentity}'.`
        );
    }
    const routingEventProvenance = buildReviewReceiptReviewerProvenance(routingEvent.event_type, routingEvent.integrity);
    if (!routingEventProvenance) {
        throw new Error(
            `Reviewer launch preparation requires integrity-backed REVIEWER_DELEGATION_ROUTED telemetry for '${reviewType}'.`
        );
    }
    return {
        sequence: routingEvent.sequence,
        eventSha256: routingEventProvenance.event_sha256,
        taskSequence: routingEventProvenance.task_sequence
    };
}

/** Load the review context and prove that it, its upstream reviews and its reviewer routing are current. */
async function authenticateLaunchContext(
    { options, taskId, reviewType, repoRoot }: PrepareReviewerLaunchRequest,
    deps: PrepareReviewerLaunchHandlerDependencies
) {
    const preflightPath = deps.resolveCanonicalPreflightArtifactPath(repoRoot, taskId);
    const reviewsRoot = path.dirname(preflightPath);
    const contextPath = resolveCanonicalReviewContextPath({
        reviewsRoot,
        taskId,
        reviewType,
        explicitPath: options.reviewContextPath ? String(options.reviewContextPath) : '',
        repoRoot
    });
    if (!fs.existsSync(contextPath) || !fs.statSync(contextPath).isFile()) {
        throw new Error(`Review context artifact not found: ${normalizePath(contextPath)}. Run next-step to recover through fresh ordered reviews; do not reconstruct authenticated context by hand.`);
    }
    const reviewerIdentity = resolveReviewerIdentityOption(options, taskId, reviewType);
    const { reviewerExecutionMode, reviewerFallbackReason } = deps.parseReviewerIdentity(
        {
            ...options,
            reviewerIdentity
        },
        "ReviewerExecutionMode is required. Expected 'delegated_subagent'.",
        { allowPlannedIdentity: true }
    );
    const reviewContext = JSON.parse(fs.readFileSync(contextPath, 'utf8')) as Record<string, unknown>;
    const preflightPayload = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
    const preflightSha256 = fileSha256(preflightPath);
    const timelinePath = gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
    const timelineEvents = readDependencyTimelineEvents(timelinePath);
    await bindReviewerHandoffInputsOrRecordRejection({
        repoRoot, taskId, reviewType, contextPath, gateName: 'prepare-reviewer-launch',
        contextSha256: () => fileSha256(contextPath) || ''
    }, () => assertPrepareReviewerLaunchDependencyReadiness({
        taskId,
        preflightPath,
        preflightPayload,
        reviewType,
        timelineEvents,
        taskModePath: String(options.taskModePath || '').trim()
    }));
    deps.assertReviewContextContractOrThrow({
        taskId,
        reviewType,
        contextPath,
        reviewContext,
        preflightPath,
        preflightSha256,
        preflightPayload,
        requireStrictBindingMetadata: !!options.reviewContextPath,
        repoRoot
    });
    const reviewExecutionBindings = resolveReviewExecutionRuntimeBindings(reviewContext);
    const reviewLaneContract = resolveAuthenticatedReviewLaneContract({
        preflight: preflightPayload,
        reviewContext,
        reviewType
    });
    assertReviewTreeStateFresh({
        repoRoot,
        reviewContext,
        contextPath,
        gateName: 'prepare-reviewer-launch'
    });
    const currentRouting = reviewContext.reviewer_routing
        && typeof reviewContext.reviewer_routing === 'object'
        && !Array.isArray(reviewContext.reviewer_routing)
        ? reviewContext.reviewer_routing as Record<string, unknown>
        : null;
    const runtimeIdentity = deps.assertExplicitReviewContextRuntimeIdentity({
        repoRoot,
        taskId,
        reviewType,
        contextPath,
        reviewerRouting: currentRouting,
        taskModePath: String(options.taskModePath || '').trim()
    });
    deps.assertRoutingCompatibility({
        reviewType,
        runtimeIdentity,
        currentRouting,
        reviewerExecutionMode,
        reviewerFallbackReason
    });
    const routing = requireRecordedRouting(
        reviewType,
        { reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason },
        currentRouting,
        timelineEvents,
        deps
    );
    const contextSha256 = fileSha256(contextPath);
    if (!contextSha256) {
        throw new Error(`Reviewer launch preparation requires a hashable review-context artifact: ${normalizePath(contextPath)}.`);
    }
    return {
        contextPath,
        contextSha256,
        reviewContext,
        timelinePath,
        timelineEvents,
        reviewExecutionBindings,
        reviewLaneContract,
        runtimeIdentity,
        reviewerExecutionMode,
        reviewerIdentity,
        routing
    };
}

type AuthenticatedLaunchContext = Awaited<ReturnType<typeof authenticateLaunchContext>>;

async function resolveReviewerLaunchInputs(
    { taskId, reviewType, repoRoot }: PrepareReviewerLaunchRequest,
    { contextPath, contextSha256, reviewContext }: AuthenticatedLaunchContext,
    deps: PrepareReviewerLaunchHandlerDependencies
): Promise<ReviewerLaunchInputs> {
    const { promptBinding, handoffBindings } = await bindReviewerHandoffInputsOrRecordRejection({
        repoRoot,
        taskId,
        reviewType,
        contextPath,
        contextSha256,
        gateName: 'prepare-reviewer-launch',
        reviewContext
    }, () => {
        const bindingOptions = { repoRoot, contextPath, reviewContext, gateName: 'prepare-reviewer-launch' };
        return {
            promptBinding: resolveReviewerPromptArtifactBinding(bindingOptions),
            handoffBindings: deps.resolveReviewerHandoffBindings(bindingOptions)
        };
    });
    const scopedDiffHandoffPaths = deps.getReviewerScopedDiffHandoffPaths(repoRoot, reviewContext);
    const reviewTreeStateSha256 = deps.getReviewTreeStateSha256(reviewContext);
    const reportTemplateJson = buildReviewerFindingsOutputTemplateJson({
        taskId,
        reviewType,
        reviewContextSha256: contextSha256,
        treeStateSha256: reviewTreeStateSha256 || '',
        coverageContract: reviewContext.coverage_contract as ReviewCoverageContract | undefined,
        reviewExecutionContract: reviewContext.review_execution as ReviewRemediationReviewContract
    });
    return {
        promptPath: promptBinding.promptPath,
        reviewerPromptSha256: promptBinding.reviewerPromptSha256,
        handoffBindings,
        scopedDiffHandoffPaths,
        reviewTreeStateSha256,
        reviewTreeStateSummary: deps.getReviewTreeStateLaunchSummary(reviewContext),
        reportTemplateJson
    };
}

/** Runs inside the lane transaction: resolve one attempt, then reuse, recover or replace what the lane holds. */
async function prepareReviewerLaunchInLane(
    request: PrepareReviewerLaunchRequest,
    launchArtifactPath: string,
    laneReservationPath: string,
    deps: PrepareReviewerLaunchHandlerDependencies
): Promise<void> {
    const { taskId, reviewType, repoRoot } = request;
    const context = await authenticateLaunchContext(request, deps);
    const { contextPath, contextSha256, timelinePath, timelineEvents, reviewLaneContract, routing } = context;
    const lane: ReviewerLaunchLane = {
        repoRoot, taskId, reviewType, launchArtifactPath, timelinePath, timelineEvents
    };
    const laneState = readReviewerLaunchLaneState(lane, laneReservationPath, reviewLaneContract, deps);
    const { existing, reservation } = laneState;
    if (existing) {
        assertExistingReviewerLaunchFinished(lane, existing, contextSha256, deps);
    }
    const inputs = await resolveReviewerLaunchInputs(request, context, deps);
    const providerLaunch = deps.resolveProviderLaunchMetadata(context.runtimeIdentity);
    const identity = {
        taskId,
        reviewType,
        reviewerExecutionMode: context.reviewerExecutionMode,
        reviewerIdentity: context.reviewerIdentity,
        reviewContextSha256: contextSha256,
        routingEventSha256: routing.eventSha256
    };
    const binding: ReviewerLaunchBinding = {
        identity,
        launchBindingSha256: deps.buildReviewerLaunchBindingSha256({
            ...identity,
            reviewerPromptSha256: inputs.reviewerPromptSha256
        }),
        routingEventSequence: routing.sequence
    };
    const attempt = createReviewerLaunchAttempt({
        ...binding,
        reviewerLaunchAttemptId: resolveReviewerLaunchAttemptId(lane, laneState, binding, deps),
        routingEventTaskSequence: routing.taskSequence,
        repoRoot,
        contextPath,
        launchArtifactPath,
        launchInputArtifactPath: deps.resolveReviewerLaunchInputArtifactPath(launchArtifactPath),
        inputs,
        reviewExecutionBindings: context.reviewExecutionBindings,
        reviewLaneArtifactEvidence: reviewLaneContract.artifactEvidence,
        providerLaunch
    }, deps);
    let supersededLaunchArtifact: SupersededReviewerLaunchArtifactSnapshot | null = null;
    if (existing) {
        const reconciled = await reconcileExistingReviewerLaunch(attempt, lane, existing, reservation, deps);
        if (reconciled.isPrepared && reconciled.mismatches.length === 0) {
            printCurrentReviewerLaunch(attempt, {
                handoff: reconciled.handoff,
                commands: reconciled.commands,
                preparedLaunchEventSha256: deps.getStringField(
                    reconciled.artifact,
                    'prepared_launch_event_sha256',
                    'preparedLaunchEventSha256'
                ),
                launchArtifactSha256: fileSha256(launchArtifactPath) || '',
                launchInputArtifactSha256: reconciled.launchInputArtifactSha256
            }, deps);
            return;
        }
        supersededLaunchArtifact = supersedeExistingReviewerLaunch(
            attempt, lane, existing, reconciled.mismatches, deps
        );
    }
    const published = await publishReviewerLaunch(
        attempt, laneReservationPath, timelinePath, supersededLaunchArtifact, deps
    );
    printPublishedReviewerLaunch(attempt, published, supersededLaunchArtifact, deps);
}

export function createPrepareReviewerLaunchHandler(deps: PrepareReviewerLaunchHandlerDependencies): PrepareReviewerLaunchHandler {
    return async function handlePrepareReviewerLaunch(gateArgv: string[]): Promise<void> {
        const request = parsePrepareReviewerLaunchRequest(gateArgv);
        const { options, taskId, reviewType, repoRoot } = request;
        assertReviewLifecycleGuard(repoRoot, taskId, 'prepare-reviewer-launch', 'review_phase');
        const taskMode = getTaskModeEvidence(repoRoot, taskId, String(options.taskModePath || ''));
        if (taskMode.profile_policy_snapshot)
            assertFreshReviewPolicyInputs(gateHelpers.joinOrchestratorPath(repoRoot, ''), taskMode.profile_policy_snapshot,
                hasExplicitTaskDepth(taskMode));
        const launchArtifactPath = deps.resolveReviewerLaunchArtifactPathForWrite({
            repoRoot,
            taskId,
            reviewType,
            artifactPathValue: options.reviewerLaunchArtifactPath
        });
        const canonicalLaunchArtifactPath = deps.resolveReviewerLaunchArtifactPathForWrite({
            repoRoot,
            taskId,
            reviewType,
            artifactPathValue: undefined
        });
        return await withReviewerLaunchLaneTransaction(canonicalLaunchArtifactPath, () => prepareReviewerLaunchInLane(
            request,
            launchArtifactPath,
            getReviewerLaunchLaneReservationPath(canonicalLaunchArtifactPath),
            deps
        ));
    };
}
