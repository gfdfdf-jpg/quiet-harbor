import * as fs from 'node:fs';
import { sha256RedactedJsonPayload } from '../../../../core/redaction';
import { readDependencyTimelineEvents } from '../result/review-dependency-timeline';
import type { SupersededReviewerLaunchArtifactSnapshot } from './review-launch-artifact-fields';
import {
    fileSha256,
    normalizePath,
    type ReviewDependencyTimelineEvent,
    writeReviewArtifactJson
} from './review-launch-entrypoints';
import {
    buildPreparedLaunchCommandFields,
    buildPreparedReviewerLaunchCommandSet,
    buildReviewerLaunchHandoff,
    buildReviewerLaunchInputArtifact,
    getReviewerInputDigests,
    type PreparedReviewerLaunchCommandSet,
    recordReviewerLaunchInputPinned,
    recordReviewerLaunchPrepared,
    type ReviewerLaunchAttempt,
    type ReviewerLaunchAttemptDependencies,
    type ReviewerLaunchEventBinding,
    type ReviewerLaunchHandoff
} from './reviewer-launch-attempt';
import {
    getReservedReviewerLaunchAttemptId,
    type ExistingReviewerLaunch,
    type ReviewerLaunchLane,
    type ReviewerLaunchLaneReservation
} from './reviewer-launch-lane-state';

const LAUNCH_LIFECYCLE_EVENT_TYPES = [
    'REVIEWER_LAUNCH_PREPARED',
    'REVIEWER_LAUNCH_INPUT_PINNED',
    'REVIEWER_DELEGATION_STARTED',
    'REVIEWER_LAUNCH_COMPLETED',
    'REVIEWER_LAUNCH_FAILED'
];

export interface ReviewerLaunchRecoveryDependencies extends ReviewerLaunchAttemptDependencies {
    COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE: typeof import('../index').COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE;
    findMatchingReviewerLaunchInputPinnedEvent: typeof import('../index').findMatchingReviewerLaunchInputPinnedEvent;
    findRecoverableReviewerLaunchPreparedEvent: typeof import('../index').findRecoverableReviewerLaunchPreparedEvent;
    getCurrentPreparedReviewerLaunchMismatches: typeof import('../index').getCurrentPreparedReviewerLaunchMismatches;
    getStringField: typeof import('../index').getStringField;
    isCurrentCompletedReviewerLaunchArtifact: typeof import('../index').isCurrentCompletedReviewerLaunchArtifact;
    PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE: typeof import('../index').PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE;
    snapshotSupersededReviewerLaunchArtifact: typeof import('../index').snapshotSupersededReviewerLaunchArtifact;
}

/** The control artifact and the timeline as of the last durable write. */
interface ReviewerLaunchEvidence {
    readonly artifact: Record<string, unknown>;
    readonly timelineEvents: readonly ReviewDependencyTimelineEvent[];
}

/** What the prepared evidence must contain to still describe this attempt. */
interface ExpectedPreparedLaunch {
    readonly handoff: ReviewerLaunchHandoff;
    readonly preparedEvent: ReviewerLaunchEventBinding;
    readonly inputArtifact: Record<string, unknown>;
    readonly inputArtifactSha256: string;
    readonly commands: PreparedReviewerLaunchCommandSet;
}

export interface ReconciledReviewerLaunch {
    readonly artifact: Record<string, unknown>;
    readonly handoff: ReviewerLaunchHandoff;
    readonly commands: PreparedReviewerLaunchCommandSet;
    readonly launchInputArtifactSha256: string;
    readonly isPrepared: boolean;
    readonly mismatches: string[];
}

type PreparedLaunchMismatchOptions = Parameters<
    ReviewerLaunchRecoveryDependencies['getCurrentPreparedReviewerLaunchMismatches']
>[0];

function getPreparedLaunchMismatches(
    attempt: ReviewerLaunchAttempt,
    handoff: ReviewerLaunchHandoff,
    { artifact, timelineEvents }: ReviewerLaunchEvidence,
    checks: Partial<PreparedLaunchMismatchOptions>,
    deps: ReviewerLaunchRecoveryDependencies
): string[] {
    return deps.getCurrentPreparedReviewerLaunchMismatches({
        ...checks,
        artifactPath: attempt.launchArtifactPath,
        artifact,
        ...attempt.identity,
        ...getReviewerInputDigests(attempt.inputs),
        ...handoff,
        reviewTreeStateSha256: attempt.inputs.reviewTreeStateSha256 || null,
        launchBindingSha256: attempt.launchBindingSha256,
        reviewerLaunchAttemptId: attempt.reviewerLaunchAttemptId,
        routingEventSequence: attempt.routingEventSequence,
        timelineEvents
    });
}

function getCompletePreparedLaunchMismatches(
    attempt: ReviewerLaunchAttempt,
    expected: ExpectedPreparedLaunch,
    evidence: ReviewerLaunchEvidence,
    deps: ReviewerLaunchRecoveryDependencies
): string[] {
    const { commands } = expected;
    return getPreparedLaunchMismatches(attempt, expected.handoff, evidence, {
        reviewerLaunchInputArtifactSha256: expected.inputArtifactSha256,
        recordReviewerDelegationStartedLaunchArtifactPathCommand: commands.recordDelegationStartedLaunchArtifactPath,
        recordReviewerDelegationStartedCopyPastePromptCommand: commands.recordDelegationStartedCopyPastePrompt,
        completeReviewerLaunchLaunchArtifactPathCommand: commands.completeLaunchArtifactPath,
        completeReviewerLaunchCopyPastePromptCommand: commands.completeCopyPastePrompt,
        recordReviewerLaunchFailedCommand: commands.recordLaunchFailed
    }, deps);
}

function getLaunchPreparedAtUtc(
    artifact: Record<string, unknown>,
    deps: ReviewerLaunchRecoveryDependencies
): string {
    return deps.getStringField(artifact, 'launch_prepared_at_utc', 'launchPreparedAtUtc');
}

function readControlPreparedEvent(
    artifact: Record<string, unknown>,
    deps: ReviewerLaunchRecoveryDependencies
): { sha256: string; taskSequence: number; missing: boolean } {
    const sha256 = deps.getStringField(artifact, 'prepared_launch_event_sha256', 'preparedLaunchEventSha256')
        .toLowerCase();
    const rawTaskSequence = artifact.prepared_launch_event_task_sequence
        ?? artifact.preparedLaunchEventTaskSequence;
    return {
        sha256,
        taskSequence: Number(rawTaskSequence),
        missing: !sha256 && rawTaskSequence == null
    };
}

function findRecoverablePreparedEvent(
    attempt: ReviewerLaunchAttempt,
    { artifact, timelineEvents }: ReviewerLaunchEvidence,
    deps: ReviewerLaunchRecoveryDependencies
): ReviewDependencyTimelineEvent | null {
    return deps.findRecoverableReviewerLaunchPreparedEvent(timelineEvents, {
        ...attempt.identity,
        artifactPath: attempt.launchArtifactPath,
        reviewerLaunchInputArtifactPath: attempt.launchInputArtifactPath,
        reviewerLaunchAttemptId: attempt.reviewerLaunchAttemptId,
        launchBindingSha256: attempt.launchBindingSha256,
        reviewerPromptSha256: attempt.inputs.reviewerPromptSha256,
        launchPreparedAtUtc: getLaunchPreparedAtUtc(artifact, deps),
        minSequenceExclusive: attempt.routingEventSequence
    });
}

/** The crash window between the reserved control artifact and its REVIEWER_LAUNCH_PREPARED event. */
function isPreEventControlArtifact(
    attempt: ReviewerLaunchAttempt,
    existing: ExistingReviewerLaunch,
    reservation: ReviewerLaunchLaneReservation | null,
    handoff: ReviewerLaunchHandoff,
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    deps: ReviewerLaunchRecoveryDependencies
): boolean {
    const { artifact } = existing;
    const { getStringField } = deps;
    const launchPreparedAtUtc = getLaunchPreparedAtUtc(artifact, deps);
    const hasLaunchLifecycleEventForAttempt = timelineEvents.some((event) => (
        event.sequence > attempt.routingEventSequence
        && LAUNCH_LIFECYCLE_EVENT_TYPES.includes(event.event_type)
        && getStringField(
            event.details || {},
            'reviewer_launch_attempt_id',
            'reviewerLaunchAttemptId'
        ).toLowerCase() === attempt.reviewerLaunchAttemptId
    ));
    const mismatches = getPreparedLaunchMismatches(attempt, handoff, { artifact, timelineEvents }, {
        deferPreparedLaunchEventValidationForRecovery: true,
        deferReviewerLaunchInputPinValidationForRecovery: true
    }, deps);
    return isPreparedControlArtifact(existing, deps)
        && getReservedReviewerLaunchAttemptId(reservation, attempt.launchArtifactPath, attempt)
            === attempt.reviewerLaunchAttemptId
        && readControlPreparedEvent(artifact, deps).missing
        && !hasLaunchLifecycleEventForAttempt
        && !fs.existsSync(attempt.launchInputArtifactPath)
        && getStringField(artifact, 'reviewer_launch_artifact_path', 'reviewerLaunchArtifactPath')
            === normalizePath(attempt.launchArtifactPath)
        && getStringField(artifact, 'reviewer_launch_input_artifact_path', 'reviewerLaunchInputArtifactPath')
            === normalizePath(attempt.launchInputArtifactPath)
        && launchPreparedAtUtc.length > 0
        && !Number.isNaN(Date.parse(launchPreparedAtUtc))
        && mismatches.length === 0;
}

function isPreparedControlArtifact(
    existing: ExistingReviewerLaunch,
    deps: ReviewerLaunchRecoveryDependencies
): boolean {
    return existing.evidenceType === deps.PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE
        && existing.attestationState === 'prepared';
}

async function recordMissingPreparedEvent(
    attempt: ReviewerLaunchAttempt,
    artifact: Record<string, unknown>,
    handoff: ReviewerLaunchHandoff,
    timelinePath: string,
    deps: ReviewerLaunchRecoveryDependencies
): Promise<ReviewerLaunchEvidence & { recoverableEvent: ReviewDependencyTimelineEvent }> {
    const launchPreparedAtUtc = getLaunchPreparedAtUtc(artifact, deps);
    const recordedEvent = await recordReviewerLaunchPrepared(
        attempt,
        launchPreparedAtUtc,
        handoff.copyPasteReviewerLaunchPromptSha256,
        deps
    );
    if (!recordedEvent) {
        throw new Error(
            `Reviewer launch preparation recovery requires REVIEWER_LAUNCH_PREPARED telemetry ` +
            `for '${attempt.identity.reviewType}'. The pre-event control artifact remains reserved for a safe retry.`
        );
    }
    const recordedArtifact = {
        ...artifact,
        reviewer_launch_prepared_event_recorded_at_utc: launchPreparedAtUtc,
        prepared_launch_event_sha256: recordedEvent.sha256,
        prepared_launch_event_task_sequence: recordedEvent.taskSequence
    };
    writeReviewArtifactJson(attempt.launchArtifactPath, recordedArtifact);
    const evidence = {
        artifact: recordedArtifact,
        timelineEvents: readDependencyTimelineEvents(timelinePath)
    };
    const recoverableEvent = findRecoverablePreparedEvent(attempt, evidence, deps);
    if (!recoverableEvent) {
        throw new Error(
            `Recovered REVIEWER_LAUNCH_PREPARED telemetry could not be rebound to ` +
            `${normalizePath(attempt.launchArtifactPath)}.`
        );
    }
    return { ...evidence, recoverableEvent };
}

/** Prefer the timeline event when the control artifact names the same event or none at all. */
function selectPreparedEvent(
    artifact: Record<string, unknown>,
    recoverableEvent: ReviewDependencyTimelineEvent | null,
    deps: ReviewerLaunchRecoveryDependencies
): { binding: ReviewerLaunchEventBinding; recoverable: boolean } {
    const recoverableSha256 = String(recoverableEvent?.integrity?.event_sha256 || '').trim().toLowerCase();
    const recoverableTaskSequence = Number(recoverableEvent?.integrity?.task_sequence);
    const control = readControlPreparedEvent(artifact, deps);
    const recoverable = recoverableEvent != null && (
        control.missing
        || (control.sha256 === recoverableSha256 && control.taskSequence === recoverableTaskSequence)
    );
    if (recoverable) {
        return { binding: { sha256: recoverableSha256, taskSequence: recoverableTaskSequence }, recoverable };
    }
    return {
        binding: {
            sha256: control.sha256,
            taskSequence: Number.isInteger(control.taskSequence) ? control.taskSequence : null
        },
        recoverable
    };
}

function findDurableInputPin(
    attempt: ReviewerLaunchAttempt,
    expected: ExpectedPreparedLaunch,
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    deps: ReviewerLaunchRecoveryDependencies
) {
    return deps.findMatchingReviewerLaunchInputPinnedEvent({
        ...attempt.identity,
        artifactPath: attempt.launchArtifactPath,
        launchBindingSha256: attempt.launchBindingSha256,
        reviewerLaunchAttemptId: attempt.reviewerLaunchAttemptId,
        preparedLaunchEventSha256: expected.preparedEvent.sha256,
        reviewerLaunchInputArtifactPath: attempt.launchInputArtifactPath,
        reviewerLaunchInputArtifactSha256: expected.inputArtifactSha256,
        timelineEvents
    });
}

/** Any pin of this attempt, including one that does not match the expected input bytes. */
function hasInputPinForAttempt(
    attempt: ReviewerLaunchAttempt,
    expected: ExpectedPreparedLaunch,
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    { getStringField }: ReviewerLaunchRecoveryDependencies
): boolean {
    return timelineEvents.some((event) => {
        if (event.event_type !== 'REVIEWER_LAUNCH_INPUT_PINNED') {
            return false;
        }
        const details = event.details || {};
        return getStringField(details, 'task_id', 'taskId') === attempt.identity.taskId
            && getStringField(details, 'review_type', 'reviewType').toLowerCase() === attempt.identity.reviewType
            && getStringField(details, 'reviewer_launch_attempt_id', 'reviewerLaunchAttemptId')
                === attempt.reviewerLaunchAttemptId
            && getStringField(details, 'prepared_launch_event_sha256', 'preparedLaunchEventSha256')
                .toLowerCase() === expected.preparedEvent.sha256;
    });
}

/** The crash window between the REVIEWER_LAUNCH_PREPARED event and the pinned reviewer input. */
async function recoverMissingInputPin(
    attempt: ReviewerLaunchAttempt,
    expected: ExpectedPreparedLaunch,
    timelinePath: string,
    deps: ReviewerLaunchRecoveryDependencies
): Promise<readonly ReviewDependencyTimelineEvent[]> {
    writeReviewArtifactJson(attempt.launchInputArtifactPath, expected.inputArtifact);
    if ((fileSha256(attempt.launchInputArtifactPath) || '') !== expected.inputArtifactSha256) {
        throw new Error(
            'Reviewer launch input recovery must reproduce the exact prepared reviewer-facing handoff.'
        );
    }
    const timelineEvents = readDependencyTimelineEvents(timelinePath);
    if (
        findDurableInputPin(attempt, expected, timelineEvents, deps)
        || hasInputPinForAttempt(attempt, expected, timelineEvents, deps)
    ) {
        return timelineEvents;
    }
    if (!await recordReviewerLaunchInputPinned(attempt, expected.preparedEvent.sha256, expected.inputArtifactSha256)) {
        throw new Error(
            `Reviewer launch preparation recovery requires REVIEWER_LAUNCH_INPUT_PINNED telemetry ` +
            `for '${attempt.identity.reviewType}'. The immutable reviewer-facing handoff hash could not be persisted.`
        );
    }
    return readDependencyTimelineEvents(timelinePath);
}

async function reconcilePreparedInputPin(
    attempt: ReviewerLaunchAttempt,
    expected: ExpectedPreparedLaunch,
    evidence: ReviewerLaunchEvidence,
    timelinePath: string,
    deps: ReviewerLaunchRecoveryDependencies
): Promise<ReviewerLaunchEvidence> {
    const { artifact } = evidence;
    let { timelineEvents } = evidence;
    const recoveryBaseArtifact: Record<string, unknown> = {
        ...artifact,
        reviewer_launch_prepared_event_recorded_at_utc: getLaunchPreparedAtUtc(artifact, deps),
        prepared_launch_event_sha256: expected.preparedEvent.sha256,
        prepared_launch_event_task_sequence: expected.preparedEvent.taskSequence
    };
    const recoveryBaseMismatches = getPreparedLaunchMismatches(
        attempt,
        expected.handoff,
        { artifact: recoveryBaseArtifact, timelineEvents },
        {
            reviewerLaunchInputArtifactSha256: expected.inputArtifactSha256,
            deferReviewerLaunchInputPinValidationForRecovery: true
        },
        deps
    );
    let durableInputPin = findDurableInputPin(attempt, expected, timelineEvents, deps);
    if (
        recoveryBaseMismatches.length === 0
        && !durableInputPin
        && !hasInputPinForAttempt(attempt, expected, timelineEvents, deps)
    ) {
        timelineEvents = await recoverMissingInputPin(attempt, expected, timelinePath, deps);
        durableInputPin = findDurableInputPin(attempt, expected, timelineEvents, deps);
    }
    if (!durableInputPin) {
        return { artifact, timelineEvents };
    }
    const reconciledFields: Record<string, unknown> = {
        reviewer_launch_input_artifact_sha256: durableInputPin.inputArtifactSha256,
        reviewer_launch_input_pinned_event_sha256: durableInputPin.eventSha256,
        reviewer_launch_input_pinned_event_task_sequence: durableInputPin.eventTaskSequence,
        ...buildPreparedLaunchCommandFields(expected.commands)
    };
    const reconciled = {
        artifact: { ...recoveryBaseArtifact, ...reconciledFields },
        timelineEvents
    };
    const requiresReconciliation = Object.entries(reconciledFields)
        .some(([field, value]) => artifact[field] !== value);
    if (
        !requiresReconciliation
        || getCompletePreparedLaunchMismatches(attempt, expected, reconciled, deps).length > 0
    ) {
        return { artifact, timelineEvents };
    }
    writeReviewArtifactJson(attempt.launchArtifactPath, reconciled.artifact);
    return reconciled;
}

/**
 * Finish whatever an interrupted preparation of this same attempt left undone, then compare the control artifact with
 * the current attempt. Evidence of another attempt is only compared, never rewritten.
 */
export async function reconcileExistingReviewerLaunch(
    attempt: ReviewerLaunchAttempt,
    lane: ReviewerLaunchLane,
    existing: ExistingReviewerLaunch,
    reservation: ReviewerLaunchLaneReservation | null,
    deps: ReviewerLaunchRecoveryDependencies
): Promise<ReconciledReviewerLaunch> {
    const handoff = buildReviewerLaunchHandoff(attempt, deps);
    let evidence: ReviewerLaunchEvidence = { artifact: existing.artifact, timelineEvents: lane.timelineEvents };
    let recoverableEvent = findRecoverablePreparedEvent(attempt, evidence, deps);
    if (
        !recoverableEvent
        && isPreEventControlArtifact(attempt, existing, reservation, handoff, evidence.timelineEvents, deps)
    ) {
        const recorded = await recordMissingPreparedEvent(attempt, existing.artifact, handoff, lane.timelinePath, deps);
        evidence = recorded;
        recoverableEvent = recorded.recoverableEvent;
    }
    const preparedEvent = selectPreparedEvent(evidence.artifact, recoverableEvent, deps);
    const inputArtifact = buildReviewerLaunchInputArtifact(attempt, handoff, preparedEvent.binding, deps);
    const inputArtifactSha256 = sha256RedactedJsonPayload(inputArtifact);
    const expected: ExpectedPreparedLaunch = {
        handoff,
        preparedEvent: preparedEvent.binding,
        inputArtifact,
        inputArtifactSha256,
        commands: buildPreparedReviewerLaunchCommandSet(
            attempt,
            inputArtifactSha256,
            handoff.copyPasteReviewerLaunchPromptSha256
        )
    };
    const isPrepared = isPreparedControlArtifact(existing, deps);
    if (
        isPrepared
        && preparedEvent.recoverable
        && deps.getStringField(
            evidence.artifact,
            'reviewer_launch_input_artifact_path',
            'reviewerLaunchInputArtifactPath'
        ) === normalizePath(attempt.launchInputArtifactPath)
    ) {
        evidence = await reconcilePreparedInputPin(attempt, expected, evidence, lane.timelinePath, deps);
    }
    return {
        artifact: evidence.artifact,
        handoff,
        commands: expected.commands,
        launchInputArtifactSha256: fileSha256(attempt.launchInputArtifactPath) || '',
        isPrepared,
        mismatches: getCompletePreparedLaunchMismatches(attempt, expected, evidence, deps)
    };
}

/** Snapshot an attempt that no longer matches, unless it is immutable or its completed result is still usable. */
export function supersedeExistingReviewerLaunch(
    attempt: ReviewerLaunchAttempt,
    lane: ReviewerLaunchLane,
    existing: ExistingReviewerLaunch,
    mismatches: string[],
    deps: ReviewerLaunchRecoveryDependencies
): SupersededReviewerLaunchArtifactSnapshot {
    if (isPreparedControlArtifact(existing, deps) && existing.launchAttemptId && !existing.superseded) {
        throw new Error(
            `Prepared reviewer launch attempt '${existing.launchAttemptId}' is immutable and no longer matches ` +
            `the requested '${attempt.identity.reviewType}' routing/context. Record-reviewer-launch-failed before creating a new audited attempt.`
        );
    }
    if (
        existing.evidenceType === deps.COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE
        && existing.attestationState === 'launched'
        && !existing.superseded
        && !existing.unrecordable
        && deps.isCurrentCompletedReviewerLaunchArtifact({
            repoRoot: attempt.repoRoot,
            artifactPath: attempt.launchArtifactPath,
            ...attempt.identity,
            ...getReviewerInputDigests(attempt.inputs),
            reviewTreeStateSha256: attempt.inputs.reviewTreeStateSha256 || null,
            routingEventSequence: attempt.routingEventSequence,
            timelineEvents: lane.timelineEvents
        })
    ) {
        throw new Error(
            `Completed reviewer launch artifact already exists: ${normalizePath(attempt.launchArtifactPath)}. ` +
            'Run record-review-invocation for this completed launch evidence instead of replacing it.'
        );
    }
    return deps.snapshotSupersededReviewerLaunchArtifact({
        artifactPath: attempt.launchArtifactPath,
        mismatches: existing.unrecordable
            ? ['completed reviewer output predates its launch preparation', ...mismatches]
            : mismatches
    });
}
