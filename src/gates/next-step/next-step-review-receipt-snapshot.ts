import * as path from 'node:path';

import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { inspectTaskEventFile } from '../../gate-runtime/timeline/task-events-integrity';
import {
    validateHistoricalReviewRecordedTelemetryEventMatch,
    type ReviewReuseTelemetryEventLike
} from '../review-reuse/review-reuse-telemetry';
import {
    normalizeReviewReceiptEvidenceFields,
    validateReviewReceiptEvidenceContract
} from '../review/review-evidence-contract';
import {
    latestSuccessfulCompileBefore,
    readReviewArtifactJsonRecord,
    recordString,
    resolveFollowUpArtifactPath,
    reviewInvocationMatchesReceiptProvenance,
    validateGroupedReceiptReuse
} from '../review/review-follow-up-history';
import { normalizeSha256 } from '../review/review-follow-up-obligations';
import { joinOrchestratorPath, normalizePath } from '../shared/helpers';
import type { CurrentReviewFollowUpMaterializationBinding } from './next-step-review-materialization-binding';
import {
    readImmutableTaskTimelineEventWindow,
    withNextStepReviewEvidenceSnapshot
} from './next-step-review-timeline-evidence';

export interface AuthenticatedReviewReceiptSnapshot {
    receipt: Record<string, unknown>;
    receiptSnapshotPath: string;
    canonicalReceiptPath: string;
    receiptSha256: string;
    reviewArtifactPath: string;
    reviewArtifactSha256: string;
    reviewContextPath: string;
    reviewContext: Record<string, unknown>;
}

interface ReceiptSnapshotOptions {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    followUpArtifact: Record<string, unknown>;
    currentMaterializationBinding: CurrentReviewFollowUpMaterializationBinding;
}

interface SourceReceiptReference {
    path: string;
    sha256: string;
}

export function resolveAuthenticatedReviewReceiptSnapshot(
    options: ReceiptSnapshotOptions
): { evidence: AuthenticatedReviewReceiptSnapshot | null; diagnostics: string[] } {
    const label = `Grouped ${options.reviewType} follow-up`;
    const rejected = (...diagnostics: string[]) => ({ evidence: null, diagnostics });
    const sourceReceipt = isPlainRecord(options.followUpArtifact.source_receipt)
        ? options.followUpArtifact.source_receipt
        : null;
    const canonicalReceiptPath = resolveFollowUpArtifactPath(options.repoRoot, sourceReceipt?.receipt_path);
    const receiptSha256 = normalizeSha256(sourceReceipt?.receipt_sha256);
    if (!canonicalReceiptPath || !receiptSha256) {
        return rejected(`${label} source receipt binding is missing or unsafe.`);
    }
    const eventsRoot = joinOrchestratorPath(options.repoRoot, path.join('runtime', 'task-events'));
    return withNextStepReviewEvidenceSnapshot(eventsRoot, options.taskId, () => {
        const timelinePath = path.join(eventsRoot, `${options.taskId}.jsonl`);
        const integrity = inspectTaskEventFile(timelinePath, options.taskId);
        if (integrity.violations.length > 0 || !['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(integrity.status)) {
            return rejected(
                `${label} parent timeline integrity is invalid: ` +
                `${integrity.violations.join(' ') || integrity.status}.`
            );
        }
        const window = readImmutableTaskTimelineEventWindow(eventsRoot, options.taskId);
        // Historical events may be outside the bounded tail. The receipt and
        // its compile boundary must both be present below to accept the scope.
        if (window.invalidJson) {
            return rejected(`${label} parent review timeline is incomplete or malformed.`);
        }
        const source: SourceReceiptReference = { path: canonicalReceiptPath, sha256: receiptSha256 };
        const candidates = countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:603', countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:603', [...window.events]).reverse()).filter((event) => {
            countNextStepWork('visit:next-step-review-artifact-readers:event:603');
            return eventRecordsSourceReceipt(options, source, event);
        });
        const diagnostics: string[] = [];
        for (const event of candidates) {
            const details = isPlainRecord(event.details) ? event.details : null;
            if (!details) {
                continue;
            }
            const authenticated = authenticateRecordedReceipt(options, source, window.events, event, details);
            if (typeof authenticated !== 'string') {
                return { evidence: authenticated, diagnostics: [] };
            }
            diagnostics.push(`${label} ${authenticated}`);
        }
        return rejected(...(diagnostics.length > 0
            ? diagnostics
            : [`${label} has no authenticated REVIEW_RECORDED receipt snapshot.`]));
    });
}

function eventRecordsSourceReceipt(
    options: ReceiptSnapshotOptions,
    source: SourceReceiptReference,
    event: ReviewReuseTelemetryEventLike
): boolean {
    if (String(event.event_type || '').trim().toUpperCase() !== 'REVIEW_RECORDED') {
        return false;
    }
    const details = isPlainRecord(event.details) ? event.details : null;
    const eventReceiptPath = resolveFollowUpArtifactPath(
        options.repoRoot,
        details?.receipt_path ?? details?.receiptPath
    );
    return (
        String((event as unknown as Record<string, unknown>).outcome || '').trim().toUpperCase() === 'PASS'
        && String(details?.task_id ?? details?.taskId ?? '').trim() === options.taskId
        && String(details?.review_type ?? details?.reviewType ?? '').trim().toLowerCase()
            === options.reviewType
        && Boolean(eventReceiptPath)
        && path.resolve(eventReceiptPath as string) === path.resolve(source.path)
        && normalizeSha256(details?.receipt_sha256 ?? details?.receiptSha256) === source.sha256
    );
}

/** Authenticate one REVIEW_RECORDED event against the current cycle. Returns the evidence or the reason it is rejected. */
function authenticateRecordedReceipt(
    options: ReceiptSnapshotOptions,
    source: SourceReceiptReference,
    events: readonly ReviewReuseTelemetryEventLike[],
    event: ReviewReuseTelemetryEventLike,
    details: Record<string, unknown>
): AuthenticatedReviewReceiptSnapshot | string {
    const { repoRoot, taskId, reviewType, currentMaterializationBinding: binding } = options;
    const reviewRecordedSequence = Number(
        isPlainRecord(event.integrity) ? event.integrity.task_sequence : null
    );
    const currentCompileBoundary = latestSuccessfulCompileBefore(events, reviewRecordedSequence);
    const latestCompileBoundary = latestSuccessfulCompileBefore(events, Number.MAX_SAFE_INTEGER);
    if (currentCompileBoundary?.timestamp !== binding.compileTimestamp
        || currentCompileBoundary?.taskSequence !== latestCompileBoundary?.taskSequence) {
        return 'REVIEW_RECORDED evidence is not bound to the current compile cycle.';
    }
    const files = readRecordedSnapshotFiles(repoRoot, details);
    if (!files) {
        return 'REVIEW_RECORDED snapshot paths or hashes are missing, unsafe, or inconsistent.';
    }
    if (files.receiptSnapshotSha256 !== source.sha256) {
        return 'receipt snapshot hash does not match its source binding.';
    }
    const receipt = readReviewArtifactJsonRecord(files.receiptSnapshotPath);
    if (!receipt) {
        return 'receipt snapshot is unreadable.';
    }
    const fields = normalizeReviewReceiptEvidenceFields(receipt);
    if (normalizeSha256(receipt.preflight_sha256) !== binding.preflightSha256) {
        return 'receipt preflight binding is stale.';
    }
    const eventMatch = validateHistoricalReviewRecordedTelemetryEventMatch({
        event,
        repoRoot,
        taskId,
        reviewType,
        receiptPath: source.path,
        receiptSha256: source.sha256,
        reviewContextSha256: fields.reviewContextSha256,
        reviewArtifactSha256: fields.reviewArtifactSha256,
        reviewerExecutionMode: fields.reviewerExecutionMode,
        reviewerIdentity: fields.reviewerIdentity,
        reviewerProvenance: fields.reviewerProvenance as unknown as Record<string, unknown> | null,
        verifyReceiptSnapshot: false
    });
    if (!eventMatch.matched) {
        return `REVIEW_RECORDED evidence is invalid: ${eventMatch.reason || 'unknown mismatch'}.`;
    }
    const reviewContext = readReviewArtifactJsonRecord(files.reviewContextPath);
    if (!reviewContext) {
        return 'receipt contract is invalid: review context is unavailable.';
    }
    const reviewContextSha256 = readReviewArtifactFileSha256(files.reviewContextPath);
    if (!reviewContextMatchesCurrentCycle(reviewContext, binding)) {
        return 'review context does not match the current preflight and compile cycle.';
    }
    const contractRejection = checkReceiptContract(options, source, events, event, {
        receipt, reviewArtifactSha256: files.reviewArtifactSha256, reviewContext, reviewContextSha256
    }, currentCompileBoundary);
    return contractRejection ?? {
        receipt,
        receiptSnapshotPath: files.receiptSnapshotPath,
        canonicalReceiptPath: source.path,
        receiptSha256: source.sha256,
        reviewArtifactPath: files.reviewArtifactPath,
        reviewArtifactSha256: files.reviewArtifactSha256,
        reviewContextPath: files.reviewContextPath,
        reviewContext
    };
}

/** Resolve the immutable files an event recorded, or null unless every present file still has its recorded bytes. */
function readRecordedSnapshotFiles(repoRoot: string, details: Record<string, unknown>) {
    const receiptSnapshotPath = resolveFollowUpArtifactPath(
        repoRoot,
        details.receipt_snapshot_path ?? details.receiptSnapshotPath
    );
    const receiptSnapshotSha256 = normalizeSha256(
        details.receipt_snapshot_sha256 ?? details.receiptSnapshotSha256
    );
    const reviewArtifactSnapshotPath = resolveFollowUpArtifactPath(
        repoRoot,
        details.review_artifact_snapshot_path ?? details.reviewArtifactSnapshotPath
    );
    const reviewArtifactSha256 = normalizeSha256(
        details.review_artifact_snapshot_sha256 ?? details.reviewArtifactSnapshotSha256
    );
    const reviewArtifactPath = resolveFollowUpArtifactPath(
        repoRoot,
        details.review_artifact_path ?? details.reviewArtifactPath
    );
    const reviewContextPath = resolveFollowUpArtifactPath(
        repoRoot,
        details.review_context_path ?? details.reviewContextPath
    );
    return receiptSnapshotPath
        && receiptSnapshotSha256
        && readReviewArtifactFileSha256(receiptSnapshotPath) === receiptSnapshotSha256
        && reviewArtifactSnapshotPath
        && reviewArtifactSha256
        && readReviewArtifactFileSha256(reviewArtifactSnapshotPath) === reviewArtifactSha256
        && reviewArtifactPath
        && readReviewArtifactFileSha256(reviewArtifactPath) === reviewArtifactSha256
        && reviewContextPath
        ? { receiptSnapshotPath, receiptSnapshotSha256, reviewArtifactPath, reviewArtifactSha256, reviewContextPath }
        : null;
}

function reviewContextMatchesCurrentCycle(
    reviewContext: Record<string, unknown>,
    binding: CurrentReviewFollowUpMaterializationBinding
): boolean {
    const contextPreflightPath = normalizePath(recordString(reviewContext, 'preflight_path') || '');
    const fullSuiteValidation = isPlainRecord(reviewContext.full_suite_validation)
        ? reviewContext.full_suite_validation
        : null;
    const cycleBinding = isPlainRecord(fullSuiteValidation?.cycle_binding)
        ? fullSuiteValidation.cycle_binding
        : null;
    const contextCompileTimestamp = recordString(fullSuiteValidation, 'compile_gate_timestamp_utc')
        || recordString(cycleBinding, 'compile_gate_timestamp');
    return contextPreflightPath === normalizePath(binding.preflightPath)
        && normalizeSha256(reviewContext.preflight_sha256) === binding.preflightSha256
        && (contextCompileTimestamp === null || contextCompileTimestamp === binding.compileTimestamp)
        && (cycleBinding === null || (
            normalizeSha256(cycleBinding.preflight_sha256) === binding.preflightSha256
            && recordString(cycleBinding, 'compile_gate_timestamp') === binding.compileTimestamp
        ));
}

/** The receipt contract, its reviewer invocation and strict reuse must all belong to the current compile cycle. */
function checkReceiptContract(
    options: ReceiptSnapshotOptions,
    source: SourceReceiptReference,
    events: readonly ReviewReuseTelemetryEventLike[],
    event: ReviewReuseTelemetryEventLike,
    recorded: {
        receipt: Record<string, unknown>;
        reviewArtifactSha256: string;
        reviewContext: Record<string, unknown>;
        reviewContextSha256: string | null;
    },
    compileBoundary: ReturnType<typeof latestSuccessfulCompileBefore>
): string | null {
    const { taskId, reviewType } = options;
    const { receipt, reviewArtifactSha256, reviewContext } = recorded;
    const treeState = isPlainRecord(reviewContext.tree_state) ? reviewContext.tree_state : null;
    const reviewerRouting = isPlainRecord(reviewContext.reviewer_routing)
        ? reviewContext.reviewer_routing
        : null;
    const { fields, violations } = validateReviewReceiptEvidenceContract({
        taskId,
        reviewType,
        receipt,
        artifactSha256: reviewArtifactSha256,
        contextSha256: recorded.reviewContextSha256,
        contextReviewTreeStateSha256: normalizeSha256(treeState?.tree_state_sha256),
        contextExecutionMode: recordString(reviewerRouting, 'actual_execution_mode'),
        contextReviewerIdentity: recordString(reviewerRouting, 'reviewer_session_id'),
        reviewContext
    });
    if (violations.length > 0) {
        return `receipt contract is invalid: ${violations.join(' ')}.`;
    }
    if (fields.reusedExistingReview) {
        const strictReuseValidation = validateGroupedReceiptReuse({
            ...options, events, receiptPath: source.path, receiptSha256: source.sha256,
            fields, reviewArtifactSha256, boundary: compileBoundary
        });
        if (!strictReuseValidation.valid) {
            return `reused receipt evidence is invalid: ${strictReuseValidation.reason}.`;
        }
    } else if (!fields.reviewerProvenance
        || latestSuccessfulCompileBefore(events, fields.reviewerProvenance.task_sequence)?.taskSequence
            !== compileBoundary?.taskSequence) {
        return 'reviewer invocation is not bound to the current compile cycle.';
    }
    const eventIntegrity = isPlainRecord(event.integrity) ? event.integrity : null;
    return reviewInvocationMatchesReceiptProvenance({
        events,
        taskId,
        reviewType,
        reviewRecordedTaskSequence: Number.isInteger(eventIntegrity?.task_sequence)
            ? Number(eventIntegrity?.task_sequence)
            : null,
        fields
    }) ? null : 'receipt provenance does not match REVIEWER_INVOCATION_ATTESTED telemetry.';
}
