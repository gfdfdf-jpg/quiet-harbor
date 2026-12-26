import { fileSha256 } from '../../../../gate-runtime/hash';
import {
    emitReviewOutputCorrectionFullReviewRequiredEventAsync,
    emitReviewOutputCorrectionTransportEventAsync
} from '../../../../gate-runtime/lifecycle-events';
import { taskEventAppendHasBlockingFailure } from '../../../../gate-runtime/task-events';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import {
    hasCommittedReviewOutputCorrectionTransportEvent,
    type ReviewOutputCorrectionArtifact
} from '../../../../gates/review/review-output-correction';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { normalizePath } from '../../../../gates/shared/helpers';
import { getStringField } from '../launch/review-launch-artifact-fields';
import { readDependencyTimelineEvents } from './review-dependency-timeline';

/** A correction package whose transport is already persisted, with the package hashes before and after that write. */
export interface PersistedCorrectionTransportSelection {
    artifact: ReviewOutputCorrectionArtifact;
    artifactPath: string;
    previousArtifactFileSha256: string;
    artifactFileSha256: string;
}

interface CorrectionTransportEventSubject {
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    providerInvocationId: string | null;
}

/** After a failed emit, a committed event for the same package means the selection stands and must not be rolled back. */
export function correctionTransportEventMatchesPersistedSelection(options: {
    timelinePath: string;
    reviewType: string;
    selection: Pick<PersistedCorrectionTransportSelection, 'artifact' | 'artifactFileSha256'> | null;
}): boolean {
    return options.selection !== null && hasCommittedReviewOutputCorrectionTransportEvent({
        timelineEvents: readDependencyTimelineEvents(options.timelinePath),
        reviewType: options.reviewType,
        correctionArtifactSha256: options.selection.artifact.artifact_sha256 || '',
        correctionPackageSha256: options.selection.artifactFileSha256
    });
}

export function buildCorrectionTransportEventDetails(
    selection: PersistedCorrectionTransportSelection,
    subject: CorrectionTransportEventSubject
): Record<string, unknown> {
    const binding = selection.artifact.transport_binding;
    return {
        task_id: subject.taskId,
        review_type: subject.reviewType,
        reviewer_identity: subject.reviewerIdentity,
        reviewer_attempt_id: selection.artifact.binding.reviewer_attempt_id,
        reviewer_invocation_event_sha256:
            selection.artifact.binding.reviewer_invocation_event_sha256,
        provider_id: binding?.provider_id || null,
        provider_invocation_id: subject.providerInvocationId,
        provider_capabilities: binding?.provider_capabilities || null,
        provider_capabilities_sha256: binding?.provider_capabilities_sha256 || null,
        session_availability: binding?.session_availability || null,
        availability_attestation_source: binding?.availability_attestation?.attestation_source || null,
        availability_evidence_type: binding?.availability_attestation?.evidence_type || null,
        availability_provider_invocation_event_sha256:
            binding?.availability_attestation?.provider_invocation_event_sha256 || null,
        availability_provider_response_sha256:
            binding?.availability_attestation?.provider_response_sha256 || null,
        selected_transport: selection.artifact.recovery.selected_transport,
        correction_attempt: selection.artifact.recovery.correction_attempt,
        previous_correction_package_sha256: selection.previousArtifactFileSha256,
        correction_package_sha256: selection.artifactFileSha256,
        correction_artifact_path: normalizePath(selection.artifactPath),
        correction_artifact_sha256: selection.artifact.artifact_sha256
    };
}

export async function emitCorrectionTransportSelection(
    repoRoot: string,
    selection: PersistedCorrectionTransportSelection,
    subject: CorrectionTransportEventSubject
): Promise<void> {
    const details = buildCorrectionTransportEventDetails(selection, subject);
    const selectedTransport = selection.artifact.recovery.selected_transport;
    if (
        selectedTransport !== 'full_reviewer_relaunch'
        && selectedTransport !== 'live_reviewer_continuation'
        && selectedTransport !== 'api_conversation_continuation'
    ) {
        throw new Error(`Correction transport selection produced unsupported transport '${selectedTransport}'.`);
    }
    const orchestratorRoot = gateHelpers.joinOrchestratorPath(repoRoot, '');
    const event = selectedTransport === 'full_reviewer_relaunch'
        ? await emitReviewOutputCorrectionFullReviewRequiredEventAsync(
            orchestratorRoot,
            subject.taskId,
            subject.reviewType,
            details
        )
        : await emitReviewOutputCorrectionTransportEventAsync(
            orchestratorRoot,
            subject.taskId,
            subject.reviewType,
            selectedTransport,
            details
        );
    if (!event || taskEventAppendHasBlockingFailure(event, false)) {
        throw new Error(`Correction transport telemetry failed for '${subject.reviewType}'.`);
    }
}

const TRANSPORT_EVENT_TYPES = new Set([
    'REVIEW_OUTPUT_CORRECTION_LIVE_CONTINUATION',
    'REVIEW_OUTPUT_CORRECTION_API_CONTINUATION',
    'REVIEW_OUTPUT_CORRECTION_ONLY_INVOCATION',
    'REVIEW_OUTPUT_CORRECTION_FULL_REVIEW_REQUIRED'
]);

interface RequestedTransportSelection {
    reviewType: string;
    sessionAvailability: string;
    reviewerIdentity: string;
    providerInvocationId: string;
    attestationSource: string;
}

/** The selection whose event was lost after its package was written, rebuilt from the event it replaced. */
function findUnrecordedSelection(
    correctionArtifact: ReviewOutputCorrectionArtifact,
    artifactPath: string,
    requested: RequestedTransportSelection,
    timelineEvents: ReviewDependencyTimelineEvent[]
): PersistedCorrectionTransportSelection | null {
    const predecessorEvent = [...timelineEvents].reverse().find((event) => {
        const details = event.details || {};
        return event.event_type === 'REVIEW_OUTPUT_CORRECTION_REQUIRED'
            && getStringField(details, 'review_type', 'reviewType').toLowerCase() === requested.reviewType
            && Number(details.correction_attempt) === correctionArtifact.recovery.correction_attempt
            && getStringField(details, 'reviewer_identity', 'reviewerIdentity')
                === requested.reviewerIdentity
            && getStringField(details, 'provider_invocation_id', 'providerInvocationId')
                === requested.providerInvocationId
            && getStringField(details, 'reviewer_invocation_event_sha256')
                === correctionArtifact.binding.reviewer_invocation_event_sha256;
    });
    const previousArtifactFileSha256 = getStringField(
        predecessorEvent?.details || {},
        'correction_package_sha256'
    ).toLowerCase();
    const artifactFileSha256 = String(fileSha256(artifactPath) || '').toLowerCase();
    const predecessorAlreadyConsumed = timelineEvents.some((event) => (
        TRANSPORT_EVENT_TYPES.has(event.event_type)
        && getStringField(event.details || {}, 'previous_correction_package_sha256')
            === previousArtifactFileSha256
    ));
    return predecessorEvent
        && /^[0-9a-f]{64}$/u.test(previousArtifactFileSha256)
        && /^[0-9a-f]{64}$/u.test(artifactFileSha256)
        && !predecessorAlreadyConsumed
        ? { artifact: correctionArtifact, artifactPath, previousArtifactFileSha256, artifactFileSha256 }
        : null;
}

/** A frozen selection may only be confirmed or have its lost event recorded; any other request is refused. */
export function resolveFrozenTransportSelection(
    correctionArtifact: ReviewOutputCorrectionArtifact,
    artifactPath: string,
    requested: RequestedTransportSelection,
    timelineEvents: ReviewDependencyTimelineEvent[]
): { status: 'recorded' } | { status: 'unrecorded'; selection: PersistedCorrectionTransportSelection } {
    const attestation = correctionArtifact.transport_binding?.availability_attestation;
    const recordedEvent = [...timelineEvents].reverse().find((event) => TRANSPORT_EVENT_TYPES.has(event.event_type)
        && getStringField(event.details || {}, 'correction_artifact_sha256')
            === String(correctionArtifact.artifact_sha256 || '').toLowerCase());
    const attestationMatches = correctionArtifact.transport_binding?.session_availability === requested.sessionAvailability
        && attestation?.reviewer_identity === requested.reviewerIdentity
        && attestation.provider_invocation_id === requested.providerInvocationId
        && attestation.attestation_source === requested.attestationSource.toLowerCase();
    if (attestationMatches) {
        if (recordedEvent) {
            return { status: 'recorded' };
        }
        const selection = findUnrecordedSelection(correctionArtifact, artifactPath, requested, timelineEvents);
        if (selection) {
            return { status: 'unrecorded', selection };
        }
    }
    throw new Error('Correction transport availability is already frozen and cannot be redefined.');
}
