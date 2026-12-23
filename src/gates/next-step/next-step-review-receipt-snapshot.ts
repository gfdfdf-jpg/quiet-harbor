import * as path from 'node:path';

import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { inspectTaskEventFile } from '../../gate-runtime/timeline/task-events-integrity';
import { validateHistoricalReviewRecordedTelemetryEventMatch } from '../review-reuse/review-reuse-telemetry';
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

export function resolveAuthenticatedReviewReceiptSnapshot(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    followUpArtifact: Record<string, unknown>;
    currentMaterializationBinding: CurrentReviewFollowUpMaterializationBinding;
}): { evidence: AuthenticatedReviewReceiptSnapshot | null; diagnostics: string[] } {
    const sourceReceipt = isPlainRecord(options.followUpArtifact.source_receipt)
        ? options.followUpArtifact.source_receipt
        : null;
    const canonicalReceiptPath = resolveFollowUpArtifactPath(options.repoRoot, sourceReceipt?.receipt_path);
    const receiptSha256 = normalizeSha256(sourceReceipt?.receipt_sha256);
    if (!canonicalReceiptPath || !receiptSha256) {
        return {
            evidence: null,
            diagnostics: [`Grouped ${options.reviewType} follow-up source receipt binding is missing or unsafe.`]
        };
    }
    const eventsRoot = joinOrchestratorPath(options.repoRoot, path.join('runtime', 'task-events'));
    return withNextStepReviewEvidenceSnapshot(eventsRoot, options.taskId, () => {
        const timelinePath = path.join(eventsRoot, `${options.taskId}.jsonl`);
        const integrity = inspectTaskEventFile(timelinePath, options.taskId);
        if (integrity.violations.length > 0 || !['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(integrity.status)) {
            return {
                evidence: null,
                diagnostics: [
                    `Grouped ${options.reviewType} follow-up parent timeline integrity is invalid: ` +
                    `${integrity.violations.join(' ') || integrity.status}.`
                ]
            };
        }
        const window = readImmutableTaskTimelineEventWindow(eventsRoot, options.taskId);
        // Historical events may be outside the bounded tail. The receipt and
        // its compile boundary must both be present below to accept the scope.
        if (window.invalidJson) {
            return {
                evidence: null,
                diagnostics: [
                    `Grouped ${options.reviewType} follow-up parent review timeline is incomplete or malformed.`
                ]
            };
        }
        const candidates = countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:603', countNextStepArrayCopy('visit:next-step-review-artifact-readers:copy:603', [...window.events]).reverse()).filter((event) => {
            countNextStepWork('visit:next-step-review-artifact-readers:event:603');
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
                && path.resolve(eventReceiptPath as string) === path.resolve(canonicalReceiptPath)
                && normalizeSha256(details?.receipt_sha256 ?? details?.receiptSha256) === receiptSha256
            );
        });
        const diagnostics: string[] = [];
        for (const event of candidates) {
            const details = isPlainRecord(event.details) ? event.details : null;
            if (!details) {
                continue;
            }
            const reviewRecordedSequence = Number(
                isPlainRecord(event.integrity) ? event.integrity.task_sequence : null
            );
            const currentCompileBoundary = latestSuccessfulCompileBefore(window.events, reviewRecordedSequence);
            const latestCompileBoundary = latestSuccessfulCompileBefore(window.events, Number.MAX_SAFE_INTEGER);
            if (currentCompileBoundary?.timestamp !== options.currentMaterializationBinding.compileTimestamp
                || currentCompileBoundary?.taskSequence !== latestCompileBoundary?.taskSequence) {
                diagnostics.push(
                    `Grouped ${options.reviewType} follow-up REVIEW_RECORDED evidence is not bound to the current compile cycle.`
                );
                continue;
            }
            const receiptSnapshotPath = resolveFollowUpArtifactPath(
                options.repoRoot,
                details.receipt_snapshot_path ?? details.receiptSnapshotPath
            );
            const receiptSnapshotSha256 = normalizeSha256(
                details.receipt_snapshot_sha256 ?? details.receiptSnapshotSha256
            );
            const reviewArtifactSnapshotPath = resolveFollowUpArtifactPath(
                options.repoRoot,
                details.review_artifact_snapshot_path ?? details.reviewArtifactSnapshotPath
            );
            const reviewArtifactSnapshotSha256 = normalizeSha256(
                details.review_artifact_snapshot_sha256 ?? details.reviewArtifactSnapshotSha256
            );
            const reviewArtifactPath = resolveFollowUpArtifactPath(
                options.repoRoot,
                details.review_artifact_path ?? details.reviewArtifactPath
            );
            const reviewContextPath = resolveFollowUpArtifactPath(
                options.repoRoot,
                details.review_context_path ?? details.reviewContextPath
            );
            if (
                !receiptSnapshotPath
                || !receiptSnapshotSha256
                || readReviewArtifactFileSha256(receiptSnapshotPath) !== receiptSnapshotSha256
                || !reviewArtifactSnapshotPath
                || !reviewArtifactSnapshotSha256
                || readReviewArtifactFileSha256(reviewArtifactSnapshotPath) !== reviewArtifactSnapshotSha256
                || !reviewArtifactPath
                || readReviewArtifactFileSha256(reviewArtifactPath) !== reviewArtifactSnapshotSha256
                || !reviewContextPath
            ) {
                diagnostics.push(
                    `Grouped ${options.reviewType} follow-up REVIEW_RECORDED snapshot paths or hashes are missing, unsafe, or inconsistent.`
                );
                continue;
            }
            if (receiptSnapshotSha256 !== receiptSha256) {
                diagnostics.push(`Grouped ${options.reviewType} follow-up receipt snapshot hash does not match its source binding.`);
                continue;
            }
            const receipt = readReviewArtifactJsonRecord(receiptSnapshotPath);
            if (!receipt) {
                diagnostics.push(`Grouped ${options.reviewType} follow-up receipt snapshot is unreadable.`);
                continue;
            }
            const fields = normalizeReviewReceiptEvidenceFields(receipt);
            if (normalizeSha256(receipt.preflight_sha256)
                !== options.currentMaterializationBinding.preflightSha256) {
                diagnostics.push(
                    `Grouped ${options.reviewType} follow-up receipt preflight binding is stale.`
                );
                continue;
            }
            const eventMatch = validateHistoricalReviewRecordedTelemetryEventMatch({
                event,
                repoRoot: options.repoRoot,
                taskId: options.taskId,
                reviewType: options.reviewType,
                receiptPath: canonicalReceiptPath,
                receiptSha256,
                reviewContextSha256: fields.reviewContextSha256,
                reviewArtifactSha256: fields.reviewArtifactSha256,
                reviewerExecutionMode: fields.reviewerExecutionMode,
                reviewerIdentity: fields.reviewerIdentity,
                reviewerProvenance: fields.reviewerProvenance as unknown as Record<string, unknown> | null,
                verifyReceiptSnapshot: false
            });
            if (!eventMatch.matched) {
                diagnostics.push(
                    `Grouped ${options.reviewType} follow-up REVIEW_RECORDED evidence is invalid: ` +
                    `${eventMatch.reason || 'unknown mismatch'}.`
                );
                continue;
            }
            const reviewContext = readReviewArtifactJsonRecord(reviewContextPath);
            const reviewContextSha256 = reviewContext
                ? readReviewArtifactFileSha256(reviewContextPath)
                : null;
            const treeState = isPlainRecord(reviewContext?.tree_state) ? reviewContext.tree_state : null;
            const reviewerRouting = isPlainRecord(reviewContext?.reviewer_routing)
                ? reviewContext.reviewer_routing
                : null;
            if (!reviewContext) {
                diagnostics.push(
                    `Grouped ${options.reviewType} follow-up receipt contract is invalid: ` +
                    'review context is unavailable.'
                );
                continue;
            }
            const contextPreflightPath = normalizePath(recordString(reviewContext, 'preflight_path') || '');
            const contextPreflightSha256 = normalizeSha256(reviewContext.preflight_sha256);
            const fullSuiteValidation = isPlainRecord(reviewContext.full_suite_validation)
                ? reviewContext.full_suite_validation
                : null;
            const cycleBinding = isPlainRecord(fullSuiteValidation?.cycle_binding)
                ? fullSuiteValidation.cycle_binding
                : null;
            const contextCompileTimestamp = recordString(fullSuiteValidation, 'compile_gate_timestamp_utc')
                || recordString(cycleBinding, 'compile_gate_timestamp');
            if (
                contextPreflightPath !== normalizePath(options.currentMaterializationBinding.preflightPath)
                || contextPreflightSha256 !== options.currentMaterializationBinding.preflightSha256
                || (contextCompileTimestamp !== null
                    && contextCompileTimestamp !== options.currentMaterializationBinding.compileTimestamp)
                || (cycleBinding !== null && (
                    normalizeSha256(cycleBinding.preflight_sha256)
                        !== options.currentMaterializationBinding.preflightSha256
                    || recordString(cycleBinding, 'compile_gate_timestamp')
                        !== options.currentMaterializationBinding.compileTimestamp
                ))
            ) {
                diagnostics.push(
                    `Grouped ${options.reviewType} follow-up review context does not match the current preflight and compile cycle.`
                );
                continue;
            }
            const receiptContract = validateReviewReceiptEvidenceContract({
                taskId: options.taskId,
                reviewType: options.reviewType,
                receipt,
                artifactSha256: reviewArtifactSnapshotSha256,
                contextSha256: reviewContextSha256,
                contextReviewTreeStateSha256: normalizeSha256(treeState?.tree_state_sha256),
                contextExecutionMode: recordString(reviewerRouting, 'actual_execution_mode'),
                contextReviewerIdentity: recordString(reviewerRouting, 'reviewer_session_id'),
                reviewContext
            });
            if (receiptContract.violations.length > 0) {
                diagnostics.push(
                    `Grouped ${options.reviewType} follow-up receipt contract is invalid: ` +
                    `${receiptContract.violations.join(' ')}.`
                );
                continue;
            }
            const reviewerProvenance = receiptContract.fields.reviewerProvenance;
            if (
                receiptContract.fields.reusedExistingReview !== true
                && (
                    !reviewerProvenance
                    || latestSuccessfulCompileBefore(
                        window.events,
                        reviewerProvenance.task_sequence
                    )?.taskSequence !== latestCompileBoundary?.taskSequence
                )
            ) {
                diagnostics.push(
                    `Grouped ${options.reviewType} follow-up reviewer invocation is not bound to the current compile cycle.`
                );
                continue;
            }
            if (receiptContract.fields.reusedExistingReview === true) {
                const strictReuseValidation = validateGroupedReceiptReuse({
                    ...options, events: window.events, receiptPath: canonicalReceiptPath, receiptSha256,
                    fields: receiptContract.fields, reviewArtifactSha256: reviewArtifactSnapshotSha256,
                    boundary: currentCompileBoundary
                });
                if (!strictReuseValidation.valid) {
                    diagnostics.push(
                        `Grouped ${options.reviewType} follow-up reused receipt evidence is invalid: `
                        + `${strictReuseValidation.reason}.`
                    );
                    continue;
                }
            }
            const eventIntegrity = isPlainRecord(event.integrity) ? event.integrity : null;
            if (!reviewInvocationMatchesReceiptProvenance({
                events: window.events,
                taskId: options.taskId,
                reviewType: options.reviewType,
                reviewRecordedTaskSequence: Number.isInteger(eventIntegrity?.task_sequence)
                    ? Number(eventIntegrity?.task_sequence)
                    : null,
                fields: receiptContract.fields
            })) {
                diagnostics.push(
                    `Grouped ${options.reviewType} follow-up receipt provenance does not match ` +
                    'REVIEWER_INVOCATION_ATTESTED telemetry.'
                );
                continue;
            }
            return {
                evidence: {
                    receipt,
                    receiptSnapshotPath,
                    canonicalReceiptPath,
                    receiptSha256,
                    reviewArtifactPath,
                    reviewArtifactSha256: reviewArtifactSnapshotSha256,
                    reviewContextPath,
                    reviewContext
                },
                diagnostics: []
            };
        }
        return {
            evidence: null,
            diagnostics: diagnostics.filter(Boolean).length > 0
                ? diagnostics.filter(Boolean)
                : [`Grouped ${options.reviewType} follow-up has no authenticated REVIEW_RECORDED receipt snapshot.`]
        };
    });
}
