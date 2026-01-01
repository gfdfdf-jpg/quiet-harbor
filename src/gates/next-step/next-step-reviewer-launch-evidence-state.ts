import { countNextStepWork } from '../../core/next-step-measurement';
import { routeLatestLaneEvent } from '../../gate-runtime/timeline/task-route-query';
import { boundReviewOutputSha256, hasReviewerOutputCopy } from '../review/review-output-copy';
import {
    fileSha256,
    isPathRealpathInsideRoot,
    resolvePathInsideRepo
} from '../shared/helpers';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import { reviewerArtifactSha256, type PreparedReviewerLaunch } from './next-step-reviewer-launch-evidence-prepared';
import { nativeReverseEntryIndices, type LaunchedReviewLane } from './next-step-reviewer-launch-evidence-routing';
import {
    COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE,
    PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE,
    PROVIDER_FAILED_ATTESTATION_STATES,
    getArtifactStringField,
    isPlainRecord
} from './next-step-reviewer-launch-evidence-shared';
import {
    findMatchingReviewerDelegationStartedTelemetry,
    hasControllerResumeAfterSequence,
    hasMatchingReviewerLaunchCompletedTelemetry,
    hasMatchingReviewerProviderFailureTelemetry,
    type MatchingReviewerDelegationStartedTelemetry
} from './next-step-reviewer-launch-evidence-telemetry';
import {
    hasCompletedReviewerLaunchEvidence,
    hasDelegationStartedEvidence
} from './next-step-reviewer-launch-evidence-validation';
import { LOST_REVIEW_OUTPUT_ORPHANED_REASON, SILENT_LAUNCH_ORPHANED_REASON } from './next-step-reviewer-launch-failures';

/** The state the control artifact itself claims; only a completion is checked against the events here. */
export interface DeclaredLaunchState {
    state: 'prepared' | 'delegation_started' | 'completion_recovery' | 'launched';
    declaresProviderFailure: boolean;
    findingsValidationFailure: boolean;
    findingsValidationArtifact: { path: string; sha256: string } | null;
}

/** The declared state after the delegation start and a provider failure were looked up in the events. */
export interface RecordedLaunchState {
    state: DeclaredLaunchState['state'] | 'delegation_start_recovery' | 'provider_failed';
    delegationStartedSequence: number | null;
}

function authenticateFindingsValidationArtifact(
    repoRoot: string,
    launchArtifact: Record<string, unknown>
): { path: string; sha256: string } | null {
    const claimedPath = getArtifactStringField(
        launchArtifact,
        'review_findings_validation_artifact_path',
        'reviewFindingsValidationArtifactPath'
    );
    const claimedSha256 = getArtifactStringField(
        launchArtifact,
        'review_findings_validation_artifact_sha256',
        'reviewFindingsValidationArtifactSha256'
    ).toLowerCase();
    try {
        const resolvedPath = resolvePathInsideRepo(claimedPath, repoRoot, {
            allowMissing: false,
            enforceInside: true
        });
        if (
            !resolvedPath
            || !/^[0-9a-f]{64}$/.test(claimedSha256)
            || !isPathRealpathInsideRoot(resolvedPath, repoRoot)
            || fileSha256(resolvedPath)?.toLowerCase() !== claimedSha256
        ) {
            return null;
        }
        return { path: resolvedPath, sha256: claimedSha256 };
    } catch {
        return null;
    }
}

function readProviderInvocationId(launchArtifact: Record<string, unknown>): string {
    return getArtifactStringField(
        launchArtifact,
        'provider_invocation_id',
        'providerInvocationId',
        'controller_invocation_id',
        'controllerInvocationId'
    );
}

function readDelegationStartedAtUtc(launchArtifact: Record<string, unknown>): string {
    return getArtifactStringField(launchArtifact, 'delegation_started_at_utc', 'delegationStartedAtUtc');
}

function readRejectedLaunchSha256(launchArtifact: Record<string, unknown>): string {
    return getArtifactStringField(
        launchArtifact,
        'rejected_reviewer_launch_artifact_sha256',
        'rejectedReviewerLaunchArtifactSha256'
    );
}

/** What every event of this launch is matched by. */
function launchEventBinding(lane: LaunchedReviewLane, launch: PreparedReviewerLaunch) {
    return {
        lines: lane.lines,
        taskId: lane.taskId,
        reviewType: lane.reviewType,
        reviewerIdentity: lane.reviewerIdentity,
        plannedReviewerIdentity: lane.plannedReviewerIdentity,
        reviewContextSha256: launch.reviewContextSha256,
        routingEventSha256: launch.routingEventSha256,
        reviewerLaunchAttemptId: launch.reviewerLaunchAttemptId,
        providerInvocationId: readProviderInvocationId(launch.artifact)
    };
}

function findDelegationStarted(
    lane: LaunchedReviewLane, launch: PreparedReviewerLaunch, delegationStartedAtUtc: string
): MatchingReviewerDelegationStartedTelemetry | null {
    return findMatchingReviewerDelegationStartedTelemetry({
        ...launchEventBinding(lane, launch),
        launchBindingSha256: launch.launchBindingSha256,
        preparedLaunchEventSha256: launch.preparedLaunchEventSha256,
        delegationStartedAtUtc
    });
}

function isLaunchCompletionRecorded(
    lane: LaunchedReviewLane, launch: PreparedReviewerLaunch, launchArtifactSha256: string, delegationStartedAtUtc: string
): boolean {
    return hasMatchingReviewerLaunchCompletedTelemetry({
        ...launchEventBinding(lane, launch),
        launchArtifactSha256,
        delegationStartedAtUtc,
        launchCompletedAtUtc: getArtifactStringField(
            launch.artifact,
            'launch_completed_at_utc',
            'launchCompletedAtUtc'
        )
    });
}

/** Null when the control artifact claims no state its own fields support. */
export function readDeclaredLaunchState(
    lane: LaunchedReviewLane, launch: PreparedReviewerLaunch
): DeclaredLaunchState | null {
    const { artifact } = launch;
    const evidenceType = getArtifactStringField(artifact, 'evidence_type', 'artifact_type');
    const attestationState = getArtifactStringField(artifact, 'attestation_state', 'attestationState');
    const findingsValidationFailure = evidenceType === COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE
        && attestationState === 'launch_failed'
        && getArtifactStringField(
            artifact,
            'launch_failure_stage',
            'launchFailureStage'
        ) === 'review_findings_validation';
    const findingsValidationArtifact = findingsValidationFailure
        ? authenticateFindingsValidationArtifact(lane.repoRoot, artifact)
        : null;
    const declaresProviderFailure = (
        evidenceType === PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE
        || findingsValidationFailure
    )
        && PROVIDER_FAILED_ATTESTATION_STATES.has(attestationState)
        && hasDelegationStartedEvidence(artifact);
    let state: DeclaredLaunchState['state'] | null = null;
    if (evidenceType === PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE && attestationState === 'prepared') {
        state = 'prepared';
    } else if (
        declaresProviderFailure
        || (
            evidenceType === PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE
            && attestationState === 'delegation_started'
            && hasDelegationStartedEvidence(artifact)
        )
    ) {
        state = 'delegation_started';
    } else if (
        evidenceType === COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE
        && attestationState === 'launched'
        && hasCompletedReviewerLaunchEvidence(artifact)
        && findDelegationStarted(lane, launch, readDelegationStartedAtUtc(artifact))
    ) {
        state = isLaunchCompletionRecorded(lane, launch, launch.artifactSha256, readDelegationStartedAtUtc(artifact))
            ? 'launched'
            : 'completion_recovery';
    }
    return state && { state, declaresProviderFailure, findingsValidationFailure, findingsValidationArtifact };
}

function isProviderFailureRecorded(
    lane: LaunchedReviewLane,
    launch: PreparedReviewerLaunch,
    declared: DeclaredLaunchState,
    delegationStarted: { sequence: number | null; atUtc: string }
): boolean {
    const { findingsValidationFailure, findingsValidationArtifact } = declared;
    if (findingsValidationFailure && !findingsValidationArtifact) {
        return false;
    }
    return hasMatchingReviewerProviderFailureTelemetry({
        timelineIntegrityVerified: true,
        ...launchEventBinding(lane, launch),
        delegationStartedAtUtc: delegationStarted.atUtc,
        delegationStartedSequence: delegationStarted.sequence,
        ...(findingsValidationArtifact
            ? {
                reviewerLaunchArtifactSha256: launch.artifactSha256,
                rejectedReviewerLaunchArtifactSha256: readRejectedLaunchSha256(launch.artifact),
                launchFailureStage: 'review_findings_validation',
                reviewFindingsValidationArtifactPath: findingsValidationArtifact.path,
                reviewFindingsValidationArtifactSha256: findingsValidationArtifact.sha256
            }
            : {})
    }) && (!findingsValidationFailure
        || isLaunchCompletionRecorded(lane, launch, readRejectedLaunchSha256(launch.artifact), delegationStarted.atUtc));
}

/** Null when the artifact claims a provider failure that no event confirms. */
export function resolveRecordedLaunchState(
    lane: LaunchedReviewLane, launch: PreparedReviewerLaunch, declared: DeclaredLaunchState
): RecordedLaunchState | null {
    const delegationStartedAtUtc = readDelegationStartedAtUtc(launch.artifact);
    if (declared.state !== 'delegation_started') {
        return { state: declared.state, delegationStartedSequence: null };
    }
    const started = findDelegationStarted(lane, launch, delegationStartedAtUtc);
    const delegationStartedSequence = started?.taskSequence ?? null;
    if (started && isProviderFailureRecorded(lane, launch, declared,
        { sequence: delegationStartedSequence, atUtc: delegationStartedAtUtc })) {
        return { state: 'provider_failed', delegationStartedSequence };
    }
    if (declared.declaresProviderFailure) {
        return null;
    }
    return { state: started ? 'delegation_started' : 'delegation_start_recovery', delegationStartedSequence };
}

function findLatestRecordedResult(lane: LaunchedReviewLane): Readonly<Record<string, unknown>> | null {
    if (lane.route) return routeLatestLaneEvent(lane.route, 'REVIEW_RECORDED', lane.reviewType);
    for (const index of nativeReverseEntryIndices(lane.lines)) {
        countNextStepWork('visit:lost_recorded_receipt_candidate');
        const event = lane.lines[index].record;
        if (event?.event_type === 'REVIEW_RECORDED' && isPlainRecord(event.details)
            && event.details.review_type === lane.reviewType) return event;
    }
    return null;
}

function isRecordedResultUnauthenticated(
    lane: LaunchedReviewLane, launchReviewContextSha256: string, review: ReviewArtifactState
): boolean {
    if (review.recordedResultUnauthenticated === true) return true;
    if (!review.receiptExists || review.receiptContractCurrent !== false || !review.contextCurrent) return false;
    // A well-formed but altered receipt can fail its contract too. Only a signed result for this exact
    // context may identify the lost bytes; context rebinding or an implementation edit alone cannot.
    const recorded = findLatestRecordedResult(lane);
    const recordedDetails = recorded && isPlainRecord(recorded.details) ? recorded.details : null;
    const recordedIntegrity = recorded && isPlainRecord(recorded.integrity) ? recorded.integrity : null;
    const receiptPin = String(recordedDetails?.receipt_snapshot_sha256 || '').trim().toLowerCase();
    return Boolean(recorded?.actor === 'gate' && recordedIntegrity?.event_sha256
        && recordedDetails?.task_id === lane.taskId && recordedDetails?.review_context_sha256 === launchReviewContextSha256
        && /^[0-9a-f]{64}$/u.test(receiptPin))
        && fileSha256(review.receiptPath) !== receiptPin;
}

function isCompletedReviewOutputLost(
    lane: LaunchedReviewLane, launchArtifact: Record<string, unknown>, reviewOutputPath: string
): boolean {
    return !reviewerArtifactSha256(reviewOutputPath)
        && !(Number.isFinite(Date.parse(getArtifactStringField(launchArtifact, 'review_output_source_mtime_utc')))
            && typeof launchArtifact.review_output_source_mtime_ms === 'number'
            && Number.isFinite(launchArtifact.review_output_source_mtime_ms)
            && hasReviewerOutputCopy({ repoRoot: lane.repoRoot, taskId: lane.taskId, reviewType: lane.reviewType,
                outputPath: reviewOutputPath,
                sha256: getArtifactStringField(launchArtifact, 'review_output_sha256').toLowerCase() }));
}

/** Why the attempt can no longer go on, or null. A stale attempt belongs to a context or routing the lane has left. */
export function findLaunchOrphanedReason(
    lane: LaunchedReviewLane,
    launch: PreparedReviewerLaunch,
    attempt: { recorded: RecordedLaunchState; reviewOutputPath: string | null; stale: boolean },
    review: ReviewArtifactState
): string | null {
    const { recorded: { state, delegationStartedSequence }, reviewOutputPath } = attempt;
    if (state === 'launched') {
        const recordedResultUnauthenticated = isRecordedResultUnauthenticated(lane, launch.reviewContextSha256, review);
        const resultPresent = review.artifactExists && review.receiptExists;
        // A present report or receipt that the recorded result does not authenticate is lost, like a missing one.
        if (reviewOutputPath && (!resultPresent || recordedResultUnauthenticated)
            && isCompletedReviewOutputLost(lane, launch.artifact, reviewOutputPath)) {
            return LOST_REVIEW_OUTPUT_ORPHANED_REASON;
        }
        // The completed output cannot be recorded against a replacement context. Keep the authenticated
        // attempt available to the existing lane-only recovery instead of trying to route over it.
        return attempt.stale && !resultPresent ? 'review_context_changed_after_launch_completed' : null;
    }
    if (state === 'delegation_started' && reviewOutputPath && !reviewerArtifactSha256(reviewOutputPath)
        && hasControllerResumeAfterSequence(lane.lines, delegationStartedSequence)) {
        return SILENT_LAUNCH_ORPHANED_REASON;
    }
    if (state === 'completion_recovery') {
        // The persisted completion binds no report digest, so the result gate could not authenticate the
        // report after a recovery. Route to the lane restart instead of a recovery the gate refuses.
        return reviewOutputPath && !boundReviewOutputSha256(launch.artifact)
            ? LOST_REVIEW_OUTPUT_ORPHANED_REASON : null;
    }
    // Its review context was rebuilt (lost or changed) after the attempt was prepared: the attempt can
    // never complete for the current context, and routing refuses while it is open.
    return attempt.stale && state !== 'provider_failed' ? 'review_context_changed_before_launch_completed' : null;
}
