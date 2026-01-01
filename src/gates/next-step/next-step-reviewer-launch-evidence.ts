import { readReviewerProviderModel } from '../../gate-runtime/review/reviewer-provider-model';
import { persistedCompletionReportAvailable } from '../review/review-output-copy';
import { getReviewWorkStartAnchorUtc } from '../../cli/commands/gate-review-handlers/result/review-result-output-safety';

import { fileSha256 } from '../shared/helpers';
import type {
    ReviewArtifactState
} from './next-step-review-artifact-readers';
import {
    buildPlannedReviewerIdentity
} from '../../gate-runtime/review/reviewer-identity-contract';
import type {
    DelegatedReviewLaunchArtifactState
} from './next-step-review-readiness-routing';
import {
    getArtifactStringField,
    getLatestReviewerRestartBoundaryIndex
} from './next-step-reviewer-launch-evidence-shared';
import { LOST_LAUNCH_CONTROL_ORPHANED_REASON } from './next-step-reviewer-launch-failures';
import { isLastLaunchControlLost, isOpenLaunchControlLost } from './next-step-lost-launch-control';
import {
    readAuthenticatedLaunchInputPin,
    readPinnedLaunchInput,
    resolveAttestedLaunchInput,
    type AttestedLaunchInput,
    type PreparedReviewerLaunchInputPin
} from './next-step-reviewer-launch-evidence-input';
import { isLaunchInvocationAttested } from './next-step-reviewer-launch-evidence-invocation';
import {
    readPreparedReviewerLaunch,
    reviewerArtifactSha256,
    reviewerLaunchEvidencePathsEqual,
    type PreparedReviewerLaunch
} from './next-step-reviewer-launch-evidence-prepared';
import {
    discoverLaunchInvocationCandidates,
    preparedLaunchIndices,
    readVerifiedLaunchTimeline,
    timelineHasDelegatedReviewRoutingAfterCompile,
    type LaunchedReviewLane
} from './next-step-reviewer-launch-evidence-routing';
import {
    findLaunchOrphanedReason,
    readDeclaredLaunchState,
    resolveRecordedLaunchState
} from './next-step-reviewer-launch-evidence-state';
import {
    getDelegatedReviewRoutingShaAfterCompile,
    resolveReviewerLaunchArtifactPathFromTelemetry
} from './next-step-reviewer-launch-evidence-telemetry';
import { formatReviewerReadinessChain } from './next-step-reviewer-launch-summary';
import { withNextStepReviewEvidenceSnapshot } from './next-step-review-timeline-evidence';

export {
    getDelegatedReviewRoutingShaAfterCompile
} from './next-step-reviewer-launch-evidence-telemetry';
export { isCurrentLaunchOutputOlderThanPrepared } from './next-step-reviewer-launch-evidence-prepared';
export { timelineHasDelegatedReviewRoutingAfterCompile } from './next-step-reviewer-launch-evidence-routing';
export {
    buildProviderNativeReviewerLaunchTargetSummary,
    buildReviewerAttemptSummary,
    describeOwnReviewerProvider
} from './next-step-reviewer-launch-summary';

export interface CurrentReviewerLaunchArtifactEvidence {
    state: DelegatedReviewLaunchArtifactState;
    path: string | null;
    sha256: string | null;
    launchInputArtifactPath: string | null;
    launchInputArtifactSha256: string | null;
    launchInputMode: 'copy_paste_prompt' | 'launch_artifact_path' | null;
    launchInputSha256: string | null;
    copyPasteReviewerLaunchPromptSha256: string | null;
    reviewOutputPath: string | null;
    reviewOutputSha256?: string | null;
    reviewOutputSourceMtimeUtc?: string | null;
    reviewOutputSourceMtimeMs?: number | null;
    completionRecoveryOutputVerified?: true;
    reviewerIdentity: string | null;
    reviewContextSha256: string | null;
    orphanedReason: string | null;
    providerInvocationId: string | null;
    controllerInvocationId: string | null;
    reviewerProvider?: string;
    attestationSource: string | null;
}

type RecordedLaunchFilter = (
    launch: Pick<CurrentReviewerLaunchArtifactEvidence, 'state' | 'sha256' | 'reviewContextSha256' | 'reviewerIdentity'>
) => boolean;

function buildMissingLaunchEvidence(): CurrentReviewerLaunchArtifactEvidence {
    return {
        state: 'missing_or_invalid',
        path: null,
        sha256: null,
        launchInputArtifactPath: null,
        launchInputArtifactSha256: null,
        launchInputMode: null,
        launchInputSha256: null,
        copyPasteReviewerLaunchPromptSha256: null,
        reviewOutputPath: null,
        reviewerIdentity: null,
        reviewContextSha256: null,
        orphanedReason: null,
        providerInvocationId: null,
        controllerInvocationId: null,
        attestationSource: null
    };
}

function buildLostLaunchControlEvidence(): CurrentReviewerLaunchArtifactEvidence {
    return { ...buildMissingLaunchEvidence(), state: 'orphaned', orphanedReason: LOST_LAUNCH_CONTROL_ORPHANED_REASON };
}

/**
 * The reviewer-facing launch input of an attempt that never completed is lost or changed: the attempt
 * cannot be started or completed, and preparation refuses while it is open, so it is closed instead.
 */
function buildChangedLaunchInputEvidence(launch: PreparedReviewerLaunch): CurrentReviewerLaunchArtifactEvidence {
    return {
        ...buildMissingLaunchEvidence(),
        state: 'orphaned',
        path: launch.artifactPath,
        sha256: launch.artifactSha256,
        reviewerIdentity: launch.reviewerIdentity || null,
        reviewContextSha256: launch.reviewContextSha256,
        orphanedReason: 'launch_input_changed_before_launch_completed'
    };
}

function getReviewContextSha256CandidatesForInvocationMatching(
    state: ReviewArtifactState,
    contextPath: string
): string[] {
    const candidates: string[] = [];
    const currentSha256 = fileSha256(contextPath);
    if (currentSha256) {
        candidates.push(currentSha256);
    }
    const receiptReviewContextSha256 = String(state.receiptReviewContextSha256 || '').trim().toLowerCase();
    for (const candidate of [
        receiptReviewContextSha256 === currentSha256 ? receiptReviewContextSha256 : ''
    ]) {
        if (/^[0-9a-f]{64}$/.test(candidate) && !candidates.includes(candidate)) {
            candidates.push(candidate);
        }
    }
    return candidates;
}

function readReviewOutputBinding(
    launchArtifact: Record<string, unknown>
): Pick<CurrentReviewerLaunchArtifactEvidence, 'reviewOutputSha256' | 'reviewOutputSourceMtimeUtc' | 'reviewOutputSourceMtimeMs'> {
    const sourceMtimeMs = launchArtifact.review_output_source_mtime_ms;
    return {
        reviewOutputSha256: getArtifactStringField(launchArtifact, 'review_output_sha256').toLowerCase() || null,
        reviewOutputSourceMtimeUtc: getArtifactStringField(launchArtifact, 'review_output_source_mtime_utc') || null,
        reviewOutputSourceMtimeMs: typeof sourceMtimeMs === 'number' && Number.isFinite(sourceMtimeMs) ? sourceMtimeMs : null
    };
}

function readReviewerAttestation(
    launchArtifact: Record<string, unknown>, started: boolean
): Pick<CurrentReviewerLaunchArtifactEvidence,
    'providerInvocationId' | 'controllerInvocationId' | 'reviewerProvider' | 'attestationSource'> {
    return {
        providerInvocationId: getArtifactStringField(
            launchArtifact,
            'provider_invocation_id',
            'providerInvocationId'
        ) || null,
        controllerInvocationId: getArtifactStringField(
            launchArtifact,
            'controller_invocation_id',
            'controllerInvocationId'
        ) || null,
        reviewerProvider: started ? readReviewerProviderModel(launchArtifact).reviewer_provider : undefined,
        attestationSource: started
            ? getArtifactStringField(
                launchArtifact,
                'attestation_source',
                'attestationSource'
            ) || null
            : null
    };
}

function isCompletionRecoveryOutputVerified(
    lane: LaunchedReviewLane,
    launch: PreparedReviewerLaunch,
    state: DelegatedReviewLaunchArtifactState,
    reviewOutputPath: string | null,
    launchInput: Record<string, unknown>
): boolean {
    // The work-start anchor counts only when it is the prepared time REVIEWER_LAUNCH_PREPARED recorded, as the gate requires.
    const preparedTimeFromEvent = getArtifactStringField(launch.preparedDetails, 'launch_prepared_at_utc', 'launchPreparedAtUtc');
    if (state !== 'completion_recovery') {
        return false;
    }
    const pinnedReviewOutputPath = resolveReviewerLaunchArtifactPathFromTelemetry(
        lane.repoRoot, getArtifactStringField(launchInput, 'review_output_path', 'reviewOutputPath')
    );
    return Boolean(reviewOutputPath && pinnedReviewOutputPath
        && preparedTimeFromEvent
        && getArtifactStringField(launch.artifact, 'launch_prepared_at_utc', 'launchPreparedAtUtc') === preparedTimeFromEvent
        && reviewerLaunchEvidencePathsEqual(reviewOutputPath, pinnedReviewOutputPath)
        && persistedCompletionReportAvailable({ repoRoot: lane.repoRoot, taskId: lane.taskId, reviewType: lane.reviewType,
            outputPath: reviewOutputPath, artifact: launch.artifact,
            workStartedMs: Date.parse(getReviewWorkStartAnchorUtc(launch.artifact) ?? '') }));
}

/** The pinned input and how the reviewer was given it; a prepared attempt has not attested that yet. */
function readLaunchInput(
    repoRoot: string, launchArtifact: Record<string, unknown>, inputPin: PreparedReviewerLaunchInputPin, isPrepared: boolean
): { artifact: Record<string, unknown>; copyPastePromptSha256: string; attested: AttestedLaunchInput } | null {
    const pinnedInput = readPinnedLaunchInput(inputPin.path, launchArtifact);
    if (!pinnedInput) {
        return null;
    }
    const attested: AttestedLaunchInput | null = isPrepared
        ? {
            launchInputArtifactPath: inputPin.path,
            launchInputArtifactSha256: inputPin.sha256,
            launchInputMode: null,
            launchInputSha256: null
        }
        : resolveAttestedLaunchInput(repoRoot, launchArtifact, inputPin, pinnedInput.copyPastePromptSha256);
    return attested && { ...pinnedInput, attested };
}

/** The evidence of one prepared launch, or null when it does not decide the lane and an older launch may. */
function resolvePreparedLaunchEvidence(
    lane: LaunchedReviewLane,
    launch: PreparedReviewerLaunch,
    stale: boolean,
    review: ReviewArtifactState,
    skipRecordedLaunch?: RecordedLaunchFilter
): CurrentReviewerLaunchArtifactEvidence | null {
    const { artifact } = launch;
    const declared = readDeclaredLaunchState(lane, launch);
    if (!declared) {
        return null;
    }
    // Pending-policy recovery does not consume the input/output of a launch whose
    // result is already authenticated. A negative filter cannot admit launch evidence.
    if (declared.state === 'launched' && skipRecordedLaunch?.({ state: declared.state,
        sha256: launch.artifactSha256, reviewContextSha256: launch.reviewContextSha256,
        reviewerIdentity: launch.reviewerIdentity })) return buildMissingLaunchEvidence();
    // An attempt that never completed blocks routing and preparation for the lane until it is closed.
    const wasPreparedAttempt = declared.state === 'prepared';
    const unfinishedAttempt = wasPreparedAttempt || declared.state === 'delegation_started';
    if (stale && declared.state !== 'launched' && !unfinishedAttempt) {
        return null;
    }
    const reviewOutputPath = resolveReviewerLaunchArtifactPathFromTelemetry(
        lane.repoRoot,
        getArtifactStringField(artifact, 'review_output_path', 'reviewOutputPath')
    );
    const recorded = resolveRecordedLaunchState(lane, launch, declared);
    if (!recorded) {
        return null;
    }
    const orphanedReason = findLaunchOrphanedReason(lane, launch, { recorded, reviewOutputPath, stale }, review);
    if (stale && !orphanedReason) {
        return null;
    }
    const state = orphanedReason ? 'orphaned' : recorded.state;
    if (isOpenLaunchControlLost(lane, { artifact, state, orphanedReason })) {
        return buildLostLaunchControlEvidence();
    }
    const inputPin = readAuthenticatedLaunchInputPin(lane, launch);
    if (!inputPin) {
        return null;
    }
    // This is a hash-pinned reviewer artifact, not a timeline. The artifact reader
    // rejects redirected/non-file inputs and retains byte/identity freshness.
    if (reviewerArtifactSha256(inputPin.path) !== inputPin.sha256) {
        return unfinishedAttempt && state !== 'provider_failed' ? buildChangedLaunchInputEvidence(launch) : null;
    }
    const launchInput = readLaunchInput(lane.repoRoot, artifact, inputPin, wasPreparedAttempt);
    if (!launchInput) {
        return null;
    }
    return {
        state,
        path: launch.artifactPath,
        sha256: launch.artifactSha256,
        ...launchInput.attested,
        copyPasteReviewerLaunchPromptSha256: launchInput.copyPastePromptSha256,
        reviewOutputPath,
        ...readReviewOutputBinding(artifact),
        ...(isCompletionRecoveryOutputVerified(lane, launch, state, reviewOutputPath, launchInput.artifact)
            ? { completionRecoveryOutputVerified: true } : {}),
        reviewerIdentity: launch.reviewerIdentity || null,
        reviewContextSha256: launch.reviewContextSha256,
        orphanedReason,
        ...readReviewerAttestation(artifact, !wasPreparedAttempt)
    };
}

function getCurrentReviewerLaunchArtifactEvidenceForInvocationFromSnapshot(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState,
    skipRecordedLaunch?: RecordedLaunchFilter
): CurrentReviewerLaunchArtifactEvidence {
    const { reviewType } = state;
    const contextReviewerIdentity = String(state.contextReviewerIdentity || '').trim();
    const plannedReviewerIdentity = buildPlannedReviewerIdentity(taskId, reviewType);
    const reviewerIdentity = contextReviewerIdentity || plannedReviewerIdentity;
    if (!reviewerIdentity.startsWith('agent:') || !state.contextExists || !state.contextCurrent) {
        return buildMissingLaunchEvidence();
    }
    const reviewContextSha256Candidates = getReviewContextSha256CandidatesForInvocationMatching(
        state,
        state.contextPath
    );
    const currentRoutingEventSha256 = getDelegatedReviewRoutingShaAfterCompile(
        eventsRoot,
        taskId,
        reviewType,
        reviewerIdentity
    );
    const timeline = reviewContextSha256Candidates.length > 0 ? readVerifiedLaunchTimeline(eventsRoot, taskId) : null;
    if (!timeline) {
        return buildMissingLaunchEvidence();
    }
    const lane: LaunchedReviewLane = {
        ...timeline,
        repoRoot,
        taskId,
        reviewType,
        reviewerIdentity,
        plannedReviewerIdentity,
        restartBoundaryIndex: getLatestReviewerRestartBoundaryIndex(timeline.lines, taskId, reviewType)
    };
    for (const candidate of discoverLaunchInvocationCandidates(lane, reviewContextSha256Candidates, currentRoutingEventSha256)) {
        for (const index of preparedLaunchIndices(lane, candidate)) {
            try {
                const launch = readPreparedReviewerLaunch(lane, candidate, index);
                const evidence = launch
                    && resolvePreparedLaunchEvidence(lane, launch, candidate.stale, state, skipRecordedLaunch);
                if (evidence) {
                    return evidence;
                }
            } catch {
                // Ignore malformed lines; timeline integrity is reported by task-audit-summary.
            }
        }
    }
    return isLastLaunchControlLost(lane, lane.lines, lane.restartBoundaryIndex, {
        reviewContextSha256: reviewContextSha256Candidates, routingEventSha256: currentRoutingEventSha256
    })
        ? buildLostLaunchControlEvidence()
        : buildMissingLaunchEvidence();
}

export function getCurrentReviewerLaunchArtifactEvidenceForInvocation(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState,
    skipRecordedLaunch?: RecordedLaunchFilter
): CurrentReviewerLaunchArtifactEvidence {
    return withNextStepReviewEvidenceSnapshot(eventsRoot, taskId, () => (
        getCurrentReviewerLaunchArtifactEvidenceForInvocationFromSnapshot(
            repoRoot,
            eventsRoot,
            taskId,
            state,
            skipRecordedLaunch
        )
    ));
}

function getCurrentReviewerLaunchArtifactStateForInvocation(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState
): DelegatedReviewLaunchArtifactState {
    return getCurrentReviewerLaunchArtifactEvidenceForInvocation(repoRoot, eventsRoot, taskId, state).state;
}

function timelineHasDelegatedReviewInvocationForCurrentContextFromSnapshot(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState
): boolean {
    const reviewerIdentity = state.contextReviewerIdentity;
    if (!reviewerIdentity?.startsWith('agent:') || !state.contextExists || !state.contextCurrent) {
        return false;
    }
    const reviewContextSha256Candidates = getReviewContextSha256CandidatesForInvocationMatching(
        state,
        state.contextPath
    );
    const reviewTreeStateSha256 = state.contextReviewTreeStateSha256;
    if (reviewContextSha256Candidates.length === 0 || !reviewTreeStateSha256) {
        return false;
    }
    const reviewerLaunchArtifactEvidence = getCurrentReviewerLaunchArtifactEvidenceForInvocation(
        repoRoot,
        eventsRoot,
        taskId,
        state
    );
    if (reviewerLaunchArtifactEvidence.state !== 'launched' || !reviewerLaunchArtifactEvidence.sha256) {
        return false;
    }
    return isLaunchInvocationAttested(eventsRoot, {
        taskId,
        reviewType: state.reviewType,
        reviewerIdentity,
        launchedReviewerIdentity: reviewerLaunchArtifactEvidence.reviewerIdentity,
        launchArtifactSha256: reviewerLaunchArtifactEvidence.sha256,
        reviewContextSha256s: [...reviewContextSha256Candidates, reviewerLaunchArtifactEvidence.reviewContextSha256],
        reviewTreeStateSha256
    });
}

export function timelineHasDelegatedReviewInvocationForCurrentContext(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState
): boolean {
    return withNextStepReviewEvidenceSnapshot(eventsRoot, taskId, () => (
        timelineHasDelegatedReviewInvocationForCurrentContextFromSnapshot(
            repoRoot,
            eventsRoot,
            taskId,
            state
        )
    ));
}

function buildReviewerReadinessChainSummaryFromSnapshot(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    reviewType: string,
    state: ReviewArtifactState | undefined,
    reviewStateHasSatisfiedEvidence: (state: ReviewArtifactState) => boolean
): string {
    const contextStatus = !state || !state.contextExists
        ? 'missing'
        : state.contextCurrent
            ? 'current'
            : 'stale';
    const reviewerIdentity = state?.contextReviewerIdentity || '';
    const routingCurrent = Boolean(
        state
        && contextStatus === 'current'
        && reviewerIdentity.startsWith('agent:')
        && timelineHasDelegatedReviewRoutingAfterCompile(eventsRoot, taskId, reviewType, reviewerIdentity)
    );
    const launchArtifactState = routingCurrent && state
        ? getCurrentReviewerLaunchArtifactStateForInvocation(repoRoot, eventsRoot, taskId, state)
        : 'missing_or_invalid';
    const invokedReview = state
        && timelineHasDelegatedReviewInvocationForCurrentContext(repoRoot, eventsRoot, taskId, state)
        ? state
        : null;
    return formatReviewerReadinessChain(
        { contextStatus, reviewerIdentity, routingCurrent, launchArtifactState, invokedReview },
        reviewStateHasSatisfiedEvidence
    );
}

export function buildReviewerReadinessChainSummary(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    reviewType: string,
    state: ReviewArtifactState | undefined,
    reviewStateHasSatisfiedEvidence: (state: ReviewArtifactState) => boolean
): string {
    return withNextStepReviewEvidenceSnapshot(eventsRoot, taskId, () => (
        buildReviewerReadinessChainSummaryFromSnapshot(
            repoRoot,
            eventsRoot,
            taskId,
            reviewType,
            state,
            reviewStateHasSatisfiedEvidence
        )
    ));
}
