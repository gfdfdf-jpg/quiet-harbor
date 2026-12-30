import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { LOST_LAUNCH_CONTROL_RECOVERY } from '../../../../gates/review/review-artifact-recovery';
import { isCompletedLaunchOutputOlderThanPrepared } from '../result/review-result-output-safety';
import {
    assertArtifactReviewLaneEvidence,
    type AuthenticatedReviewLaneContract
} from '../review-lane-contract';
import {
    normalizePath,
    type ReviewDependencyTimelineEvent
} from './review-launch-entrypoints';
import {
    getLaunchAttemptStanding,
    isCompletedReviewerLaunchAttemptConsumed,
    type LaunchAttemptStanding,
    isReviewerLaunchAttemptSupersededByAuthenticatedRestart
} from './reviewer-handoff-support';
import type { ReviewerLaunchBinding } from './reviewer-launch-attempt';
import {
    REVIEWER_LAUNCH_LANE_RESERVATION_EVIDENCE_TYPE,
    reviewerLaunchPathsEqual
} from './reviewer-launch-lane-transaction';

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface ReviewerLaunchLaneStateDependencies {
    findMatchingReviewerLaunchPreparedEvent: typeof import('../index').findMatchingReviewerLaunchPreparedEvent;
    getStringField: typeof import('../index').getStringField;
    readJsonObjectIfPresent: typeof import('../index').readJsonObjectIfPresent;
    resolveReviewerLaunchArtifactPathForWrite: typeof import('../index').resolveReviewerLaunchArtifactPathForWrite;
}

/** The lane and the control artifact path one preparation asks for. Valid only inside the lane transaction. */
export interface ReviewerLaunchLane {
    readonly repoRoot: string;
    readonly taskId: string;
    readonly reviewType: string;
    readonly launchArtifactPath: string;
    readonly timelinePath: string;
    readonly timelineEvents: ReviewDependencyTimelineEvent[];
}

export interface ExistingReviewerLaunch {
    readonly artifact: Record<string, unknown>;
    readonly evidenceType: string;
    readonly attestationState: string;
    readonly launchAttemptId: string;
    readonly standing: LaunchAttemptStanding;
    /** An authenticated review restart already retired this attempt. */
    readonly superseded: boolean;
    /** The completed output predates its own preparation, so record-review-result refuses it every time. */
    readonly unrecordable: boolean;
}

export interface ReviewerLaunchLaneReservation {
    readonly evidence: Record<string, unknown>;
    readonly launchArtifactPath: string;
    readonly launchAttemptId: string;
    readonly reviewContextSha256: string;
    readonly routingEventSha256: string;
    readonly launchBindingSha256: string;
}

export interface ReviewerLaunchLaneState {
    readonly existing: ExistingReviewerLaunch | null;
    readonly reservation: ReviewerLaunchLaneReservation | null;
}

export function readLaneReservation(
    lane: ReviewerLaunchLane,
    laneReservationPath: string,
    deps: Omit<ReviewerLaunchLaneStateDependencies, 'findMatchingReviewerLaunchPreparedEvent'>
): ReviewerLaunchLaneReservation | null {
    const { getStringField } = deps;
    const laneReservationExists = fs.existsSync(laneReservationPath);
    const evidence = deps.readJsonObjectIfPresent(laneReservationPath);
    if (laneReservationExists && !evidence) {
        throw new Error(
            `Reviewer launch lane reservation must contain valid JSON object metadata: ` +
            `${normalizePath(laneReservationPath)}. ${LOST_LAUNCH_CONTROL_RECOVERY}`
        );
    }
    if (!evidence) {
        return null;
    }
    const launchAttemptId = getStringField(
        evidence,
        'reviewer_launch_attempt_id',
        'reviewerLaunchAttemptId'
    ).toLowerCase();
    const reviewContextSha256 = getStringField(evidence, 'review_context_sha256', 'reviewContextSha256').toLowerCase();
    const routingEventSha256 = getStringField(evidence, 'routing_event_sha256', 'routingEventSha256').toLowerCase();
    const launchBindingSha256 = getStringField(evidence, 'launch_binding_sha256', 'launchBindingSha256').toLowerCase();
    const artifactPathValue = getStringField(
        evidence,
        'reviewer_launch_artifact_path',
        'reviewerLaunchArtifactPath'
    );
    if (
        Number(evidence.schema_version) !== 1
        || getStringField(evidence, 'evidence_type', 'evidenceType') !== REVIEWER_LAUNCH_LANE_RESERVATION_EVIDENCE_TYPE
        || getStringField(evidence, 'task_id', 'taskId') !== lane.taskId
        || getStringField(evidence, 'review_type', 'reviewType').toLowerCase() !== lane.reviewType
        || !UUID_V4_PATTERN.test(launchAttemptId)
        || !SHA256_PATTERN.test(reviewContextSha256)
        || !SHA256_PATTERN.test(routingEventSha256)
        || !SHA256_PATTERN.test(launchBindingSha256)
        || !artifactPathValue
    ) {
        throw new Error(
            `Reviewer launch lane reservation is malformed or belongs to another lane: ` +
            `${normalizePath(laneReservationPath)}. ${LOST_LAUNCH_CONTROL_RECOVERY}`
        );
    }
    const launchArtifactPath = deps.resolveReviewerLaunchArtifactPathForWrite({
        repoRoot: lane.repoRoot,
        taskId: lane.taskId,
        reviewType: lane.reviewType,
        artifactPathValue
    });
    if (!reviewerLaunchPathsEqual(launchArtifactPath, artifactPathValue)) {
        throw new Error(
            `Reviewer launch lane reservation must use its resolved task-owned artifact path: ` +
            `${normalizePath(laneReservationPath)}. ${LOST_LAUNCH_CONTROL_RECOVERY}`
        );
    }
    return {
        evidence,
        launchArtifactPath,
        launchAttemptId,
        reviewContextSha256,
        routingEventSha256,
        launchBindingSha256
    };
}

/** Read and authenticate what already occupies the lane: its control artifact and its reservation. */
export function readReviewerLaunchLaneState(
    lane: ReviewerLaunchLane,
    laneReservationPath: string,
    reviewLaneContract: AuthenticatedReviewLaneContract,
    deps: ReviewerLaunchLaneStateDependencies
): ReviewerLaunchLaneState {
    const { taskId, reviewType, launchArtifactPath, timelinePath, timelineEvents } = lane;
    const artifact = deps.readJsonObjectIfPresent(launchArtifactPath);
    let supersededPreparedEvidence: Record<string, unknown> | undefined;
    const superseded = artifact
        ? isReviewerLaunchAttemptSupersededByAuthenticatedRestart(
            timelinePath, taskId, reviewType, launchArtifactPath, artifact,
            (evidence) => { supersededPreparedEvidence = evidence; }
        ) : false;
    const reservation = readLaneReservation(lane, laneReservationPath, deps);
    if (reservation) {
        const reservationBelongsToSupersededAttempt = supersededPreparedEvidence
            && reviewerLaunchPathsEqual(reservation.launchArtifactPath, launchArtifactPath)
            && ['reviewer_launch_attempt_id', 'review_context_sha256', 'routing_event_sha256', 'launch_binding_sha256']
                .every((field) => reservation.evidence[field] === supersededPreparedEvidence![field]);
        assertArtifactReviewLaneEvidence(reservation.evidence, reviewLaneContract, 'Reviewer launch lane reservation',
            reservationBelongsToSupersededAttempt ? supersededPreparedEvidence : undefined);
    }
    if (artifact) {
        assertArtifactReviewLaneEvidence(
            artifact,
            reviewLaneContract,
            'Reviewer launch artifact',
            supersededPreparedEvidence
        );
    }
    if (fs.existsSync(launchArtifactPath) && !artifact) {
        throw new Error(
            `Reviewer launch artifact must contain valid JSON object metadata: ${normalizePath(launchArtifactPath)}. ${LOST_LAUNCH_CONTROL_RECOVERY}`
        );
    }
    return {
        existing: artifact
            ? {
                artifact,
                evidenceType: deps.getStringField(artifact, 'evidence_type', 'artifact_type'),
                attestationState: deps.getStringField(artifact, 'attestation_state', 'attestationState'),
                launchAttemptId: deps.getStringField(artifact, 'reviewer_launch_attempt_id', 'reviewerLaunchAttemptId'),
                standing: getLaunchAttemptStanding(lane, artifact, launchArtifactPath),
                superseded,
                unrecordable: !superseded && isCompletedLaunchOutputOlderThanPrepared(launchArtifactPath, timelineEvents)
            }
            : null,
        reservation
    };
}

/** Contradicted by the history or without its lane reservation, an open attempt can neither go on nor be failed. */
export function getOpenLaunchWayOn(
    launchState: string,
    standing: LaunchAttemptStanding,
    reservation: ReviewerLaunchLaneReservation | null,
    usualWayOn: string
): string {
    if (standing === 'contradicted') {
        return `The launch artifact contradicts the current attempt in the task history. ${LOST_LAUNCH_CONTROL_RECOVERY}`;
    }
    return reservation || launchState === 'launched'
        ? usualWayOn
        : `Its lane reservation is missing. ${LOST_LAUNCH_CONTROL_RECOVERY}`;
}

/** A started attempt, or a completed one whose result is not recorded yet, must finish before another is prepared. */
export function assertExistingReviewerLaunchFinished(
    lane: ReviewerLaunchLane,
    existing: ExistingReviewerLaunch,
    reservation: ReviewerLaunchLaneReservation | null,
    contextSha256: string,
    deps: ReviewerLaunchLaneStateDependencies
): void {
    const { reviewType, launchArtifactPath, timelineEvents } = lane;
    // No reviewer can have started for an attempt the history never saw: it is resumed or replaced.
    if (existing.superseded || existing.standing === 'unrecorded') return;
    const preparedWithoutReservation = existing.attestationState === 'prepared' && existing.launchAttemptId && !reservation;
    if (existing.attestationState === 'delegation_started' || existing.standing === 'contradicted' || preparedWithoutReservation) {
        throw new Error(
            `The immutable reviewer launch attempt is already ${existing.attestationState} for '${reviewType}'. ` +
            getOpenLaunchWayOn(existing.attestationState, existing.standing, reservation,
                'Complete it or record-reviewer-launch-failed before preparing another attempt.')
        );
    }
    if (
        existing.attestationState === 'launched'
        && !existing.unrecordable
        && !isCompletedReviewerLaunchAttemptConsumed(timelineEvents, existing.artifact)
    ) {
        if (deps.getStringField(existing.artifact, 'review_context_sha256', 'reviewContextSha256') !== contextSha256) {
            throw new Error(`The immutable reviewer launch attempt is already launched for '${reviewType}', but its control artifact has a stale context binding at `
                + `${normalizePath(launchArtifactPath)}. ${LOST_LAUNCH_CONTROL_RECOVERY}`);
        }
        throw new Error(
            `The immutable reviewer launch attempt is already launched for '${reviewType}'. ` +
            'Record its returned review with the command next-step prints instead of preparing another attempt.'
        );
    }
}

function getActiveLaunchState(
    lane: ReviewerLaunchLane,
    candidateArtifactPath: string,
    candidateArtifact: Record<string, unknown>,
    deps: ReviewerLaunchLaneStateDependencies
): string | null {
    if (isReviewerLaunchAttemptSupersededByAuthenticatedRestart(
        lane.timelinePath,
        lane.taskId,
        lane.reviewType,
        candidateArtifactPath,
        candidateArtifact
    )) {
        return null;
    }
    const candidateState = deps.getStringField(
        candidateArtifact,
        'attestation_state',
        'attestationState'
    );
    if (candidateState === 'prepared' || candidateState === 'delegation_started') {
        return candidateState;
    }
    if (
        candidateState === 'launched'
        && !isCompletedReviewerLaunchAttemptConsumed(lane.timelineEvents, candidateArtifact)
        && !isCompletedLaunchOutputOlderThanPrepared(candidateArtifactPath, lane.timelineEvents)
    ) {
        return candidateState;
    }
    return null;
}

function reservationMatchesBinding(
    reservation: ReviewerLaunchLaneReservation,
    { identity, launchBindingSha256 }: ReviewerLaunchBinding
): boolean {
    return reservation.reviewContextSha256 === identity.reviewContextSha256
        && reservation.routingEventSha256 === identity.routingEventSha256
        && reservation.launchBindingSha256 === launchBindingSha256;
}

/** The attempt id reserved for exactly this binding at this artifact path, if any. */
export function getReservedReviewerLaunchAttemptId(
    reservation: ReviewerLaunchLaneReservation | null,
    launchArtifactPath: string,
    binding: ReviewerLaunchBinding
): string | null {
    return reservation
        && reservationMatchesBinding(reservation, binding)
        && reviewerLaunchPathsEqual(reservation.launchArtifactPath, launchArtifactPath)
        ? reservation.launchAttemptId
        : null;
}

function assertLaneNotReservedElsewhere(
    lane: ReviewerLaunchLane,
    reservation: ReviewerLaunchLaneReservation,
    binding: ReviewerLaunchBinding,
    deps: ReviewerLaunchLaneStateDependencies
): void {
    const reservedLaunchArtifactPath = reservation.launchArtifactPath;
    if (reviewerLaunchPathsEqual(reservedLaunchArtifactPath, lane.launchArtifactPath)) {
        return;
    }
    const reservedArtifactExists = fs.existsSync(reservedLaunchArtifactPath);
    const reservedArtifact = deps.readJsonObjectIfPresent(reservedLaunchArtifactPath);
    if (reservedArtifactExists && !reservedArtifact) {
        throw new Error(
            `Reserved reviewer launch artifact must contain valid JSON object metadata: ` +
            `${normalizePath(reservedLaunchArtifactPath)}. ${LOST_LAUNCH_CONTROL_RECOVERY}`
        );
    }
    const reservedActiveState = reservedArtifact
        ? getActiveLaunchState(lane, reservedLaunchArtifactPath, reservedArtifact, deps)
        : null;
    if (reservedActiveState || (reservationMatchesBinding(reservation, binding) && !reservedArtifact)) {
        throw new Error(
            `Reviewer launch lane '${lane.taskId}/${lane.reviewType}' is already reserved at ` +
            `${normalizePath(reservedLaunchArtifactPath)} ` +
            `(attempt '${reservation.launchAttemptId}', state '${reservedActiveState || 'preparing'}'). ` +
            'Retry that exact artifact path or finish/fail the existing attempt before choosing another path.'
        );
    }
}

function assertNoActivePreparedLaunchElsewhere(
    lane: ReviewerLaunchLane,
    reservation: ReviewerLaunchLaneReservation | null,
    binding: ReviewerLaunchBinding,
    deps: ReviewerLaunchLaneStateDependencies
): void {
    const { repoRoot, taskId, reviewType, launchArtifactPath, timelineEvents } = lane;
    const { getStringField } = deps;
    for (const event of timelineEvents) {
        if (event.event_type !== 'REVIEWER_LAUNCH_PREPARED' || !event.integrity?.event_sha256) {
            continue;
        }
        const details = event.details || {};
        const eventAttemptId = getStringField(
            details,
            'reviewer_launch_attempt_id',
            'reviewerLaunchAttemptId'
        ).toLowerCase();
        const matchingEvent = deps.findMatchingReviewerLaunchPreparedEvent(timelineEvents, {
            ...binding.identity,
            reviewerLaunchAttemptId: eventAttemptId,
            launchBindingSha256: binding.launchBindingSha256,
            preparedLaunchEventSha256: event.integrity.event_sha256,
            minSequenceExclusive: binding.routingEventSequence
        });
        if (matchingEvent !== event) {
            continue;
        }
        const eventArtifactPath = deps.resolveReviewerLaunchArtifactPathForWrite({
            repoRoot,
            taskId,
            reviewType,
            artifactPathValue: getStringField(
                details,
                'reviewer_launch_artifact_path',
                'reviewerLaunchArtifactPath'
            )
        });
        const eventArtifactExists = fs.existsSync(eventArtifactPath);
        const eventArtifact = deps.readJsonObjectIfPresent(eventArtifactPath);
        if (!eventArtifact) {
            throw new Error(
                `Current reviewer launch telemetry references a missing or malformed control artifact: ` +
                `${normalizePath(eventArtifactPath)}. ${LOST_LAUNCH_CONTROL_RECOVERY}`
            );
        }
        const eventActiveState = getActiveLaunchState(lane, eventArtifactPath, eventArtifact, deps);
        if (eventActiveState && !reviewerLaunchPathsEqual(eventArtifactPath, launchArtifactPath)) {
            throw new Error(
                `Reviewer launch lane '${taskId}/${reviewType}' already has an active ` +
                `${eventActiveState} attempt '${eventAttemptId}' at ${normalizePath(eventArtifactPath)}. ` +
                getOpenLaunchWayOn(eventActiveState, getLaunchAttemptStanding(lane, eventArtifact, eventArtifactPath), reservation,
                    'Complete or fail it before preparing another artifact path.')
            );
        }
        if (!eventArtifactExists) {
            throw new Error(
                `Current reviewer launch telemetry references a missing control artifact: ` +
                `${normalizePath(eventArtifactPath)}. ${LOST_LAUNCH_CONTROL_RECOVERY}`
            );
        }
    }
}

/** Refuse a lane that another active attempt owns, then resume the prepared or reserved attempt or start a new one. */
export function resolveReviewerLaunchAttemptId(
    lane: ReviewerLaunchLane,
    { existing, reservation }: ReviewerLaunchLaneState,
    binding: ReviewerLaunchBinding,
    deps: ReviewerLaunchLaneStateDependencies
): string {
    const { launchArtifactPath } = lane;
    if (reservation) {
        assertLaneNotReservedElsewhere(lane, reservation, binding, deps);
    }
    assertNoActivePreparedLaunchElsewhere(lane, reservation, binding, deps);
    const reservedLaunchAttemptId = getReservedReviewerLaunchAttemptId(reservation, launchArtifactPath, binding);
    if (!existing) {
        return reservedLaunchAttemptId ?? randomUUID();
    }
    const existingLaunchAttemptId = existing.launchAttemptId;
    const hasImmutableAttemptId = UUID_V4_PATTERN.test(existingLaunchAttemptId);
    if (existing.standing === 'unrecorded') {
        return reservedLaunchAttemptId === existingLaunchAttemptId.toLowerCase() ? reservedLaunchAttemptId : randomUUID();
    }
    if (
        reservedLaunchAttemptId !== null
        && reservedLaunchAttemptId !== existingLaunchAttemptId.toLowerCase()
        && hasImmutableAttemptId
        && getActiveLaunchState(lane, launchArtifactPath, existing.artifact, deps)
    ) {
        throw new Error(
            `Reviewer launch lane reservation attempt '${reservedLaunchAttemptId}' does not match active control ` +
            `attempt '${existingLaunchAttemptId}' at ${normalizePath(launchArtifactPath)}.`
        );
    }
    return existing.attestationState === 'prepared' && !existing.superseded && hasImmutableAttemptId
        ? existingLaunchAttemptId.toLowerCase()
        : randomUUID();
}
