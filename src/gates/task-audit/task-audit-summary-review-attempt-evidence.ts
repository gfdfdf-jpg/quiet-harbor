import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import {
    buildReviewVerdictTokenSet,
    extractReviewVerdictSectionTokenMatch,
    extractReviewVerdictTokenMatch
} from '../../gate-runtime/review-context';
import type {
    ReviewAttemptArtifactIndex,
    ReviewAttemptTextSnapshot
} from '../review-attempts/review-attempt-artifact-index';
import { getSignedDispositionFailure } from '../review-attempts/review-history-integrity';
import type { ReviewReuseTelemetryEventLike } from '../review-reuse/review-reuse-telemetry';
import { parseReviewReportJson } from '../review/review-report-json';
import {
    getReviewLaneScopeSha256,
    normalizeDomainScopeFingerprints,
    type DomainScopeFingerprints
} from '../scope/domain-scope-fingerprints';
import { normalizeKnownReviewType, normalizeSha256Text } from './task-audit-summary-review-common';

export type ReviewAttemptVerdict = 'PASS' | 'FAIL' | 'MISSING_OR_INVALID';

/** One review attempt as its recorded event or its immutable snapshots prove it. */
export interface ReviewAttempt {
    reviewType: string;
    verdict: ReviewAttemptVerdict;
    reusedExistingReview: boolean;
    receiptSha256: string | null;
    reviewArtifactSha256: string | null;
    reviewerInvocationSha256: string | null;
    scopeHash: string | null;
    currentScope: boolean;
    findings?: Record<string, unknown> | null;
    evidenceLost?: boolean;
}

export interface ReviewAttemptEvidenceSource {
    artifactIndex: ReviewAttemptArtifactIndex;
    taskId: string;
    currentPreflightFingerprints: DomainScopeFingerprints | null;
}

interface ReviewReceiptSnapshot {
    receipt: Record<string, unknown> | null;
    valid: boolean;
}

function collectAttemptFindings(receipt: Record<string, unknown> | null, content: string | null) {
    if (receipt?.review_output_format !== 'findings_json' || !content) return null;
    try {
        const report = parseReviewReportJson(content);
        return isPlainRecord(report) && isPlainRecord(report.findings) ? report.findings : null;
    } catch { return null; }
}

function buildCanonicalReviewVerdictToken(reviewType: string, outcome: 'PASSED' | 'FAILED'): string {
    return `${reviewType.trim().toUpperCase()} REVIEW ${outcome}`;
}

function readValidatedReviewReceiptSnapshot(
    { artifactIndex, taskId }: ReviewAttemptEvidenceSource,
    candidatePath: unknown,
    expectedFileName: string,
    reviewType: string,
    expectedSha256: string
): ReviewReceiptSnapshot {
    const receipt = artifactIndex.readJsonSnapshot(candidatePath, expectedFileName, expectedSha256).record;
    if (!receipt || receipt.task_id !== taskId || receipt.review_type !== reviewType) {
        return { receipt: null, valid: false };
    }
    return { receipt, valid: true };
}

function isReviewReceiptBoundToArtifact(
    receipt: Record<string, unknown> | null,
    artifactSha256: string | null
): boolean {
    const recordedReviewArtifactHash = normalizeSha256Text(receipt?.review_artifact_sha256);
    return !!recordedReviewArtifactHash && !!artifactSha256 && recordedReviewArtifactHash === artifactSha256;
}

function readReviewerInvocationSha256(receipt: Record<string, unknown> | null): string | null {
    const provenance = isPlainRecord(receipt?.reviewer_provenance)
        ? receipt.reviewer_provenance
        : null;
    return normalizeSha256Text(provenance?.event_sha256);
}

function classifyReviewAttemptVerdict(
    reviewType: string,
    reviewContent: string | null,
    receipt: Record<string, unknown> | null
): ReviewAttemptVerdict {
    if (String(receipt?.review_output_format || '').trim() === 'findings_json') {
        const validation = isPlainRecord(receipt?.review_findings_validation)
            ? receipt.review_findings_validation
            : null;
        const disposition = isPlainRecord(receipt?.review_findings_disposition)
            ? receipt.review_findings_disposition
            : null;
        const verdict = String(disposition?.verdict || '').trim();
        if (
            validation?.accepted !== true
            || String(validation.status || '').trim() !== 'accepted'
            || !disposition
        ) {
            return 'MISSING_OR_INVALID';
        }
        if (verdict === 'fail_for_fix_now') {
            return 'FAIL';
        }
        if (verdict === 'pass_no_findings' || verdict === 'pass_with_follow_up_or_ignored_findings') {
            return 'PASS';
        }
        return 'MISSING_OR_INVALID';
    }
    if (!reviewContent) {
        return 'MISSING_OR_INVALID';
    }
    const verdictTokens = buildReviewVerdictTokenSet(
        reviewType,
        buildCanonicalReviewVerdictToken(reviewType, 'PASSED'),
        buildCanonicalReviewVerdictToken(reviewType, 'FAILED')
    );
    const verdictMatch = extractReviewVerdictSectionTokenMatch(reviewContent, verdictTokens)
        || extractReviewVerdictTokenMatch(reviewContent, verdictTokens);
    if (!verdictMatch) {
        return 'MISSING_OR_INVALID';
    }
    return verdictMatch.outcome === 'pass' ? 'PASS' : 'FAIL';
}

/** What a receipt and its review prove together. */
function assessReviewSnapshots(
    reviewType: string,
    { receipt, valid }: ReviewReceiptSnapshot,
    reviewArtifact: ReviewAttemptTextSnapshot,
    reusedExistingReview: boolean
): Pick<ReviewAttempt, 'verdict' | 'reviewerInvocationSha256' | 'findings'> {
    const verdict = valid
        && reviewArtifact.valid
        && isReviewReceiptBoundToArtifact(receipt, reviewArtifact.sha256)
        ? classifyReviewAttemptVerdict(reviewType, reviewArtifact.content, receipt)
        : 'MISSING_OR_INVALID';
    return {
        verdict,
        reviewerInvocationSha256: readReviewerInvocationSha256(receipt),
        findings: verdict !== 'MISSING_OR_INVALID' && !reusedExistingReview
            ? collectAttemptFindings(receipt, reviewArtifact.content) : null
    };
}

function normalizeReviewAttemptScopeHash(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : null;
}

function getReviewAttemptScopeHash(reviewType: string, details: Record<string, unknown> | null): string | null {
    const normalizedReviewType = reviewType.trim().toLowerCase();
    const detailFingerprints = normalizeDomainScopeFingerprints(details?.domain_scope_fingerprints);
    return getReviewLaneScopeSha256(normalizedReviewType, detailFingerprints)
        || (normalizedReviewType === 'test'
            ? normalizeReviewAttemptScopeHash(details?.review_scope_sha256 ?? details?.reviewScopeSha256)
            : normalizeReviewAttemptScopeHash(details?.code_scope_sha256 ?? details?.codeScopeSha256)
                || normalizeReviewAttemptScopeHash(details?.review_scope_sha256 ?? details?.reviewScopeSha256));
}

function reviewAttemptMatchesCurrentScope(
    reviewType: string,
    details: Record<string, unknown> | null,
    currentPreflightFingerprints: DomainScopeFingerprints | null
): boolean {
    const expectedScopeSha256 = getReviewLaneScopeSha256(reviewType, currentPreflightFingerprints);
    if (!expectedScopeSha256) {
        return true;
    }
    const detailScopeSha256 = getReviewAttemptScopeHash(reviewType, details);
    if (!detailScopeSha256) {
        return true;
    }
    return detailScopeSha256 === expectedScopeSha256;
}

/** The snapshots an event binds by path and hash, or null when it binds none that can be checked. */
function readRecordedSnapshotBinding(details: Record<string, unknown>) {
    const receiptPath = details.receipt_snapshot_path ?? details.receiptSnapshotPath;
    const reviewArtifactPath = details.review_artifact_snapshot_path ?? details.reviewArtifactSnapshotPath;
    if (!String(receiptPath || '').trim() && !String(reviewArtifactPath || '').trim()) {
        return null;
    }
    const receiptSha256 = normalizeSha256Text(details.receipt_snapshot_sha256 ?? details.receiptSnapshotSha256);
    const reviewArtifactSha256 = normalizeSha256Text(
        details.review_artifact_snapshot_sha256 ?? details.reviewArtifactSnapshotSha256
    );
    if (!receiptSha256 || !reviewArtifactSha256) {
        return null;
    }
    const recordedReceiptSha256 = normalizeSha256Text(details.receipt_sha256 ?? details.receiptSha256);
    const recordedReviewArtifactSha256 = normalizeSha256Text(details.review_artifact_sha256 ?? details.reviewArtifactSha256);
    if (
        (recordedReceiptSha256 && recordedReceiptSha256 !== receiptSha256)
        || (recordedReviewArtifactSha256 && recordedReviewArtifactSha256 !== reviewArtifactSha256)
    ) {
        return null;
    }
    return { receiptPath, receiptSha256, reviewArtifactPath, reviewArtifactSha256 };
}

function summarizeReviewAttemptFromEvent(
    event: ReviewReuseTelemetryEventLike,
    source: ReviewAttemptEvidenceSource,
    knownReviewTypes: ReadonlySet<string>,
    latestEventByType: ReadonlyMap<string | null, ReviewReuseTelemetryEventLike>
): ReviewAttempt | null {
    if (String(event.event_type || '').trim().toUpperCase() !== 'REVIEW_RECORDED') {
        return null;
    }
    const details = isPlainRecord(event.details) ? event.details : {};
    const reviewType = normalizeKnownReviewType(details.review_type ?? details.reviewType, null, knownReviewTypes);
    if (!reviewType) {
        return null;
    }
    const recordedAsReused = details.reused_existing_review === true;
    const scopeHash = getReviewAttemptScopeHash(reviewType, details);
    const currentScope = reviewAttemptMatchesCurrentScope(reviewType, details, source.currentPreflightFingerprints);
    const binding = readRecordedSnapshotBinding(details);
    if (!binding) {
        return {
            reviewType,
            verdict: 'MISSING_OR_INVALID',
            reusedExistingReview: recordedAsReused,
            receiptSha256: null,
            reviewArtifactSha256: null,
            reviewerInvocationSha256: null,
            scopeHash,
            currentScope
        };
    }
    const { receiptPath, receiptSha256, reviewArtifactPath, reviewArtifactSha256 } = binding;
    const receiptResult = readValidatedReviewReceiptSnapshot(
        source,
        receiptPath,
        `${source.taskId}-${reviewType}-receipt-${receiptSha256}.json`,
        reviewType,
        receiptSha256
    );
    const reviewArtifactResult = source.artifactIndex.readTextSnapshot(
        reviewArtifactPath,
        `${source.taskId}-${reviewType}-artifact-${reviewArtifactSha256}.md`,
        reviewArtifactSha256
    );
    const reusedExistingReview = recordedAsReused || receiptResult.receipt?.reused_existing_review === true;
    const assessment = assessReviewSnapshots(reviewType, receiptResult, reviewArtifactResult, reusedExistingReview);
    // A replaced review ended the way its signed event says, even when its files are damaged now. The latest result
    // still needs its files.
    const signedFailure = !(receiptResult.valid && reviewArtifactResult.valid)
        && latestEventByType.get(reviewType) !== event
        && isPlainRecord(event.integrity) && normalizeSha256Text(event.integrity.event_sha256)
        ? getSignedDispositionFailure(details) : null;
    return {
        ...assessment,
        reviewType,
        verdict: signedFailure === null ? assessment.verdict : signedFailure ? 'FAIL' : 'PASS',
        evidenceLost: signedFailure !== null,
        reusedExistingReview,
        receiptSha256,
        reviewArtifactSha256,
        scopeHash,
        currentScope
    };
}

export function readRecordedReviewAttempts(
    events: readonly ReviewReuseTelemetryEventLike[],
    source: ReviewAttemptEvidenceSource,
    knownReviewTypes: ReadonlySet<string>
): ReviewAttempt[] {
    const latestEventByType = new Map<string | null, ReviewReuseTelemetryEventLike>();
    for (const event of events) {
        if (event.event_type !== 'REVIEW_RECORDED') continue;
        const details = isPlainRecord(event.details) ? event.details : {};
        latestEventByType.set(normalizeKnownReviewType(
            details.review_type ?? details.reviewType, null, knownReviewTypes), event);
    }
    const attempts: ReviewAttempt[] = [];
    for (const event of events) {
        countNextStepWork('visit:audit_review_attempt_event');
        const attempt = summarizeReviewAttemptFromEvent(event, source, knownReviewTypes, latestEventByType);
        if (attempt) attempts.push(attempt);
    }
    return attempts;
}

export function readSnapshotReviewAttempts(source: ReviewAttemptEvidenceSource, reviewType: string): ReviewAttempt[] {
    const { artifactIndex, taskId } = source;
    const receiptFilePrefix = `${taskId}-${reviewType}-receipt-`;
    const receiptFileSuffix = '.json';
    return artifactIndex.listReceiptSnapshotFileNames(reviewType).map((receiptSnapshotFileName) => {
        countNextStepWork('visit:task-audit-summary-review-attempts:event:667');
        const receiptSha256 = normalizeSha256Text(receiptSnapshotFileName.slice(
            receiptFilePrefix.length,
            receiptSnapshotFileName.length - receiptFileSuffix.length
        ));
        const receiptResult = readValidatedReviewReceiptSnapshot(
            source,
            receiptSnapshotFileName,
            receiptSnapshotFileName,
            reviewType,
            receiptSha256
        );
        const { receipt } = receiptResult;
        const reusedExistingReview = receipt?.reused_existing_review === true;
        const reviewArtifactSha256 = normalizeSha256Text(receipt?.review_artifact_sha256);
        const reviewArtifactFileName = `${taskId}-${reviewType}-artifact-${reviewArtifactSha256}.md`;
        const reviewArtifactResult = reviewArtifactSha256
            ? artifactIndex.readTextSnapshot(reviewArtifactFileName, reviewArtifactFileName, reviewArtifactSha256)
            : { content: null, valid: false, sha256: null };
        return {
            ...assessReviewSnapshots(reviewType, receiptResult, reviewArtifactResult, reusedExistingReview),
            reviewType,
            reusedExistingReview,
            receiptSha256,
            reviewArtifactSha256,
            scopeHash: getReviewAttemptScopeHash(reviewType, receipt),
            currentScope: reviewAttemptMatchesCurrentScope(reviewType, receipt, source.currentPreflightFingerprints)
        };
    });
}
