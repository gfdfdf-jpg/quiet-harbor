// Extracted from review-reuse-telemetry.ts; keep behavior changes covered by facade tests.
import * as path from 'node:path';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { joinOrchestratorPath } from '../shared/helpers';
import {
    type StrictReusedReviewEvidenceValidationInput,
    type StrictReusedReviewEvidenceValidationResult
} from './review-reuse-telemetry-types';
import { validateHistoricalReviewRecordedRuntimeReviewPath } from './review-reuse-telemetry-diagnostics';
import {
    isPlainRecord,
    isSha256,
    normalizeArtifactSegment,
    normalizeEventSequence,
    normalizeEventType,
    normalizeLowerString
} from './review-reuse-telemetry-normalization';
import {
    findStrictCurrentReuseRecordedEvent,
    findStrictHistoricalReviewRecordedSourceEvent,
    findStrictHistoricalReviewerInvocationEvent
} from './review-reuse-telemetry-strict-events';

export function validateStrictReusedReviewEvidence(
    input: StrictReusedReviewEvidenceValidationInput
): StrictReusedReviewEvidenceValidationResult {
    const inputError = validateStrictReusedReviewInput(input);
    if (inputError) {
        return { valid: false, reason: inputError };
    }
    const currentReceiptSha256 = resolveStrictCurrentReceiptSha256(input);
    if (!currentReceiptSha256.valid) {
        return { valid: false, reason: currentReceiptSha256.reason };
    }
    const currentReviewArtifactSha256 = resolveStrictCurrentReviewArtifactSha256(input);
    if (!currentReviewArtifactSha256.valid) {
        return { valid: false, reason: currentReviewArtifactSha256.reason };
    }
    const normalizedInput = {
        ...input,
        receiptSha256: currentReceiptSha256.sha256,
        reviewArtifactSha256: currentReviewArtifactSha256.sha256
    };
    const currentReuseEvent = findStrictCurrentReuseRecordedEvent(normalizedInput);
    if (!currentReuseEvent.valid) {
        return currentReuseEvent;
    }
    const historicalReviewRecordedEvent = findStrictHistoricalReviewRecordedSourceEvent(normalizedInput);
    if (!historicalReviewRecordedEvent.valid) {
        return historicalReviewRecordedEvent;
    }
    const historicalReviewerInvocationEvent = findStrictHistoricalReviewerInvocationEvent(normalizedInput);
    if (!historicalReviewerInvocationEvent.valid) {
        return historicalReviewerInvocationEvent;
    }
    return {
        valid: true,
        reason: null,
        currentReuseEventTaskSequence: currentReuseEvent.taskSequence,
        currentReuseEventSha256: currentReuseEvent.eventSha256,
        historicalReviewRecordedTaskSequence: historicalReviewRecordedEvent.taskSequence,
        historicalReviewRecordedEventSha256: historicalReviewRecordedEvent.eventSha256,
        historicalReviewRecordedDetails: historicalReviewRecordedEvent.details,
        historicalReviewerInvocationTaskSequence: historicalReviewerInvocationEvent.taskSequence,
        historicalReviewerInvocationEventSha256: historicalReviewerInvocationEvent.eventSha256
    };
}

function validateStrictReusedReviewInput(input: StrictReusedReviewEvidenceValidationInput): string | null {
    const requiredShaFields: Array<[unknown, string]> = [
        [input.reviewContextSha256, 'current review_context_sha256'],
        [input.reviewContextReuseSha256, 'current review_context_reuse_sha256'],
        [input.reviewTreeStateSha256, 'current review_tree_state_sha256'],
        [input.reviewScopeSha256, 'current review_scope_sha256'],
        [input.reviewArtifactSha256, 'current review_artifact_sha256'],
        [input.reusedFromReceiptSha256, 'historical reused_from_receipt_sha256'],
        [input.reusedFromReviewContextSha256, 'historical reused_from_review_context_sha256'],
        [input.reusedFromReviewContextReuseSha256, 'historical reused_from_review_context_reuse_sha256'],
        [input.reusedFromReviewTreeStateSha256, 'historical reused_from_review_tree_state_sha256'],
        [input.reusedFromReviewScopeSha256, 'historical reused_from_review_scope_sha256']
    ];
    if (normalizeLowerString(input.reviewType) !== 'test') {
        requiredShaFields.push(
            [input.codeScopeSha256, 'current code_scope_sha256'],
            [input.reusedFromCodeScopeSha256, 'historical reused_from_code_scope_sha256']
        );
    }
    for (const [value, label] of requiredShaFields) {
        if (!isSha256(value)) {
            return `strict reused review evidence is missing ${label}`;
        }
    }
    if (input.receiptSha256 !== undefined && input.receiptSha256 !== null && !isSha256(input.receiptSha256)) {
        return 'strict reused review evidence has invalid current receipt_sha256';
    }
    if (
        normalizeLowerString(input.reviewType) !== 'test'
        && input.codeScopeSha256 !== undefined
        && input.codeScopeSha256 !== null
        && !isSha256(input.codeScopeSha256)
    ) {
        return 'strict reused review evidence has invalid current code_scope_sha256';
    }
    if (
        normalizeLowerString(input.reviewType) !== 'test'
        && input.reusedFromCodeScopeSha256 !== undefined
        && input.reusedFromCodeScopeSha256 !== null
        && !isSha256(input.reusedFromCodeScopeSha256)
    ) {
        return 'strict reused review evidence has invalid historical reused_from_code_scope_sha256';
    }
    if (!String(input.receiptPath || '').trim()) {
        return 'strict reused review evidence is missing current receipt_path';
    }
    if (!String(input.reusedFromReceiptPath || '').trim()) {
        return 'strict reused review evidence is missing historical reused_from_receipt_path';
    }
    if (normalizeLowerString(input.reviewerExecutionMode) !== 'delegated_subagent') {
        return 'strict reused review evidence requires delegated_subagent reviewer execution mode';
    }
    const reviewerIdentity = String(input.reviewerIdentity || '').trim();
    if (!reviewerIdentity || !reviewerIdentity.startsWith('agent:')) {
        return 'strict reused review evidence requires delegated reviewer identity';
    }
    const provenance = isPlainRecord(input.reviewerProvenance) ? input.reviewerProvenance : null;
    if (!provenance) {
        return 'strict reused review evidence is missing preserved reviewer_provenance';
    }
    const provenanceReviewContextSha256 = normalizeLowerString(provenance.review_context_sha256);
    if (
        normalizeLowerString(provenance.attestation_type) !== 'reviewer_invocation_attestation'
        || normalizeEventType(provenance.controller_event_type) !== 'REVIEWER_INVOCATION_ATTESTED'
        || String(provenance.task_id || '').trim() !== String(input.taskId || '').trim()
        || normalizeLowerString(provenance.review_type) !== normalizeLowerString(input.reviewType)
        || normalizeLowerString(provenance.reviewer_execution_mode) !== 'delegated_subagent'
        || String(provenance.reviewer_identity || '').trim() !== reviewerIdentity
        || !isSha256(provenanceReviewContextSha256)
        || normalizeLowerString(provenance.review_tree_state_sha256) !== normalizeLowerString(input.reusedFromReviewTreeStateSha256)
        || !isSha256(provenance.routing_event_sha256)
        || !isSha256(provenance.event_sha256)
        || !Number.isInteger(normalizeEventSequence(provenance.task_sequence))
    ) {
        return 'strict reused review evidence reviewer_provenance does not bind to the historical delegated invocation';
    }
    return null;
}

type StrictCurrentFileSha256 = { valid: true; sha256: string } | { valid: false; reason: string };

function resolveStrictCurrentReceiptSha256(input: StrictReusedReviewEvidenceValidationInput): StrictCurrentFileSha256 {
    const taskId = normalizeArtifactSegment(input.taskId);
    const reviewType = normalizeArtifactSegment(input.reviewType).toLowerCase();
    return resolveStrictCurrentFileSha256({
        repoRoot: input.repoRoot,
        rawPath: input.receiptPath,
        taskId,
        reviewType,
        expectedFileName: `${taskId}-${reviewType}-receipt.json`,
        artifactLabel: 'current reused review receipt',
        missingReason: 'current_receipt_path'
    }, input.receiptSha256);
}

function resolveStrictCurrentReviewArtifactSha256(input: StrictReusedReviewEvidenceValidationInput): StrictCurrentFileSha256 {
    const taskId = normalizeArtifactSegment(input.taskId);
    const reviewType = normalizeArtifactSegment(input.reviewType).toLowerCase();
    return resolveStrictCurrentFileSha256({
        repoRoot: input.repoRoot,
        rawPath: joinOrchestratorPath(input.repoRoot, path.join('runtime', 'reviews', `${taskId}-${reviewType}.md`)),
        taskId,
        reviewType,
        expectedFileName: `${taskId}-${reviewType}.md`,
        artifactLabel: 'current reused review artifact',
        missingReason: 'current_review_artifact_path'
    }, input.reviewArtifactSha256);
}

function resolveStrictCurrentFileSha256(
    file: Parameters<typeof validateHistoricalReviewRecordedRuntimeReviewPath>[0],
    recordedSha256: string | null | undefined
): StrictCurrentFileSha256 {
    const pathValidation = validateHistoricalReviewRecordedRuntimeReviewPath(file);
    if (!pathValidation.valid) {
        return { valid: false, reason: pathValidation.message };
    }
    const actualSha256 = normalizeLowerString(readReviewArtifactFileSha256(pathValidation.resolvedPath));
    if (!isSha256(actualSha256)) {
        return { valid: false, reason: `${file.artifactLabel} hash is unavailable` };
    }
    const expectedSha256 = normalizeLowerString(recordedSha256);
    if (expectedSha256 && expectedSha256 !== actualSha256) {
        return {
            valid: false,
            reason: `${file.artifactLabel} hash no longer matches telemetry (expected=${expectedSha256}, current=${actualSha256})`
        };
    }
    return { valid: true, sha256: actualSha256 };
}
