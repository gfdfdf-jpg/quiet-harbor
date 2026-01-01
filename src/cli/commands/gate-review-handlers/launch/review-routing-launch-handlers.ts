import { preserveReviewContextCopy } from '../../../../gates/review/review-artifact-recovery';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { stringSha256 } from '../../../../gate-runtime/hash';
import { readTaskCriteriaBinding } from '../../../../gates/review-context/review-context-task-criteria-binding';
import {
    applyReviewerRoutingMetadata,
    assertValidTaskId,
    assertRequiredUpstreamReviewDependencies,
    assertReviewLifecycleGuard,
    assertReviewTreeStateFresh,
    emitReviewerDelegationRoutedEventAsync,
    fileSha256,
    gateHelpers,
    restoreReviewerRoutingMetadata,
    taskEventAppendHasBlockingFailure
} from './review-launch-entrypoints';
import { parseOptions, normalizePathValue } from '../../cli-helpers';
import {
    type ParsedOptionsRecord
} from '../../shared-command-utils';
import { readDependencyTimelineEvents } from '../result/review-dependency-timeline';
import { createPrepareReviewerLaunchHandler } from './review-launch-prepare-handler';
import { createCompleteReviewerLaunchHandler } from './review-launch-complete-handler';
import { createReviewerDelegationStartedHandler } from './review-launch-delegation-started-handler';
import { createReviewerLaunchFailedHandler } from './review-launch-failed-handler';
import { assertReviewerLaunchLaneReleased } from './review-routing-lane-release';
import { withReviewerLaunchLaneTransaction } from './reviewer-launch-lane-transaction';
import { resolveExistingReviewContextPath, type ReviewerLaunchGateRequest } from './reviewer-launch-gate-context';
import {
    parseReviewerIdentity,
    resolveReviewerIdentityOption,
    type ParsedReviewerIdentity
} from './reviewer-identity-options';
import { buildOperatorNextActionBlock } from '../../../../gates/shared/operator-action-output';
import {
    getBundleCliCommand,
    getSourceCliCommand,
    resolveBundleNameForTarget
} from '../../../../core/constants';

export interface ReviewRoutingLaunchHandlerDependencies {
    readReturnedReport: () => Promise<string>;
    resolveCanonicalReviewPaths: typeof import('../support/review-handler-public-support').resolveCanonicalReviewPaths;
    assertExplicitReviewContextRuntimeIdentity: typeof import('../index').assertExplicitReviewContextRuntimeIdentity;
    assertNoCurrentCycleReviewRecordedBeforeRouting: typeof import('../index').assertNoCurrentCycleReviewRecordedBeforeRouting;
    assertPreparedReviewerLaunchArtifact: typeof import('../index').assertPreparedReviewerLaunchArtifact;
    assertReviewContextContractOrThrow: typeof import('../index').assertReviewContextContractOrThrow;
    assertRoutingCompatibility: typeof import('../index').assertRoutingCompatibility;
    buildCopyPasteReviewerLaunchPrompt: typeof import('../index').buildCopyPasteReviewerLaunchPrompt;
    buildRecordReviewInvocationCommand: typeof import('../index').buildRecordReviewInvocationCommand;
    buildReviewerLaunchBindingSha256: typeof import('../index').buildReviewerLaunchBindingSha256;
    buildReviewerLaunchInputHandoffArtifact: typeof import('../index').buildReviewerLaunchInputHandoffArtifact;
    COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE: typeof import('../index').COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE;
    findMatchingReviewerLaunchInputPinnedEvent: typeof import('../index').findMatchingReviewerLaunchInputPinnedEvent;
    findMatchingReviewerLaunchPreparedEvent: typeof import('../index').findMatchingReviewerLaunchPreparedEvent;
    findRecoverableReviewerLaunchPreparedEvent: typeof import('../index').findRecoverableReviewerLaunchPreparedEvent;
    findMatchingRoutingEvent: typeof import('../index').findMatchingRoutingEvent;
    getCurrentPreparedReviewerLaunchMismatches: typeof import('../index').getCurrentPreparedReviewerLaunchMismatches;
    getReviewTreeStateLaunchSummary: typeof import('../index').getReviewTreeStateLaunchSummary;
    getReviewTreeStateSha256: typeof import('../index').getReviewTreeStateSha256;
    getReviewerScopedDiffHandoffPaths: typeof import('../index').getReviewerScopedDiffHandoffPaths;
    getStringField: typeof import('../index').getStringField;
    handleRecordReviewInvocation: typeof import('../index').handleRecordReviewInvocation;
    handleRecordReviewInvocationWithLaneHeld: (gateArgv: string[]) => Promise<void>;
    isCurrentCompletedReviewerLaunchArtifact: typeof import('../index').isCurrentCompletedReviewerLaunchArtifact;
    isForbiddenReviewerLaunchAttestationSource: typeof import('../index').isForbiddenReviewerLaunchAttestationSource;
    LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY: typeof import('../index').LOCAL_REVIEWER_LAUNCH_TRUST_BOUNDARY;
    normalizeReviewerLaunchAttestationSource: typeof import('../index').normalizeReviewerLaunchAttestationSource;
    parseReviewerIdentity: typeof import('../index').parseReviewerIdentity;
    PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE: typeof import('../index').PREPARED_REVIEWER_LAUNCH_ATTESTATION_SOURCE;
    PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE: typeof import('../index').PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE;
    readJsonFile: typeof import('../index').readJsonFile;
    readJsonObjectIfPresent: typeof import('../index').readJsonObjectIfPresent;
    resolveCanonicalPreflightArtifactPath: typeof import('../index').resolveCanonicalPreflightArtifactPath;
    resolveProviderLaunchMetadata: typeof import('../index').resolveProviderLaunchMetadata;
    resolveReviewerHandoffBindings: typeof import('../index').resolveReviewerHandoffBindings;
    resolveReviewerDraftOutputPath: typeof import('../index').resolveReviewerDraftOutputPath;
    resolveReviewerLaunchArtifactPathForWrite: typeof import('../index').resolveReviewerLaunchArtifactPathForWrite;
    resolveReviewerLaunchInputArtifactPath: typeof import('../index').resolveReviewerLaunchInputArtifactPath;
    resolveReviewerLaunchInputAttestation: typeof import('../index').resolveReviewerLaunchInputAttestation;
    snapshotSupersededReviewerLaunchArtifact: typeof import('../index').snapshotSupersededReviewerLaunchArtifact;
    stringSha256: typeof import('../index').stringSha256;
    toReviewerHandoffAbsolutePath: typeof import('../index').toReviewerHandoffAbsolutePath;
}

function buildCliPrefix(repoRoot: string): string {
    return fs.existsSync(path.join(path.resolve(repoRoot), 'bin', 'garda.js'))
        ? getSourceCliCommand()
        : getBundleCliCommand(resolveBundleNameForTarget(repoRoot));
}

function buildNavigatorCommand(repoRoot: string, taskId: string): string {
    return `${buildCliPrefix(repoRoot)} next-step "${taskId}" --repo-root "."`;
}

function parseReviewRoutingRequest(gateArgv: string[]): ReviewerLaunchGateRequest {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--review-type': { key: 'reviewType', type: 'string' },
        '--review-context-path': { key: 'reviewContextPath', type: 'string' },
        '--task-mode-path': { key: 'taskModePath', type: 'string' },
        '--reviewer-execution-mode': { key: 'reviewerExecutionMode', type: 'string' },
        '--reviewer-identity': { key: 'reviewerIdentity', type: 'string' },
        '--reviewer-fallback-reason': { key: 'reviewerFallbackReason', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    const { options: rawOptions } = parseOptions(gateArgv, defs, { allowPositionals: false });
    const options = rawOptions as ParsedOptionsRecord;
    const taskId = assertValidTaskId(options.taskId);
    const reviewType = String(options.reviewType || '').trim().toLowerCase();
    if (!reviewType) throw new Error('ReviewType is required.');
    return { options, taskId, reviewType, repoRoot: normalizePathValue(options.repoRoot || '.') };
}

/** Prove that the review context may be routed now: its upstream reviews, contract, tree state and runtime identity. */
function assertReviewContextRoutable(
    { options, taskId, reviewType, repoRoot }: ReviewerLaunchGateRequest,
    { reviewerExecutionMode, reviewerFallbackReason }: ParsedReviewerIdentity,
    contextPath: string,
    preflight: { path: string; payload: Record<string, unknown>; sha256: string | null },
    timelineEvents: ReturnType<typeof readDependencyTimelineEvents>,
    deps: ReviewRoutingLaunchHandlerDependencies
): { reviewContext: Record<string, unknown>; currentRouting: Record<string, unknown> | null } {
    assertRequiredUpstreamReviewDependencies({
        taskId,
        preflightPath: preflight.path,
        preflightPayload: preflight.payload,
        reviewType,
        timelineEvents,
        taskModePath: String(options.taskModePath || '').trim()
    });
    deps.assertNoCurrentCycleReviewRecordedBeforeRouting(timelineEvents, reviewType, taskId);

    const reviewContext = JSON.parse(fs.readFileSync(contextPath, 'utf8')) as Record<string, unknown>;
    deps.assertReviewContextContractOrThrow({
        taskId,
        reviewType,
        contextPath,
        reviewContext,
        preflightPath: preflight.path,
        preflightSha256: preflight.sha256,
        preflightPayload: preflight.payload,
        requireStrictBindingMetadata: !!options.reviewContextPath,
        repoRoot
    });
    assertReviewTreeStateFresh({
        repoRoot,
        reviewContext,
        contextPath,
        gateName: 'record-review-routing'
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
    return { reviewContext, currentRouting };
}

/** Bind the reviewer to the context and record it in telemetry; without that event the previous routing is restored. */
async function bindReviewerRouting(
    { taskId, reviewType, repoRoot }: ReviewerLaunchGateRequest,
    { reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason }: ParsedReviewerIdentity,
    contextPath: string,
    originalReviewContext: Record<string, unknown>,
    currentRouting: Record<string, unknown> | null
): Promise<string | null> {
    const previousRoutingUpdate = {
        actualExecutionMode: currentRouting?.actual_execution_mode != null
            ? String(currentRouting.actual_execution_mode).trim() || null
            : null,
        reviewerSessionId: currentRouting?.reviewer_session_id != null
            ? String(currentRouting.reviewer_session_id).trim() || null
            : null,
        fallbackReason: currentRouting?.fallback_reason != null
            ? String(currentRouting.fallback_reason).trim() || null
            : null
    };
    let routingUpdate = {
        updated: false,
        contextSha256: null as string | null
    };
    const orchestratorRoot = gateHelpers.joinOrchestratorPath(repoRoot, '');
    let routingError: unknown = null;
    try {
        routingUpdate = applyReviewerRoutingMetadata(contextPath, {
            actualExecutionMode: reviewerExecutionMode,
            reviewerSessionId: reviewerIdentity,
            fallbackReason: reviewerFallbackReason
        });
        const routedContextText = fs.readFileSync(contextPath, 'utf8');
        if (stringSha256(routedContextText) !== routingUpdate.contextSha256) {
            throw new Error('Review context changed while binding reviewer routing.');
        }
        const routedContext = JSON.parse(routedContextText) as Record<string, unknown>;
        const taskCriteria = readTaskCriteriaBinding(routedContext.task_criteria_binding);
        const originalCriteria = readTaskCriteriaBinding(originalReviewContext.task_criteria_binding);
        if ((taskCriteria?.sha256 ?? null) !== (originalCriteria?.sha256 ?? null)) {
            throw new Error('Task criteria changed while binding reviewer routing.');
        }
        preserveReviewContextCopy({ repoRoot, taskId, reviewType, contextPath }, routedContextText);
        const routedEvent = await emitReviewerDelegationRoutedEventAsync(
            orchestratorRoot,
            taskId,
            reviewType,
            reviewerExecutionMode,
            reviewerIdentity,
            reviewerFallbackReason,
            { reviewContextSha256: routingUpdate.contextSha256, taskCriteriaBindingSha256: taskCriteria?.sha256,
                taskCriteriaBindingSchema: taskCriteria?.schema }
        );
        if (!routedEvent || taskEventAppendHasBlockingFailure(routedEvent, false)) {
            routingError = new Error(
                `Review routing requires REVIEWER_DELEGATION_ROUTED telemetry for '${reviewType}'. ` +
                'The lifecycle event could not be persisted.'
            );
        }
    } catch (error: unknown) {
        routingError = error;
    }
    if (routingError !== null) {
        try {
            restoreReviewerRoutingMetadata(contextPath, previousRoutingUpdate);
        } catch {
            // Best-effort rollback only.
        }
        throw routingError;
    }
    return routingUpdate.contextSha256;
}

async function recordReviewRoutingInLane(
    request: ReviewerLaunchGateRequest,
    canonicalLaunchArtifactPath: string,
    deps: ReviewRoutingLaunchHandlerDependencies
): Promise<void> {
    const { options, taskId, reviewType, repoRoot } = request;
    const contextPath = resolveExistingReviewContextPath(
        request,
        gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'))
    );

    const reviewerIdentity = resolveReviewerIdentityOption(options, taskId, reviewType);
    const { reviewerExecutionMode, reviewerFallbackReason } = parseReviewerIdentity(
        {
            ...options,
            reviewerIdentity
        },
        "ReviewerExecutionMode is required. Expected 'delegated_subagent'.",
        { allowPlannedIdentity: true }
    );
    const reviewer = { reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason };
    const preflightPath = deps.resolveCanonicalPreflightArtifactPath(repoRoot, taskId);
    const preflight = {
        path: preflightPath,
        payload: JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>,
        sha256: fileSha256(preflightPath)
    };
    const timelinePath = gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
    const timelineEvents = readDependencyTimelineEvents(timelinePath);
    assertReviewerLaunchLaneReleased({
        repoRoot, taskId, reviewType, launchArtifactPath: canonicalLaunchArtifactPath, timelinePath, timelineEvents
    }, deps);
    const { reviewContext, currentRouting } = assertReviewContextRoutable(
        request, reviewer, contextPath, preflight, timelineEvents, deps
    );
    const routedContextSha256 = await bindReviewerRouting(request, reviewer, contextPath, reviewContext, currentRouting);
    console.log(buildOperatorNextActionBlock({
        status: 'PASSED',
        gate: 'record-review-routing',
        action: 'Record fresh delegated review routing',
        reason: `Routing telemetry recorded for '${reviewType}'.`,
        command: buildNavigatorCommand(repoRoot, taskId),
        detailsPath: contextPath,
        detailsHint: 'Review routing details and context hashes are listed below.'
    }).join('\n'));
    console.log('');
    console.log(
        `REVIEW_ROUTING_RECORDED: ${reviewType} ` +
        `(Context: ${deps.toReviewerHandoffAbsolutePath(repoRoot, contextPath)}, ` +
        `Sha256: ${routedContextSha256 || 'n/a'}, ` +
        `RoutedReviewContextSha256: ${routedContextSha256 || 'n/a'})`
    );
}

export function createReviewRoutingLaunchHandlers(deps: ReviewRoutingLaunchHandlerDependencies) {
    async function handleRecordReviewRouting(gateArgv: string[]): Promise<void> {
        const request = parseReviewRoutingRequest(gateArgv);
        const { taskId, reviewType, repoRoot } = request;
        assertReviewLifecycleGuard(repoRoot, taskId, 'record-review-routing', 'review_phase');
        const canonicalLaunchArtifactPath = deps.resolveReviewerLaunchArtifactPathForWrite({
            repoRoot,
            taskId,
            reviewType,
            artifactPathValue: undefined
        });
        return await withReviewerLaunchLaneTransaction(canonicalLaunchArtifactPath, () => recordReviewRoutingInLane(
            request, canonicalLaunchArtifactPath, deps
        ));
    }

    const handlePrepareReviewerLaunch = createPrepareReviewerLaunchHandler(deps);
    const handleCompleteReviewerLaunch = createCompleteReviewerLaunchHandler(deps);
    const handleRecordReviewerDelegationStarted = createReviewerDelegationStartedHandler(deps);
    const handleRecordReviewerLaunchFailed = createReviewerLaunchFailedHandler(deps);

    return {
        handleRecordReviewRouting,
        handlePrepareReviewerLaunch,
        handleRecordReviewerDelegationStarted,
        handleRecordReviewerLaunchFailed,
        handleCompleteReviewerLaunch
    };
}
