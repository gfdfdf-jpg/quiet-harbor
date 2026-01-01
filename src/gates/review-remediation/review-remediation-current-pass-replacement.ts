import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { readInvocationFileContent } from '../../core/invocation-file-observation';
import { parseJsonText, readJsonFile } from '../../core/json';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { pathsEqual } from '../review-reuse/review-reuse-telemetry-normalization';
import { fileSha256 } from '../shared/helpers';
import { normalizeSha256, taskEventSequence, type RemediationTimeline, type RemediationTimelineEvent } from './review-remediation-restart-lane';
import { reviewEvidenceRequiresFindingsValidation, type ReviewRemediationReviewContract } from './review-remediation-review-contract';

/** The current review of a lane: the files that hold it and the decision it was made under. */
export interface CurrentReviewReference {
    reviewType: string;
    preflightSha256: string;
    preflightPath?: string;
    reviewContextPath?: string;
    receiptPath?: string;
    reviewExecution: Pick<ReviewRemediationReviewContract, 'mode' | 'authoritative_decision_sha256' | 'classification_sha256'>;
}

interface CurrentReviewEvidence {
    reviewContextPath: string;
    receiptPath: string;
    preflightPath: string;
    reviewArtifactPath: string;
    findingsValidationPath: string;
    findingsDispositionPath: string;
    receipt: Readonly<Record<string, unknown>>;
    findingsValidationRequired: boolean;
    hashes: Record<'reviewContext' | 'receipt' | 'reviewArtifact' | 'findingsValidation' | 'findingsDisposition', string | null>;
}

export function readJsonRecord(filePath: string): Readonly<Record<string, unknown>> | null {
    try {
        const content = readInvocationFileContent(filePath);
        let value: unknown;
        if (!content) value = readJsonFile(filePath);
        else {
            // Preserve the original unbounded UTF-8 reader for the rare oversized input.
            const bytes = content.size <= 128 * 1024 * 1024 ? content.copyBytes() : fs.readFileSync(filePath);
            if (content.size > 128 * 1024 * 1024
                && createHash('sha256').update(bytes).digest('hex') !== content.sha256) {
                throw new Error('Remediation authority JSON changed after its invocation observation: ' + filePath);
            }
            value = parseJsonText(bytes.toString('utf8'), filePath);
        }
        return isPlainRecord(value) ? value : null;
    } catch {
        return null;
    }
}

/** Null when a file of the current review is missing or unreadable. */
function readCurrentReviewEvidence(review: CurrentReviewReference): CurrentReviewEvidence | null {
    const reviewContextPath = review.reviewContextPath || '';
    const receiptPath = review.receiptPath || '';
    const preflightPath = review.preflightPath || '';
    if (!reviewContextPath || !receiptPath || !preflightPath || !/-receipt\.json$/u.test(receiptPath)) {
        return null;
    }
    const reviewArtifactPath = receiptPath.replace(/-receipt\.json$/u, '.md');
    const findingsValidationPath = reviewArtifactPath.replace(/\.md$/u, '-findings-validation.json');
    const findingsDispositionPath = reviewArtifactPath.replace(/\.md$/u, '-findings-disposition.json');
    const receipt = readJsonRecord(receiptPath);
    const reviewContext = readJsonRecord(reviewContextPath);
    if (!receipt || !reviewContext) {
        return null;
    }
    const findingsValidationRequired = reviewEvidenceRequiresFindingsValidation(receipt, reviewContext);
    const hashes = {
        reviewContext: fileSha256(reviewContextPath),
        receipt: fileSha256(receiptPath),
        reviewArtifact: fileSha256(reviewArtifactPath),
        findingsValidation: findingsValidationRequired ? fileSha256(findingsValidationPath) : null,
        findingsDisposition: findingsValidationRequired ? fileSha256(findingsDispositionPath) : null
    };
    if (
        !normalizeSha256(hashes.reviewContext)
        || !normalizeSha256(hashes.receipt)
        || !normalizeSha256(hashes.reviewArtifact)
        || (findingsValidationRequired && (
            !normalizeSha256(hashes.findingsValidation)
            || !normalizeSha256(hashes.findingsDisposition)
        ))
    ) {
        return null;
    }
    return { reviewContextPath, receiptPath, preflightPath, reviewArtifactPath, findingsValidationPath, findingsDispositionPath,
        receipt, findingsValidationRequired, hashes };
}

function recordsCurrentReview(
    event: RemediationTimelineEvent | undefined,
    review: CurrentReviewReference,
    evidence: CurrentReviewEvidence
): boolean {
    const details = isPlainRecord(event?.details) ? event.details : null;
    return event?.event_type === 'REVIEW_RECORDED'
        && event.actor === 'gate'
        && event.outcome === 'PASS'
        && details?.review_type === review.reviewType
        && normalizeSha256(details.preflight_sha256) === normalizeSha256(review.preflightSha256)
        && pathsEqual(String(details.review_context_path || ''), evidence.reviewContextPath)
        && normalizeSha256(details.review_context_sha256) === evidence.hashes.reviewContext
        && pathsEqual(String(details.receipt_path || ''), evidence.receiptPath)
        && normalizeSha256(details.receipt_sha256) === evidence.hashes.receipt
        && pathsEqual(String(details.review_artifact_path || ''), evidence.reviewArtifactPath)
        && normalizeSha256(details.review_artifact_sha256 || details.review_artifact_snapshot_sha256) === evidence.hashes.reviewArtifact;
}

/** A carried-forward reused review may name the findings snapshots of its receipt instead of the current files. */
function findingsArtifactsMatch(
    details: Readonly<Record<string, unknown>>,
    evidence: CurrentReviewEvidence,
    reusedCarryForward: boolean
): boolean {
    const validationPath = String(details.findings_validation_artifact_path || '');
    const validationSha256 = normalizeSha256(details.findings_validation_artifact_sha256);
    const dispositionPath = String(details.findings_disposition_artifact_path || '');
    const dispositionSha256 = normalizeSha256(details.findings_disposition_artifact_sha256);
    if (!evidence.findingsValidationRequired) {
        return !validationPath && !validationSha256 && !dispositionPath && !dispositionSha256;
    }
    const matchesPath = (recordedPath: string, currentPath: string, snapshot: unknown): boolean => (
        pathsEqual(recordedPath, currentPath) || (reusedCarryForward
            && pathsEqual(recordedPath, isPlainRecord(snapshot) ? String(snapshot.snapshot_path || '') : '')));
    return matchesPath(validationPath, evidence.findingsValidationPath, evidence.receipt.review_findings_validation)
        && validationSha256 === normalizeSha256(evidence.hashes.findingsValidation)
        && matchesPath(dispositionPath, evidence.findingsDispositionPath, evidence.receipt.review_findings_disposition_artifact)
        && dispositionSha256 === normalizeSha256(evidence.hashes.findingsDisposition);
}

function acceptsCurrentReview(
    event: RemediationTimelineEvent,
    review: CurrentReviewReference,
    evidence: CurrentReviewEvidence,
    reusedCarryForward: boolean
): boolean {
    const details = isPlainRecord(event.details) ? event.details : null;
    const { reviewExecution } = review;
    return event.event_type === 'REVIEW_CONTEXT_REUSE_ACCEPTED'
        && event.actor === 'gate'
        && event.outcome === 'PASS'
        && details?.current_pass_review_evidence === true
        && details.findings_validation_required === evidence.findingsValidationRequired
        && details.review_reuse_evidence === (reusedCarryForward ? 'REUSED' : 'FRESH')
        && details.reused_existing_review === reusedCarryForward
        && details.remediation_authority_eligible === true
        && details.review_type === review.reviewType
        && details.remediation_mode === reviewExecution.mode
        && normalizeSha256(details.remediation_authoritative_decision_sha256) === normalizeSha256(reviewExecution.authoritative_decision_sha256)
        && normalizeSha256(details.remediation_classification_sha256) === normalizeSha256(reviewExecution.classification_sha256)
        && pathsEqual(String(details.preflight_path || ''), evidence.preflightPath)
        && normalizeSha256(details.preflight_sha256) === normalizeSha256(review.preflightSha256)
        && pathsEqual(String(details.review_context_path || details.output_path || ''), evidence.reviewContextPath)
        && normalizeSha256(details.review_context_sha256) === evidence.hashes.reviewContext
        && pathsEqual(String(details.receipt_path || ''), evidence.receiptPath)
        && normalizeSha256(details.receipt_sha256) === evidence.hashes.receipt
        && pathsEqual(String(details.review_artifact_path || ''), evidence.reviewArtifactPath)
        && normalizeSha256(details.review_artifact_sha256) === evidence.hashes.reviewArtifact
        && findingsArtifactsMatch(details, evidence, reusedCarryForward);
}

function findLastRecordedReview(
    events: RemediationTimeline,
    beforeIndex: number,
    reviewType: string
): RemediationTimelineEvent | undefined {
    for (let index = beforeIndex - 1; index >= 0; index -= 1) {
        const event = events[index].event;
        if (event.event_type === 'REVIEW_RECORDED' && isPlainRecord(event.details)
            && event.details.review_type === reviewType) return event;
    }
    return undefined;
}

function taskEventSha256(event: RemediationTimelineEvent | undefined): string {
    return normalizeSha256(isPlainRecord(event?.integrity) ? event.integrity.event_sha256 : '');
}

/** Before the reuse event, the recorded receipt itself must bind both current findings files. */
function freshReceiptMatchesFindings(evidence: CurrentReviewEvidence): boolean {
    const { receipt, hashes } = evidence;
    if (receipt.reused_existing_review === true) return false;
    if (!evidence.findingsValidationRequired) return receipt.review_output_format === 'verdict_token';
    const validation = receipt.review_findings_validation;
    const disposition = receipt.review_findings_disposition_artifact;
    return isPlainRecord(validation) && isPlainRecord(disposition)
        && pathsEqual(String(validation.artifact_path || ''), evidence.findingsValidationPath)
        && normalizeSha256(validation.artifact_sha256) === hashes.findingsValidation
        && pathsEqual(String(disposition.artifact_path || ''), evidence.findingsDispositionPath)
        && normalizeSha256(disposition.artifact_sha256) === hashes.findingsDisposition;
}

/** The gate accepted the current PASS after the restart, bound to the event that recorded exactly these files. */
export function hasAuthenticatedFreshCurrentPassReplacement(options: {
    events: RemediationTimeline;
    restartIndex: number;
    restartSequence: number;
    review: CurrentReviewReference;
    acceptRecordedOnly?: boolean;
    acceptFreshFullReceipt?: boolean;
    preservedOriginVerified?: boolean;
}): boolean {
    const { events, restartSequence, review } = options;
    const evidence = readCurrentReviewEvidence(review);
    if (!evidence) return false;
    const recordedAfterRestart = new Map<number, RemediationTimelineEvent>();
    // A kept PASS that is itself a reused review has no fresh REVIEW_RECORDED: build-review-context records its
    // carry-forward without a sequence and with the receipt's findings snapshots. It binds to the lane's last
    // REVIEW_RECORDED before the restart, which must still match the current receipt, context and artifact.
    const lastRecordedBeforeRestart = options.preservedOriginVerified === true && evidence.receipt.reused_existing_review === true
        ? findLastRecordedReview(events, options.restartIndex, review.reviewType) : undefined;
    for (let eventIndex = options.restartIndex + 1; eventIndex < events.length; eventIndex += 1) {
        countNextStepWork('visit:remediation_query_event');
        const event = events[eventIndex].event;
        const acceptedSequence = taskEventSequence(event);
        if (event.event_type === 'REVIEW_RECORDED' && acceptedSequence > restartSequence) {
            recordedAfterRestart.set(acceptedSequence, event);
            if ((options.acceptRecordedOnly || (options.acceptFreshFullReceipt && freshReceiptMatchesFindings(evidence)))
                && recordsCurrentReview(event, review, evidence)) return true;
            continue;
        }
        const details = isPlainRecord(event.details) ? event.details : null;
        const carriedRecord = lastRecordedBeforeRestart && details?.preserved_current_pass_origin === true
            && details.review_recorded_sequence == null && details.review_recorded_event_sha256 == null
            ? lastRecordedBeforeRestart : undefined;
        if (acceptedSequence <= restartSequence
            || !acceptsCurrentReview(event, review, evidence, carriedRecord !== undefined)) continue;
        const recordedSequence = carriedRecord ? taskEventSequence(carriedRecord) : Number(details?.review_recorded_sequence);
        const recordedEventSha256 = carriedRecord
            ? taskEventSha256(carriedRecord) : normalizeSha256(details?.review_recorded_event_sha256);
        const preservedCarryForward = options.preservedOriginVerified === true
            && details?.preserved_current_pass_origin === true
            && recordedSequence <= restartSequence;
        if (!Number.isInteger(recordedSequence) || (recordedSequence <= restartSequence && !preservedCarryForward)
            || recordedSequence >= acceptedSequence || !recordedEventSha256) continue;
        const recordedEvent = recordedAfterRestart.get(recordedSequence) || (preservedCarryForward
            ? events.find(entry => taskEventSequence(entry.event) === recordedSequence)?.event : undefined);
        if (taskEventSha256(recordedEvent) === recordedEventSha256
            && recordsCurrentReview(recordedEvent, review, evidence)) return true;
    }
    return false;
}
