import { isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { getReviewCoverageValidationSummaryContractViolations, type ReviewCoverageContract } from '../review/review-coverage-ledger';
import { validateReviewRemediationBaselineArtifact } from '../review-remediation/review-remediation-baseline';
import { sameRemediationEntry } from '../review-remediation/review-remediation-delta';
import type { ReviewRemediationDeltaBaseEntry } from '../review-remediation/review-remediation-delta-contract';
import type { ReviewRemediationReviewContract } from '../review-remediation/review-remediation-review-contract';
import { collectRemediationLaneHistory } from '../review-remediation/review-remediation-scope-review-types';

interface ReviewedScope {
    contract: ReviewCoverageContract;
    entries: readonly ReviewRemediationDeltaBaseEntry[];
}

/** FILE numbers are local to a ledger. Only unchanged targets can carry coverage across a repair. */
export function missingDeltaCoverage(full: ReviewCoverageContract, current: ReviewCoverageContract,
    base: readonly ReviewRemediationDeltaBaseEntry[], history: readonly ReviewedScope[]): string[] {
    const covered = new Set(current.obligations.map(item => JSON.stringify([item.kind, item.target])));
    const baseEntries = new Map(base.map(entry => [entry.path, entry]));
    for (const { contract, entries } of history) {
        if (contract.review_type !== full.review_type) continue;
        const files = new Map(entries.map(entry => [entry.path, entry]));
        for (const item of contract.obligations) {
            if (item.kind === 'file') {
                const reviewed = files.get(item.target);
                const beforeRepair = baseEntries.get(item.target);
                if (!reviewed || !beforeRepair || !sameRemediationEntry(reviewed, beforeRepair)) continue;
            } else if (item.kind !== 'boundary') continue;
            covered.add(JSON.stringify([item.kind, item.target]));
        }
    }
    // Criteria, validation bindings and categories are always required on the current ledger.
    return full.obligations.filter(item => !covered.has(JSON.stringify([item.kind, item.target]))).map(item => item.id);
}

function readPriorCoverage(execution: ReviewRemediationReviewContract, record: Record<string, unknown>): ReviewedScope {
    const { remediation_baseline_snapshot_path: artifactPath, remediation_baseline_snapshot_sha256: hash,
        receipt_sha256: receipt, review_context_sha256: context, review_tree_state_sha256: tree } = record;
    if (typeof artifactPath !== 'string' || !artifactPath || typeof hash !== 'string' || !hash
        || typeof receipt !== 'string' || !receipt || typeof context !== 'string' || !context || typeof tree !== 'string' || !tree) {
        throw new Error('Missing historical review snapshot binding.');
    }
    const result = validateReviewRemediationBaselineArtifact({
        artifactPath, expectedArtifactSha256: hash, expectedTaskId: execution.task_id, expectedReviewType: execution.review_type,
        expectedReceiptSha256: receipt, expectedReviewContextSha256: context, expectedReviewTreeStateSha256: tree
    });
    const contract = result.artifact?.origin_coverage_contract;
    if (!result.valid || !contract || !result.artifact?.delta_base
        || getReviewCoverageValidationSummaryContractViolations(record.review_coverage, contract).length) {
        throw new Error('Invalid historical coverage for receipt ' + receipt + '. ' + result.violations.join(' '));
    }
    return { contract, entries: result.artifact.delta_base.entries };
}

/** Called only after the current DELTA execution, its restart authority and its own ledger have passed. */
export function auditDeltaCoverage(repoRoot: string, execution: ReviewRemediationReviewContract,
    full: ReviewCoverageContract, current: ReviewCoverageContract): string[] {
    const { base, delta } = execution;
    if (!base || !delta || !execution.classification_sha256) throw new Error('Missing DELTA lineage.');
    const history = collectRemediationLaneHistory({ repoRoot, taskId: execution.task_id,
        coverageReviewType: execution.review_type, untilClassificationSha256: execution.classification_sha256 });
    if (!isAuthenticatedTaskHistoryStatus(history.integrity.status) || !history.coverageChain.length) {
        throw new Error('No authenticated FULL review before the DELTA restart.');
    }
    // Another lane can initiate the restart. Its tree anchors the comparison, never its coverage.
    const origin = validateReviewRemediationBaselineArtifact({
        artifactPath: base.baseline_artifact_path, expectedArtifactSha256: base.baseline_artifact_sha256,
        expectedTaskId: execution.task_id, expectedReviewType: delta.origin_review_type,
        expectedReceiptSha256: base.review_receipt_sha256, expectedReviewTreeStateSha256: base.review_tree_state_sha256
    });
    if (!origin.valid || !origin.artifact?.delta_base || origin.artifact.delta_base.snapshot_sha256 !== base.delta_base_snapshot_sha256) {
        throw new Error('Invalid DELTA base snapshot. ' + origin.violations.join(' '));
    }
    return missingDeltaCoverage(full, current, origin.artifact.delta_base.entries,
        history.coverageChain.map(record => readPriorCoverage(execution, record)));
}
