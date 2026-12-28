import * as path from 'node:path';
import { pendingFollowUps } from './review-related-findings';

import { hasSameBoundPath } from '../../core/paths';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { readReviewArtifactFileSha256, withReviewArtifactReadBarrier } from '../../gate-runtime/review-artifacts';
import { isPathRealpathInsideRoot, normalizePath, toPlainRecord } from '../shared/helpers';
import {
    buildReviewFindingsDispositionArtifact,
    getReviewFindingsDispositionArtifactPath,
    getReviewFindingsDispositionArtifactSnapshotPath,
    type ReviewFindingsDispositionArtifact
} from './review-findings-disposition-artifact';
import {
    assertEqual,
    normalizeNonEmptyPath,
    normalizeNonNegativeInteger,
    readJsonRecord
} from './review-findings-evidence-checks';
import type { LockedReviewFindingPolicyResolution } from './review-finding-disposition';
import type { ReviewFindingsValidationArtifact } from './review-findings-validation-artifact';
import { normalizeSha256 } from './review-follow-up-obligations';
import { readFollowUpMaterializationMode, validateFollowUpSatisfaction } from './review-follow-up-satisfaction';

export {
    resolveReviewFindingsTaskQueueRows,
    type ReviewFindingsTaskQueueRow
} from './review-follow-up-satisfaction';
export {
    confirmReviewFollowUpTaskClosurePolicy,
    isReviewFollowUpTaskMaterializationConfirmed
} from './review-follow-up-task-binding';

interface ReviewFindingsDispositionReceiptReference {
    artifact_path: string;
    artifact_sha256: string;
    snapshot_path: string | null;
    snapshot_sha256: string | null;
    disposition_result_sha256: string;
    policy_id: string;
    policy_source: string;
    item_count: number;
    fix_now_count: number;
    follow_up_pending_count: number;
    ignored_count: number;
    blocking_count: number;
}

export interface ReviewFindingsDispositionEvidenceCheckResult {
    pendingFollowUpCount?: number;
    /** Findings discharged by a later independent review. The signed disposition stays intact. */
    resolvedRelatedFindingIds?: ReadonlySet<string>;
    valid: boolean;
    artifact: ReviewFindingsDispositionArtifact | null;
    artifact_sha256: string | null;
    follow_up_artifact_path: string | null;
    violations: string[];
}

export interface ReviewFindingsDispositionEvidenceCheckOptions {
    repoRoot: string;
    receipt: Record<string, unknown>;
    receiptPath: string;
    recordedReceiptSha256?: string | null;
    reviewArtifactPath: string;
    expectedTaskId: string;
    expectedReviewType: string;
    validationArtifact: ReviewFindingsValidationArtifact;
    validationArtifactPath: string;
    validationArtifactSha256: string;
    policyResolution: LockedReviewFindingPolicyResolution;
    expectedReceiptPath?: string | null;
    expectedReceiptSha256?: string | null;
    preferSnapshot?: boolean;
    /**
     * Reuse inside an unfinished task. Grouped follow-ups are materialized only after every
     * required lane passes, so a not-yet-created grouped artifact is not a violation here.
     * An existing artifact is still verified; closeout, completion and audit never set this.
     */
    allowPendingGroupedFollowUp?: boolean;
    /** Validate the authenticated disposition now and enforce grouped publication at final closeout. */
    deferGroupedPublication?: boolean;
    /** The current preflight payload already authenticated by the calling gate or reuse flow. */
    authenticatedPreflight?: Record<string, unknown>;
    taskQueueRows?: readonly {
        taskId: string;
        notes?: string | null;
    }[];
}

function normalizeDispositionReference(value: unknown): ReviewFindingsDispositionReceiptReference | null {
    const reference = toPlainRecord(value);
    if (!reference) {
        return null;
    }
    const artifactPath = normalizeNonEmptyPath(reference.artifact_path);
    const artifactSha256 = normalizeSha256(reference.artifact_sha256);
    const snapshotPath = normalizeNonEmptyPath(reference.snapshot_path);
    const snapshotSha256 = normalizeSha256(reference.snapshot_sha256);
    const dispositionResultSha256 = normalizeSha256(reference.disposition_result_sha256);
    const policyId = String(reference.policy_id || '').trim();
    const policySource = String(reference.policy_source || '').trim();
    const itemCount = normalizeNonNegativeInteger(reference.item_count);
    const fixNowCount = normalizeNonNegativeInteger(reference.fix_now_count);
    const followUpPendingCount = normalizeNonNegativeInteger(reference.follow_up_pending_count);
    const ignoredCount = normalizeNonNegativeInteger(reference.ignored_count);
    const blockingCount = normalizeNonNegativeInteger(reference.blocking_count);
    if (
        !artifactPath
        || !artifactSha256
        || !snapshotPath
        || !snapshotSha256
        || !dispositionResultSha256
        || !policyId
        || !policySource
        || itemCount === null
        || fixNowCount === null
        || followUpPendingCount === null
        || ignoredCount === null
        || blockingCount === null
    ) {
        return null;
    }
    return {
        artifact_path: artifactPath,
        artifact_sha256: artifactSha256,
        snapshot_path: snapshotPath,
        snapshot_sha256: snapshotSha256,
        disposition_result_sha256: dispositionResultSha256,
        policy_id: policyId,
        policy_source: policySource,
        item_count: itemCount,
        fix_now_count: fixNowCount,
        follow_up_pending_count: followUpPendingCount,
        ignored_count: ignoredCount,
        blocking_count: blockingCount
    };
}

function rejectedEvidence(artifactSha256: string | null, violations: string[]): ReviewFindingsDispositionEvidenceCheckResult {
    return {
        valid: false,
        artifact: null,
        artifact_sha256: artifactSha256,
        follow_up_artifact_path: null,
        violations
    };
}

/** Reads the artifact the receipt binds, or its snapshot when that is preferred, once its path is trusted. */
function readReceiptBoundArtifact(
    violations: string[],
    reference: ReviewFindingsDispositionReceiptReference,
    expectedArtifactPath: string,
    options: Pick<ReviewFindingsDispositionEvidenceCheckOptions, 'repoRoot' | 'preferSnapshot'>
): { artifactRecord: Record<string, unknown> | null; artifactSha256: string | null } {
    if (!hasSameBoundPath(reference.artifact_path, normalizePath(expectedArtifactPath))) {
        violations.push(
            `Review receipt review_findings_disposition_artifact artifact_path mismatch: ` +
            `expected ${normalizePath(expectedArtifactPath)}, found ${reference.artifact_path}.`
        );
    }
    if (!isPathRealpathInsideRoot(reference.artifact_path, options.repoRoot, { allowMissing: true })) {
        violations.push(
            `Review findings disposition artifact path must resolve inside repo root without symlink or junction escape: ` +
            `${reference.artifact_path}.`
        );
    }
    const artifactPathToRead = options.preferSnapshot && reference.snapshot_path
        ? reference.snapshot_path
        : reference.artifact_path;
    const artifactSha256ToRead = options.preferSnapshot && reference.snapshot_sha256
        ? reference.snapshot_sha256
        : reference.artifact_sha256;
    const artifactRecord = violations.length === 0
        ? readJsonRecord(artifactPathToRead, 'Review findings disposition artifact', violations)
        : null;
    const artifactSha256 = artifactRecord ? readReviewArtifactFileSha256(artifactPathToRead) : null;
    if (artifactSha256 && artifactSha256 !== artifactSha256ToRead) {
        violations.push(
            `Review findings disposition artifact '${artifactPathToRead}' sha256 mismatch: ` +
            `expected ${artifactSha256ToRead}, found ${artifactSha256}.`
        );
    }
    return { artifactRecord, artifactSha256 };
}

/** The immutable snapshot must hold the same bytes the receipt binds, whichever copy was read. */
function checkReceiptBoundSnapshot(
    violations: string[],
    reference: ReviewFindingsDispositionReceiptReference,
    expectedArtifactPath: string,
    repoRoot: string
): void {
    const expectedSnapshotPath = getReviewFindingsDispositionArtifactSnapshotPath(
        expectedArtifactPath,
        reference.artifact_sha256
    );
    if (reference.snapshot_path === null || !hasSameBoundPath(reference.snapshot_path, normalizePath(expectedSnapshotPath))) {
        violations.push(
            `Review receipt review_findings_disposition_artifact snapshot_path mismatch: ` +
            `expected ${normalizePath(expectedSnapshotPath)}, found ${reference.snapshot_path}.`
        );
    } else if (!isPathRealpathInsideRoot(reference.snapshot_path, repoRoot, { allowMissing: true })) {
        violations.push(
            `Review findings disposition snapshot path must resolve inside repo root without symlink or junction escape: ` +
            `${reference.snapshot_path}.`
        );
    } else {
        const snapshotRecord = readJsonRecord(
            reference.snapshot_path,
            'Review findings disposition snapshot',
            violations
        );
        const snapshotSha256 = snapshotRecord ? readReviewArtifactFileSha256(reference.snapshot_path) : null;
        if (snapshotSha256 && snapshotSha256 !== reference.snapshot_sha256) {
            violations.push(
                `Review findings disposition snapshot '${reference.snapshot_path}' sha256 mismatch: ` +
                `expected ${reference.snapshot_sha256}, found ${snapshotSha256}.`
            );
        }
        if (snapshotSha256 && snapshotSha256 !== reference.artifact_sha256) {
            violations.push(
                `Review findings disposition snapshot '${reference.snapshot_path}' does not match the receipt-bound artifact sha256.`
            );
        }
    }
}

/** The receipt and its output contract must repeat the disposition that Garda derives from the locked policy. */
function checkReceiptDisposition(
    violations: string[],
    reference: ReviewFindingsDispositionReceiptReference,
    receipt: Record<string, unknown>,
    expectedArtifact: ReviewFindingsDispositionArtifact,
    expectedArtifactSha256: string
): void {
    assertEqual(violations, 'Review findings disposition reference result sha256', reference.disposition_result_sha256, expectedArtifact.disposition_result_sha256);
    assertEqual(violations, 'Review findings disposition reference policy_id', reference.policy_id, expectedArtifact.policy.policy_id);
    assertEqual(violations, 'Review findings disposition reference policy_source', reference.policy_source, expectedArtifact.policy.policy_source);
    assertEqual(violations, 'Review findings disposition reference item_count', reference.item_count, expectedArtifact.summary.item_count);
    assertEqual(violations, 'Review findings disposition reference fix_now_count', reference.fix_now_count, expectedArtifact.summary.fix_now_count);
    assertEqual(violations, 'Review findings disposition reference follow_up_pending_count', reference.follow_up_pending_count, expectedArtifact.summary.follow_up_pending_count);
    assertEqual(violations, 'Review findings disposition reference ignored_count', reference.ignored_count, expectedArtifact.summary.ignored_count);
    assertEqual(violations, 'Review findings disposition reference blocking_count', reference.blocking_count, expectedArtifact.summary.blocking_count);
    assertEqual(
        violations,
        'Review receipt embedded findings disposition',
        sha256RedactedJsonPayload(receipt.review_findings_disposition),
        expectedArtifact.disposition_result_sha256
    );
    const outputContract = toPlainRecord(receipt.review_output_contract);
    assertEqual(violations, 'Review output contract disposition artifact sha256', normalizeSha256(outputContract?.disposition_artifact_sha256), expectedArtifactSha256);
    assertEqual(violations, 'Review output contract disposition result sha256', normalizeSha256(outputContract?.disposition_result_sha256), expectedArtifact.disposition_result_sha256);
    if (expectedArtifact.summary.fix_now_count > 0 || expectedArtifact.summary.blocking_count > 0) {
        violations.push(
            `Review findings disposition artifact contains ${expectedArtifact.summary.fix_now_count} unsatisfied fix_now ` +
            'finding(s) or residual risk(s).'
        );
    }
}

function dischargedFindings(original: ReviewFindingsDispositionArtifact, pending: ReviewFindingsDispositionArtifact) {
    if (pending === original) return {};
    const remaining = new Set(pending.items.map(item => item.id));
    const resolved = original.items.filter(item => item.kind === 'finding' && !remaining.has(item.id));
    return { resolvedRelatedFindingIds: new Set(resolved.map(item => item.id)) };
}

function validateReviewFindingsDispositionEvidenceUnlocked(
    options: ReviewFindingsDispositionEvidenceCheckOptions
): ReviewFindingsDispositionEvidenceCheckResult {
    const violations: string[] = [];
    const reference = normalizeDispositionReference(options.receipt.review_findings_disposition_artifact);
    if (!reference) {
        return rejectedEvidence(null, ['Review receipt is missing complete review_findings_disposition_artifact evidence.']);
    }
    const expectedArtifactPath = getReviewFindingsDispositionArtifactPath(options.reviewArtifactPath);
    const { artifactRecord, artifactSha256 } = readReceiptBoundArtifact(violations, reference, expectedArtifactPath, options);
    checkReceiptBoundSnapshot(violations, reference, expectedArtifactPath, options.repoRoot);
    if (!artifactRecord) {
        return rejectedEvidence(artifactSha256, violations);
    }
    if (options.policyResolution.source === 'fallback_strict') {
        violations.push(
            'Required review findings dispositions must resolve from the locked profile snapshot or a bound reused receipt; ' +
            'fallback strict policy is not current-cycle evidence.'
        );
    }
    let expectedArtifact: ReviewFindingsDispositionArtifact | null = null;
    try {
        expectedArtifact = buildReviewFindingsDispositionArtifact({
            taskId: options.expectedTaskId,
            reviewType: options.expectedReviewType,
            validationArtifact: options.validationArtifact,
            validationArtifactPath: options.validationArtifactPath,
            validationArtifactSha256: options.validationArtifactSha256,
            policyResolution: options.policyResolution
        });
    } catch (error: unknown) {
        violations.push(error instanceof Error ? error.message : String(error));
    }
    if (!expectedArtifact) {
        return rejectedEvidence(artifactSha256, violations);
    }
    const expectedArtifactSha256 = sha256RedactedJsonPayload(expectedArtifact);
    if (artifactSha256 !== expectedArtifactSha256) {
        violations.push(
            `Review findings disposition artifact '${reference.artifact_path}' does not match the ` +
            'system-derived accepted findings and locked policy.'
        );
    }
    checkReceiptDisposition(violations, reference, options.receipt, expectedArtifact, expectedArtifactSha256);
    const pending = options.receipt.reused_existing_review === true && !violations.length
        ? pendingFollowUps(options.repoRoot, path.dirname(options.receiptPath), expectedArtifact, expectedArtifactSha256)
        : expectedArtifact;
    const followUp = options.deferGroupedPublication
        && readFollowUpMaterializationMode(options.authenticatedPreflight) === 'grouped_by_parent'
        ? { artifactPath: null, violations: [] }
        : validateFollowUpSatisfaction({
            repoRoot: options.repoRoot,
            receiptPath: options.receiptPath, recordedReceiptSha256: options.recordedReceiptSha256,
            receipt: options.receipt,
            reusedExistingReview: options.receipt.reused_existing_review === true,
            dispositionArtifactPath: reference.artifact_path,
            dispositionArtifactSha256: expectedArtifactSha256,
            dispositionArtifact: pending,
            validationArtifactPath: options.validationArtifactPath,
            validationArtifactSha256: options.validationArtifactSha256,
            validationArtifact: options.validationArtifact,
            taskId: options.expectedTaskId,
            reviewType: options.expectedReviewType,
            expectedReceiptPath: options.expectedReceiptPath,
            expectedReceiptSha256: options.expectedReceiptSha256,
            taskQueueRows: options.taskQueueRows,
            allowPendingGroupedFollowUp: options.allowPendingGroupedFollowUp,
            authenticatedPreflight: options.authenticatedPreflight
        });
    violations.push(...followUp.violations);
    return {
        valid: violations.length === 0,
        artifact: artifactRecord as unknown as ReviewFindingsDispositionArtifact,
        pendingFollowUpCount: pending.summary.follow_up_pending_count,
        ...dischargedFindings(expectedArtifact, pending),
        artifact_sha256: artifactSha256,
        follow_up_artifact_path: followUp.artifactPath,
        violations
    };
}

export function validateReviewFindingsDispositionEvidence(
    options: ReviewFindingsDispositionEvidenceCheckOptions
): ReviewFindingsDispositionEvidenceCheckResult {
    const reviewsRoot = path.dirname(path.resolve(getReviewFindingsDispositionArtifactPath(options.reviewArtifactPath)));
    return withReviewArtifactReadBarrier(
        reviewsRoot,
        () => validateReviewFindingsDispositionEvidenceUnlocked(options)
    );
}
