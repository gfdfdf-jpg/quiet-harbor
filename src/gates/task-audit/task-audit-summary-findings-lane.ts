import * as fs from 'node:fs';
import * as path from 'node:path';
import { countNextStepArrayCopy } from '../../core/next-step-measurement';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { isConfirmedReviewFollowUpTaskSnapshot } from '../../core/review-follow-up-task-closure-policy';
import { hasOpenLowReviewFindingsRecheckMark } from '../../core/task-md-table';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import type { ReviewFindingDispositionAction } from '../../policy/profile-resolver';
import { resolveRetainedGroupedObligations } from '../next-step/next-step-review-artifact-readers';
import {
    resolveLockedReviewFindingPolicyFromPreflight,
    resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence
} from '../review/review-finding-disposition';
import type { ReviewFindingsDispositionArtifactItem } from '../review/review-findings-disposition-artifact';
import { validateReviewFindingsDispositionEvidence } from '../review/review-findings-disposition-evidence';
import type { ReviewFindingsSeverity } from '../review/review-findings-schema';
import {
    validateReviewFindingsValidationArtifactForReceipt,
    type NormalizedReviewFindingInventoryEntry,
    type NormalizedReviewResidualRiskInventoryEntry
} from '../review/review-findings-validation-artifact';
import { taskFilesChangedSinceReusedReview } from '../scope/domain-scope-fingerprints';
import { normalizePath } from '../shared/helpers';
import { stringValue } from './task-audit-summary-correction-events';
import { isPlainRecord, safeReadJson } from './task-audit-summary-review-common';

const REVIEW_FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const satisfies readonly ReviewFindingsSeverity[];

export interface ReviewFindingsAuditItem {
    id: string;
    kind: 'finding' | 'residual_risk';
    severity: ReviewFindingsSeverity | 'residual_risk';
    title: string | null;
    description: string;
    evidence_locations: string[];
    coverage_obligation_ids: string[];
    action: ReviewFindingDispositionAction | null;
    source_rule?: string | null;
    materialization_status: string | null;
    follow_up_task_id: string | null;
    blocking: boolean;
    retained_from_prior_review?: true;
}

export interface ReviewFindingsAuditLane {
    review_type: string;
    source_mode: 'fresh' | 'reused';
    validation_status: 'ACCEPTED' | 'REJECTED' | 'MISSING_OR_INVALID';
    validation_violations: string[];
    disposition_status: 'SATISFIED' | 'BLOCKED' | 'NOT_AVAILABLE';
    disposition_counts: {
        fix_now: number;
        create_follow_up: number;
        ignore: number;
    };
    disposition_violations: string[];
    findings: ReviewFindingsAuditItem[];
    remaining_blocker_ids: string[];
    /** Set when a follow-up task kept a review although its files changed after it. */
    files_changed_since_review?: true;
}

function uniqueStrings(values: readonly string[]): string[] {
    return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function readOutputContractString(receipt: Record<string, unknown>, key: string): string | null {
    const contract = isPlainRecord(receipt.review_output_contract) ? receipt.review_output_contract : null;
    return stringValue(contract?.[key]);
}

function readCoverageContractSha256(receipt: Record<string, unknown>): string | null {
    const coverage = isPlainRecord(receipt.review_coverage) ? receipt.review_coverage : null;
    return readOutputContractString(receipt, 'coverage_contract_sha256')
        || stringValue(coverage?.contract_sha256);
}

function followUpTaskIdsByFinding(items: readonly unknown[], historical: ReadonlySet<string>): Map<string, string> {
    return new Map(items
        .filter((item): item is Record<string, unknown> => isPlainRecord(item) && !historical.has(String(item.fingerprint)))
        .map((item) => [stringValue(item.source_item_id), stringValue(item.task_id)] as const)
        .filter((entry): entry is [string, string] => !!entry[0] && !!entry[1]));
}

function buildFindingItem(
    finding: NormalizedReviewFindingInventoryEntry,
    disposition: ReviewFindingsDispositionArtifactItem | undefined,
    followUpTaskId: string | null
): ReviewFindingsAuditItem {
    return {
        id: finding.id,
        kind: 'finding',
        severity: finding.severity,
        title: finding.title,
        description: finding.description,
        evidence_locations: [...finding.evidence_locations],
        coverage_obligation_ids: [...finding.coverage_obligation_ids],
        action: disposition?.action ?? null,
        source_rule: disposition?.source_rule ?? null,
        materialization_status: followUpTaskId
            ? 'MATERIALIZED'
            : disposition?.materialization_status ?? null,
        follow_up_task_id: followUpTaskId,
        blocking: disposition?.blocking === true
    };
}

function buildResidualRiskItem(
    risk: NormalizedReviewResidualRiskInventoryEntry,
    disposition: ReviewFindingsDispositionArtifactItem | undefined,
    followUpTaskId: string | null
): ReviewFindingsAuditItem {
    return {
        id: risk.id,
        kind: 'residual_risk',
        severity: 'residual_risk',
        title: null,
        description: risk.description,
        evidence_locations: [...risk.evidence_locations],
        coverage_obligation_ids: [],
        action: disposition?.action ?? null,
        source_rule: disposition?.source_rule ?? null,
        materialization_status: followUpTaskId
            ? 'MATERIALIZED'
            : disposition?.materialization_status ?? null,
        follow_up_task_id: followUpTaskId,
        blocking: disposition?.blocking === true
    };
}

function buildMissingLane(reviewType: string, reason: string): ReviewFindingsAuditLane {
    return {
        review_type: reviewType,
        source_mode: 'fresh',
        validation_status: 'MISSING_OR_INVALID',
        validation_violations: [reason],
        disposition_status: 'NOT_AVAILABLE',
        disposition_counts: { fix_now: 0, create_follow_up: 0, ignore: 0 },
        disposition_violations: [],
        findings: [],
        remaining_blocker_ids: []
    };
}

function readPublishedFindingItems(
    repoRoot: string, taskId: string, reviewType: string, followUpPath: string
) {
    const artifact = safeReadJson(followUpPath);
    const empty = { retained: [] as ReviewFindingsAuditItem[], currentTaskIds: new Map<string, string>() };
    if (!artifact || !Array.isArray(artifact.items)) return empty;
    const historical = artifact.retained_reviews !== undefined
        ? resolveRetainedGroupedObligations({ repoRoot, taskId, reviewType, followUpArtifactPath: followUpPath, artifact }) : null;
    if (artifact.retained_reviews !== undefined && !historical) return empty;
    const retained = artifact.items.filter(isPlainRecord).flatMap(entry => {
        const obligation = historical?.obligations.get(String(entry.fingerprint));
        if (!obligation || typeof entry.task_id !== 'string') return [];
        const item = obligation.disposition_item;
        return [{
            id: item.id, kind: item.kind, severity: item.severity, title: item.kind === 'finding' ? obligation.title : null,
            description: obligation.description, evidence_locations: obligation.evidence_locations, coverage_obligation_ids: [],
            action: item.action, source_rule: item.source_rule, materialization_status: 'MATERIALIZED',
            follow_up_task_id: entry.task_id, blocking: false, retained_from_prior_review: true
        } satisfies ReviewFindingsAuditItem];
    });
    return { retained, currentTaskIds: followUpTaskIdsByFinding(artifact.items, new Set(historical?.obligations.keys())) };
}

interface FindingsLaneOptions {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    reviewType: string;
    currentPreflight: Record<string, unknown> | null;
    taskQueueEntries?: ReadonlyMap<string, TaskQueueEntry>;
}

/** A reused receipt is checked against the review it was reused from, a fresh one against the current cycle. */
function validateLaneFindings(options: FindingsLaneOptions, receipt: Record<string, unknown>, reused: boolean) {
    const reviewArtifactPath = path.join(options.reviewsRoot, `${options.taskId}-${options.reviewType}.md`);
    const reviewContextPath = path.join(options.reviewsRoot, `${options.taskId}-${options.reviewType}-review-context.json`);
    const preflightPath = path.join(options.reviewsRoot, `${options.taskId}-preflight.json`);
    return validateReviewFindingsValidationArtifactForReceipt({
        receipt,
        reviewArtifactPath,
        expectedTaskId: options.taskId,
        expectedReviewType: options.reviewType,
        expectedReviewOutputSha256: stringValue(receipt.review_output_sha256),
        expectedReviewArtifactSha256: stringValue(receipt.review_artifact_sha256),
        expectedReviewContextPath: reused ? null : reviewContextPath,
        expectedReviewContextSha256: reused
            ? stringValue(receipt.reused_from_review_context_sha256)
            : stringValue(receipt.review_context_sha256),
        expectedPreflightPath: reused ? null : preflightPath,
        expectedPreflightSha256: reused ? null : stringValue(receipt.preflight_sha256),
        expectedScopeSha256: reused ? null : stringValue(receipt.scope_sha256),
        expectedReviewScopeSha256: reused
            ? stringValue(receipt.reused_from_review_scope_sha256)
            : stringValue(receipt.review_scope_sha256),
        expectedCodeScopeSha256: reused
            ? stringValue(receipt.reused_from_code_scope_sha256)
            : stringValue(receipt.code_scope_sha256),
        expectedReviewTreeStateSha256: reused
            ? stringValue(receipt.reused_from_review_tree_state_sha256)
            : stringValue(receipt.review_tree_state_sha256),
        expectedCoverageContractSha256: readCoverageContractSha256(receipt),
        requireAccepted: true,
        preferSnapshot: reused
    });
}

/** An earlier reuse left its mark in TASK.md; the last one may have compared equal files. */
function filesChangedSinceReusedReview(options: FindingsLaneOptions, receipt: Record<string, unknown>): boolean {
    if (receipt.reused_existing_review !== true
        || !isConfirmedReviewFollowUpTaskSnapshot(options.currentPreflight?.profile_policy_snapshot)) return false;
    if (taskFilesChangedSinceReusedReview(receipt)) return true;
    try {
        return hasOpenLowReviewFindingsRecheckMark(
            fs.readFileSync(path.join(options.repoRoot, TASK_QUEUE_FILENAME), 'utf8'), options.taskId, options.reviewType);
    } catch {
        return false;
    }
}

export function buildCurrentFindingsLane(options: FindingsLaneOptions): ReviewFindingsAuditLane | null {
    const receiptPath = path.join(options.reviewsRoot, `${options.taskId}-${options.reviewType}-receipt.json`);
    const receipt = safeReadJson(receiptPath);
    if (!receipt) {
        return buildMissingLane(options.reviewType, `Structured review receipt is missing: ${normalizePath(receiptPath)}.`);
    }
    if (stringValue(receipt.review_output_format) !== 'findings_json') {
        return null;
    }

    const reused = receipt.reused_existing_review === true;
    const validation = validateLaneFindings(options, receipt, reused);
    const validationViolations = uniqueStrings([
        ...validation.violations,
        ...(validation.artifact?.validation_result.violations || [])
    ]);
    if (!validation.artifact || !validation.reference || !validation.artifact_sha256) {
        return {
            ...buildMissingLane(options.reviewType, validationViolations[0] || 'Structured findings validation evidence is unavailable.'),
            source_mode: reused ? 'reused' : 'fresh',
            validation_violations: validationViolations
        };
    }

    const policyResolution = reused
        ? resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receipt)
        : resolveLockedReviewFindingPolicyFromPreflight(options.currentPreflight);
    const disposition = validation.valid && validation.accepted
        ? validateReviewFindingsDispositionEvidence({
            repoRoot: options.repoRoot,
            receipt,
            receiptPath,
            reviewArtifactPath: path.join(options.reviewsRoot, `${options.taskId}-${options.reviewType}.md`),
            expectedTaskId: options.taskId,
            expectedReviewType: options.reviewType,
            validationArtifact: validation.artifact,
            validationArtifactPath: validation.reference.artifact_path,
            validationArtifactSha256: validation.artifact_sha256,
            policyResolution,
            authenticatedPreflight: options.currentPreflight || undefined,
            expectedReceiptPath: reused ? stringValue(receipt.reused_from_receipt_path) : null,
            expectedReceiptSha256: reused ? stringValue(receipt.reused_from_receipt_sha256) : null,
            preferSnapshot: reused,
            taskQueueRows: options.taskQueueEntries
                ? countNextStepArrayCopy('visit:task-audit-summary-review-findings:copy:457', [...options.taskQueueEntries.values()])
                : undefined
        })
        : null;
    const dispositionItems = new Map((disposition?.artifact?.items || []).map((item) => [item.id, item]));
    const published = disposition?.valid && disposition.follow_up_artifact_path
        ? readPublishedFindingItems(options.repoRoot, options.taskId, options.reviewType, disposition.follow_up_artifact_path) : null;
    const followUpTaskIds = published?.currentTaskIds;
    const inventory = validation.artifact.validation_result.normalized_inventory;
    const findings: ReviewFindingsAuditItem[] = [];
    for (const severity of REVIEW_FINDING_SEVERITIES) {
        for (const finding of inventory.findings_by_severity[severity]) {
            if (disposition?.resolvedRelatedFindingIds?.has(finding.id)) continue;
            findings.push(buildFindingItem(finding, dispositionItems.get(finding.id), followUpTaskIds?.get(finding.id) || null));
        }
    }
    for (const risk of inventory.residual_risks) {
        findings.push(buildResidualRiskItem(
            risk,
            dispositionItems.get(risk.id),
            followUpTaskIds?.get(risk.id) || null
        ));
    }
    if (published) findings.push(...published.retained);
    const dispositionCounts = disposition?.artifact?.disposition_result.counts_by_action || {
        fix_now: 0,
        create_follow_up: 0,
        ignore: 0
    };
    const dispositionViolations = uniqueStrings(disposition?.violations || []);
    const remainingBlockerIds = uniqueStrings([
        ...(disposition?.artifact?.disposition_result.blocking_ids || []),
        ...findings
            .filter((item) => item.action === 'create_follow_up' && !item.follow_up_task_id)
            .map((item) => item.id)
    ]);

    return {
        review_type: options.reviewType,
        source_mode: reused ? 'reused' : 'fresh',
        validation_status: validation.accepted
            ? validation.valid ? 'ACCEPTED' : 'MISSING_OR_INVALID'
            : 'REJECTED',
        validation_violations: validationViolations,
        disposition_status: !disposition
            ? 'NOT_AVAILABLE'
            : disposition.valid ? 'SATISFIED' : 'BLOCKED',
        disposition_counts: {
            ...dispositionCounts,
            create_follow_up: dispositionCounts.create_follow_up - (disposition?.resolvedRelatedFindingIds?.size ?? 0)
        },
        disposition_violations: dispositionViolations,
        findings,
        remaining_blocker_ids: remainingBlockerIds,
        ...(filesChangedSinceReusedReview(options, receipt) ? { files_changed_since_review: true } : {})
    };
}
