import * as path from 'node:path';

import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import type { ReviewCoverageContract } from '../review/review-coverage-ledger';
import { getReviewFindingsValidationArtifactPath } from '../review/review-findings-validation-artifact';
import {
    getReviewOutputCorrectionArtifactPath,
    getReviewOutputCorrectionLaunchArtifactPath,
    hasPendingLegacyOriginalReviewerCorrection,
    readReviewOutputCorrectionArtifact,
    type ReviewOutputCorrectionArtifact
} from '../review/review-output-correction';
import { isPathRealpathInsideRoot, normalizePath, resolvePathInsideRepo } from '../shared/helpers';
import { safeReadJson } from '../task-audit/task-audit-summary-review-common';
import { unresolvedTerminalCases } from './next-step-case-evidence-recovery';
import { fileExists } from './next-step-review-artifact-files';
import { reviewCorrectionPackageWasRecorded } from './next-step-review-correction-supersession';
import { readImmutableTaskTimelineEventLikes } from './next-step-review-timeline-evidence';

export interface ReviewOutputCorrectionHandoffEvidence {
    providerAction: string | null;
    providerResponseOutputPath?: string | null;
    launchState: string | null;
    targetReviewerIdentity: string | null;
    launchInputSha256: string | null;
    reviewerInvocationEventSha256: string | null;
    correctionProducerInvocationEventSha256: string | null;
    correctionProducerIdentity: string | null;
    correctionProviderInvocationId: string | null;
    originalProviderInvocationId: string | null;
    correctionAttestationSource: string | null;
    correctionArtifactPath?: string | null;
    originalReviewOutputPath?: string | null;
    /** The review context the original launch was bound to; its self-check must open the same context. */
    originalReviewContextPath?: string | null;
    legacyTransport?: string | null;
}

interface CorrectionTransportEvidence {
    reviewOutputCorrectionLaunchState: string | null;
    reviewOutputCorrectionProducerIdentity: string | null;
    reviewOutputCorrectionProviderInvocationId: string | null;
    reviewOutputCorrectionAttestationSource: string | null;
    reviewOutputCorrectionSessionAvailability: string | null;
    reviewOutputCorrectionOriginalProviderInvocationId: string | null;
    reviewOutputCorrectionReviewerIdentity: string | null;
    reviewOutputCorrectionHandoff: ReviewOutputCorrectionHandoffEvidence | null;
}

/** The correction part of the review state. Its field names are the public state field names. */
export interface ReviewOutputCorrectionEvidence extends CorrectionTransportEvidence {
    reviewOutputCorrectionArtifactPath: string | null;
    reviewOutputCorrectionState: string | null;
    reviewOutputCorrectionPackageRecorded: boolean;
    unresolvedNativeCases?: ReturnType<typeof unresolvedTerminalCases>;
}

const NO_CORRECTION_TRANSPORT: Readonly<CorrectionTransportEvidence> = {
    reviewOutputCorrectionLaunchState: null,
    reviewOutputCorrectionProducerIdentity: null,
    reviewOutputCorrectionProviderInvocationId: null,
    reviewOutputCorrectionAttestationSource: null,
    reviewOutputCorrectionSessionAvailability: null,
    reviewOutputCorrectionOriginalProviderInvocationId: null,
    reviewOutputCorrectionReviewerIdentity: null,
    reviewOutputCorrectionHandoff: null
};

export const NO_REVIEW_OUTPUT_CORRECTION: Readonly<ReviewOutputCorrectionEvidence> = {
    reviewOutputCorrectionArtifactPath: null,
    reviewOutputCorrectionState: null,
    reviewOutputCorrectionPackageRecorded: false,
    ...NO_CORRECTION_TRANSPORT
};

type RejectedReviewFailureKind =
    | 'review-validation-rejected'
    | 'review-correction-transport-selection-required'
    | 'review-correction-full-review-required';

interface RejectedReviewInput {
    reviewsRoot: string;
    taskId: string;
    reviewType: string;
    artifactPath: string;
    repoRoot?: string;
    reviewContextSha256: string | null;
    coverageContract: ReviewCoverageContract | undefined;
    rejectedViolations: readonly string[];
}

/** Read the correction package of a report whose findings validation was rejected. */
export function readRejectedReviewCorrection(input: RejectedReviewInput): {
    failureKind: RejectedReviewFailureKind;
    failureReason: string;
    evidence: Readonly<ReviewOutputCorrectionEvidence>;
} {
    const { reviewsRoot, taskId, reviewType, artifactPath, reviewContextSha256, rejectedViolations } = input;
    let failureKind: RejectedReviewFailureKind = 'review-validation-rejected';
    let failureReason = rejectedViolations.join(' ') || 'review findings validation rejected';
    const correctionPath = getReviewOutputCorrectionArtifactPath(artifactPath);
    if (!fileExists(correctionPath)) {
        return {
            failureKind: 'review-correction-full-review-required',
            failureReason: [
                failureReason,
                `Review output correction package is missing: ${normalizePath(correctionPath)}.`
            ].filter(Boolean).join(' '),
            evidence: NO_REVIEW_OUTPUT_CORRECTION
        };
    }
    const correction = readReviewOutputCorrectionArtifact(correctionPath);
    const reviewOutputCorrectionPackageRecorded = reviewCorrectionPackageWasRecorded(
        path.join(path.dirname(reviewsRoot), 'task-events'),
        taskId,
        reviewType,
        correctionPath
    );
    let unresolvedNativeCases: ReturnType<typeof unresolvedTerminalCases> = [];
    const recorded = correction.artifact;
    if (reviewOutputCorrectionPackageRecorded && !correction.violations.length && recorded
        && recorded.task_id === taskId && recorded.review_type === reviewType
        && reviewContextSha256 && recorded.binding.review_context_sha256 === reviewContextSha256
        && recorded.binding.validation_artifact_sha256
            === readReviewArtifactFileSha256(getReviewFindingsValidationArtifactPath(artifactPath))
        && recorded.diagnostics.length === rejectedViolations.length
        && recorded.diagnostics.every((item, index) => item.message === rejectedViolations[index])) {
        unresolvedNativeCases = unresolvedTerminalCases(rejectedViolations, input.coverageContract);
    }
    let transportEvidence: Readonly<CorrectionTransportEvidence> = NO_CORRECTION_TRANSPORT;
    if (correction.violations.length > 0 || !correction.artifact) {
        failureKind = 'review-correction-full-review-required';
        failureReason = correction.violations.join(' ')
            || 'review output correction evidence is unavailable';
    } else if (correction.artifact.state === 'FULL_REVIEW_REQUIRED') {
        failureKind = 'review-correction-full-review-required';
        failureReason = correction.artifact.recovery.reason;
    } else if (correction.artifact.state === 'REVIEW_OUTPUT_CORRECTION_REQUIRED'
        && ['wait_for_original_reviewer', 'correction_only_invocation'].includes(correction.artifact.recovery.selected_transport)
        && !hasPendingLegacyOriginalReviewerCorrection(correction.artifact)) {
        failureKind = 'review-correction-full-review-required';
        failureReason = 'The original reviewer continuation cannot be bound; repeat this review in FULL.';
    } else if (correction.artifact.state === 'REVIEW_OUTPUT_CORRECTION_REQUIRED'
        && !correction.artifact.binding.findings_semantic_fingerprint
        && !['live_reviewer_continuation', 'api_conversation_continuation']
            .includes(correction.artifact.recovery.selected_transport)
        && !hasPendingLegacyOriginalReviewerCorrection(correction.artifact)) {
        failureKind = 'review-correction-full-review-required';
        failureReason = 'The original findings are not pinned; a fresh reviewer is required.';
    } else if (correction.artifact.state === 'REVIEW_OUTPUT_CORRECTION_REQUIRED') {
        const pending = readPendingCorrectionTransport(input, correction.artifact, correctionPath, failureReason);
        failureKind = pending.failureKind;
        failureReason = pending.failureReason;
        transportEvidence = pending.evidence;
    }
    return {
        failureKind,
        failureReason,
        evidence: {
            reviewOutputCorrectionArtifactPath: correctionPath,
            reviewOutputCorrectionState: correction.violations.length === 0 ? correction.artifact?.state || null : null,
            reviewOutputCorrectionPackageRecorded,
            ...(unresolvedNativeCases.length ? { unresolvedNativeCases } : {}),
            ...transportEvidence
        }
    };
}

/** Bind a pending correction to the original reviewer invocation, its launch and the correction producer. */
function readPendingCorrectionTransport(
    input: RejectedReviewInput,
    correction: ReviewOutputCorrectionArtifact,
    correctionPath: string,
    rejectionReason: string
): { failureKind: RejectedReviewFailureKind; failureReason: string; evidence: CorrectionTransportEvidence } {
    let failureKind: RejectedReviewFailureKind = 'review-validation-rejected';
    let failureReason = rejectionReason;
    let reviewOutputCorrectionLaunchState: string | null = null;
    let reviewOutputCorrectionProducerIdentity: string | null = null;
    let reviewOutputCorrectionProviderInvocationId: string | null = null;
    let reviewOutputCorrectionAttestationSource: string | null = null;
    const handoff = correction.recovery.handoff;
    const transportBinding = correction.transport_binding;
    const legacyOriginalContinuation = hasPendingLegacyOriginalReviewerCorrection(correction);
    const originalProviderInvocationId = String(
        transportBinding?.provider_invocation_id || ''
    ).trim() || null;
    if (
        (
            correction.recovery.selected_transport === 'api_conversation_continuation'
            || correction.recovery.selected_transport === 'correction_only_invocation'
        )
        && transportBinding?.session_availability === 'pending'
        && !legacyOriginalContinuation
    ) {
        failureKind = originalProviderInvocationId
            ? 'review-correction-transport-selection-required'
            : 'review-correction-full-review-required';
        if (!originalProviderInvocationId) {
            failureReason = [
                failureReason,
                'Review output correction transport is not bound to an authenticated original provider invocation; ' +
                'a controller-only invocation cannot attest provider session availability.'
            ].filter(Boolean).join(' ');
        }
    }
    const correctionInputSha256 = readReviewArtifactFileSha256(correctionPath);
    const correctionLaunchPath = getReviewOutputCorrectionLaunchArtifactPath(input.artifactPath);
    const correctionLaunch = fileExists(correctionLaunchPath)
        ? safeReadJson(correctionLaunchPath)
        : null;
    if (isPlainRecord(correctionLaunch)) {
        reviewOutputCorrectionLaunchState = String(correctionLaunch.state || '').trim() || null;
        reviewOutputCorrectionProducerIdentity = String(
            correctionLaunch.correction_producer_identity || ''
        ).trim() || null;
        reviewOutputCorrectionProviderInvocationId = String(
            correctionLaunch.provider_invocation_id || ''
        ).trim() || null;
        reviewOutputCorrectionAttestationSource = String(
            correctionLaunch.attestation_source || ''
        ).trim() || null;
    }
    const reviewerInvocationEventSha256 = String(
        correction.binding.reviewer_invocation_event_sha256 || ''
    ).trim().toLowerCase();
    const timelineEvents = readImmutableTaskTimelineEventLikes(
        path.join(path.dirname(input.reviewsRoot), 'task-events'),
        input.taskId
    );
    const originalInvocation = timelineEvents.find((event) => {
        countNextStepWork('visit:next-step-review-artifact-readers:event:2552');
        const integrity = isPlainRecord(event.integrity) ? event.integrity : null;
        return event.event_type === 'REVIEWER_INVOCATION_ATTESTED'
            && String(integrity?.event_sha256 || '').trim().toLowerCase()
                === reviewerInvocationEventSha256;
    });
    const originalInvocationDetails = originalInvocation
        && isPlainRecord(originalInvocation.details)
        ? originalInvocation.details
        : null;
    const originalLaunch = readOriginalReviewerLaunch(originalInvocationDetails, input.repoRoot);
    const originalInvocationProviderInvocationId = String(
        originalInvocationDetails?.provider_invocation_id || ''
    ).trim();
    const originalInvocationReviewerIdentity = String(
        originalInvocationDetails?.reviewer_identity
        || originalInvocationDetails?.reviewer_session_id
        || ''
    ).trim();
    const originalInvocationBindingValid = Boolean(
        originalProviderInvocationId
        && originalInvocationProviderInvocationId === originalProviderInvocationId
        && originalInvocationReviewerIdentity === correction.binding.reviewer_identity
    );
    const authenticatedOriginalProviderInvocationId = originalInvocationBindingValid
        ? originalProviderInvocationId
        : null;
    const correctionProducerInvocation = correction.recovery.selected_transport
        === 'correction_only_invocation' && !legacyOriginalContinuation
        ? countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:2582', countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:2582', [...timelineEvents]).reverse()).find((event) => {
            countNextStepWork('visit:next-step-review-artifact-readers:event:2582');
            const details = isPlainRecord(event.details) ? event.details : null;
            return event.event_type === 'REVIEWER_INVOCATION_ATTESTED'
                && String(details?.invocation_role || '').trim() === 'review_output_correction'
                && String(details?.correction_artifact_sha256 || '').trim().toLowerCase()
                    === correctionInputSha256;
        })
        : originalInvocation;
    const correctionProducerDetails = correctionProducerInvocation
        && isPlainRecord(correctionProducerInvocation.details)
        ? correctionProducerInvocation.details
        : null;
    const correctionProducerIntegrity = correctionProducerInvocation
        && isPlainRecord(correctionProducerInvocation.integrity)
        ? correctionProducerInvocation.integrity
        : null;
    const correctionProducerInvocationEventSha256 = String(
        correctionProducerIntegrity?.event_sha256 || ''
    ).trim().toLowerCase();
    const correctionProducerIdentity = String(
        correctionProducerDetails?.reviewer_identity
        || correctionProducerDetails?.reviewer_session_id
        || ''
    ).trim();
    const correctionProviderInvocationId = String(
        correctionProducerDetails?.provider_invocation_id || ''
    ).trim();
    const correctionAttestationSource = String(
        correctionProducerDetails?.reviewer_launch_attestation_source
        || correctionProducerDetails?.attestation_source
        || ''
    ).trim();
    if (
        !handoff
        || !transportBinding
        || !correctionInputSha256
        || !/^[0-9a-f]{64}$/u.test(reviewerInvocationEventSha256)
        || !originalInvocation
        || !originalInvocationBindingValid
        || !originalLaunch.intact
        || !correctionAttestationSource
    ) {
        failureKind = 'review-correction-full-review-required';
    }
    failureReason = [
        failureReason,
        `Correction package: ${normalizePath(correctionPath)}.`,
        `Selected transport: ${correction.recovery.selected_transport}.`,
        handoff
            ? [
                `ReviewerCorrectionHandoff: provider_action=${legacyOriginalContinuation ? 'continue_delegated_reviewer' : handoff.provider_action};`,
                `ReviewerCorrectionInputArtifactPath=${handoff.launch_input_artifact_path || normalizePath(correctionPath)};`,
                `ReviewerCorrectionInputArtifactSha256=${correctionInputSha256 || 'unavailable'};`,
                `ReviewerInvocationEventSha256=${reviewerInvocationEventSha256 || 'unavailable'};`,
                `CorrectionProducerInvocationEventSha256=${correctionProducerInvocationEventSha256 || 'unavailable'};`,
                `CorrectionLaunchState=${reviewOutputCorrectionLaunchState || 'prepared'};`,
                `CorrectionProducerIdentity=${correctionProducerIdentity || 'unavailable'};`,
                `CorrectionProviderInvocationId=${correctionProviderInvocationId || 'unavailable'};`,
                `CorrectionAttestationSource=${correctionAttestationSource || 'unavailable'};`,
                `CorrectionSessionAvailability=${transportBinding?.session_availability || 'unavailable'};`,
                `OriginalProviderInvocationId=${authenticatedOriginalProviderInvocationId || 'unavailable'};`,
                `ProviderCapabilitiesSha256=${transportBinding?.provider_capabilities_sha256 || 'unavailable'};`,
                `target_reviewer_identity=${legacyOriginalContinuation ? correction.binding.reviewer_identity : handoff.target_reviewer_identity || 'new_correction_only_reviewer'};`,
                `fork_context=${!legacyOriginalContinuation && handoff.fork_context === false ? 'false' : 'preserve_current_conversation'}.`,
                legacyOriginalContinuation
                    ? 'Ask the original reviewer to correct its report and return the corrected JSON.'
                    : handoff.instruction
            ].join(' ')
            : 'ReviewerCorrectionHandoff is missing; correction recovery cannot be executed safely.'
    ].filter(Boolean).join(' ');
    return {
        failureKind,
        failureReason,
        evidence: {
            reviewOutputCorrectionLaunchState,
            reviewOutputCorrectionProducerIdentity,
            reviewOutputCorrectionProviderInvocationId,
            reviewOutputCorrectionAttestationSource,
            reviewOutputCorrectionSessionAvailability: transportBinding?.session_availability || null,
            reviewOutputCorrectionOriginalProviderInvocationId: authenticatedOriginalProviderInvocationId,
            reviewOutputCorrectionReviewerIdentity: correction.binding.reviewer_identity || null,
            reviewOutputCorrectionHandoff: {
                providerAction: legacyOriginalContinuation ? 'continue_delegated_reviewer'
                    : String(handoff?.provider_action || '').trim() || null,
                providerResponseOutputPath: String(
                    handoff?.provider_response_output_path || ''
                ).trim() || null,
                launchState: reviewOutputCorrectionLaunchState,
                targetReviewerIdentity: legacyOriginalContinuation ? correction.binding.reviewer_identity
                    : String(handoff?.target_reviewer_identity || '').trim() || null,
                launchInputSha256: correctionInputSha256 || null,
                reviewerInvocationEventSha256: reviewerInvocationEventSha256 || null,
                correctionProducerInvocationEventSha256:
                    correctionProducerInvocationEventSha256 || null,
                correctionProducerIdentity: correctionProducerIdentity || null,
                correctionProviderInvocationId: correctionProviderInvocationId || null,
                originalProviderInvocationId: authenticatedOriginalProviderInvocationId,
                correctionAttestationSource: correctionAttestationSource || null,
                correctionArtifactPath: normalizePath(correctionPath),
                originalReviewOutputPath: originalLaunch.outputPath || null,
                originalReviewContextPath: originalLaunch.contextPath,
                legacyTransport: legacyOriginalContinuation ? correction.recovery.selected_transport : null
            }
        }
    };
}

function readOriginalReviewerLaunch(
    originalInvocationDetails: Record<string, unknown> | null,
    repoRoot: string | undefined
): { intact: boolean; outputPath: string; contextPath: string | null } {
    const originalLaunchPath = String(originalInvocationDetails?.reviewer_launch_artifact_path || '').trim();
    let resolvedOriginalLaunchPath: string | null = null;
    try {
        resolvedOriginalLaunchPath = originalLaunchPath && repoRoot
            ? resolvePathInsideRepo(originalLaunchPath, repoRoot, { allowMissing: true }) : null;
    } catch { /* A foreign launch path cannot authenticate a correction. */ }
    if (resolvedOriginalLaunchPath && repoRoot && !isPathRealpathInsideRoot(resolvedOriginalLaunchPath, repoRoot)) {
        resolvedOriginalLaunchPath = null;
    }
    const originalLaunch = resolvedOriginalLaunchPath ? safeReadJson(resolvedOriginalLaunchPath) : null;
    const originalLaunchHash = resolvedOriginalLaunchPath ? readReviewArtifactFileSha256(resolvedOriginalLaunchPath) : null;
    const outputPath = isPlainRecord(originalLaunch)
        ? String(originalLaunch.review_output_path || '').trim() : '';
    const intact = Boolean(outputPath && originalLaunchHash
        && originalLaunchHash === String(originalInvocationDetails?.reviewer_launch_artifact_sha256 || '').trim().toLowerCase());
    return {
        intact,
        outputPath,
        contextPath: intact && isPlainRecord(originalLaunch)
            ? String(originalLaunch.review_context_path || '').trim() || null : null
    };
}
