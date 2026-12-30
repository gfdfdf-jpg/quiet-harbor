import { sha256RedactedJsonPayload } from '../../core/redaction';
import { isPlainRecord } from '../../core/records';
import { normalizePath } from '../shared/helpers';
import type { ReviewRemediationBaselineArtifact } from './review-remediation-baseline';
import type { AuthoritativeReviewRemediationDecision, ReviewRemediationDecisionClassification } from './review-remediation-decision-contract';
import { getReviewRemediationFindingPaths } from './review-remediation-finding-scope';

export const REVIEW_REMEDIATION_REVIEW_CONTRACT_SCHEMA_VERSION = 1 as const;
export type ReviewRemediationReviewMode = 'FULL' | 'DELTA';

export interface ReviewRemediationReviewContractBase {
    baseline_artifact_path: string;
    baseline_artifact_sha256: string;
    review_receipt_sha256: string;
    review_receipt_snapshot_sha256: string;
    review_context_sha256: string;
    review_tree_state_sha256: string;
    review_scope_sha256: string;
    scope_sha256: string;
    delta_base_snapshot_sha256: string;
}

export interface ReviewRemediationReviewContractDelta {
    origin_review_type: string;
    classification_sha256: string;
    current_snapshot_sha256: string;
    required_delta_targets: string[];
    required_delta_targets_sha256: string;
    context_files: string[];
    context_files_sha256: string;
}

export interface ReviewRemediationFindingReconciliationContract {
    baseline_finding_ids: string[];
    baseline_finding_ids_sha256: string;
    resolvable_finding_ids: string[];
    resolvable_finding_ids_sha256: string;
    protected_open_finding_ids: string[];
    protected_open_finding_ids_sha256: string;
    protected_fix_now_finding_ids: string[];
    protected_fix_now_finding_ids_sha256: string;
}

export interface ReviewRemediationReviewContract {
    schema_version: typeof REVIEW_REMEDIATION_REVIEW_CONTRACT_SCHEMA_VERSION;
    task_id: string;
    review_type: string;
    mode: ReviewRemediationReviewMode;
    source: 'initial_full' | 'remediation_full' | 'remediation_delta';
    preflight_sha256: string;
    authoritative_decision_sha256: string | null;
    classification_sha256: string | null;
    full_review_scope: string[];
    full_review_scope_sha256: string;
    base: ReviewRemediationReviewContractBase | null;
    delta: ReviewRemediationReviewContractDelta | null;
    finding_reconciliation: ReviewRemediationFindingReconciliationContract;
    complete_scope_lineage_sha256: string;
    contract_sha256: string;
}

export interface ReviewRemediationReviewContractValidationAuthority {
    taskId: string;
    reviewType: string;
    preflightSha256: string;
    mode: ReviewRemediationReviewMode;
    fullReviewScope: readonly string[];
    persistedDecisionSha256: string | null;
    authoritativeDecisionSha256: string | null;
    authoritativeClassificationSha256: string | null;
    authoritativeDecision: ReviewRemediationAuthoritativeDecisionBinding | null;
    authoritativeClassification: ReviewRemediationDecisionClassification | null;
    acceptedCurrentPassReplacement?: boolean;
    /** Native preservation authority for unchanged reviewed work. The execution contract keeps its original preflight. */
    preserved_current_scope?: {
        current_preflight_sha256: string;
        preserving_decision_sha256: string;
        preserving_classification_sha256: string;
    };
}

export interface ReviewRemediationAuthoritativeDecisionBinding
    extends AuthoritativeReviewRemediationDecision {
    preflight_sha256: string;
}

export const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export function hasExactKeys(value: Record<string, unknown>, expectedKeys: readonly string[]): boolean {
    return JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expectedKeys].sort());
}

export function normalizeHash(value: unknown): string {
    const normalized = String(value || '').trim().toLowerCase();
    if (!SHA256_PATTERN.test(normalized)) {
        throw new Error('Review remediation review contract requires lowercase SHA-256 bindings.');
    }
    return normalized;
}

export function normalizeCanonicalPaths(values: readonly string[]): string[] {
    return [...new Set(values
        .map((entry) => normalizePath(String(entry || '').trim()).replace(/^\.\//u, ''))
        .filter(Boolean))].sort();
}

export function normalizeCanonicalIds(values: readonly string[]): string[] {
    return [...new Set(values.map((entry) => String(entry || '').trim()).filter(Boolean))].sort();
}

export function hashList(values: readonly string[]): string {
    return sha256RedactedJsonPayload([...values]);
}

export function stringList(value: unknown): string[] {
    return Array.isArray(value) ? value.map(String) : [];
}

export function buildCompleteScopeLineageSha256(
    contract: Pick<ReviewRemediationReviewContract,
        'task_id'
        | 'review_type'
        | 'mode'
        | 'preflight_sha256'
        | 'full_review_scope_sha256'
        | 'authoritative_decision_sha256'
        | 'classification_sha256'
        | 'base'
        | 'delta'
        | 'finding_reconciliation'>
): string {
    return sha256RedactedJsonPayload({
        task_id: contract.task_id,
        review_type: contract.review_type,
        mode: contract.mode,
        preflight_sha256: contract.preflight_sha256,
        full_review_scope_sha256: contract.full_review_scope_sha256,
        authoritative_decision_sha256: contract.authoritative_decision_sha256,
        classification_sha256: contract.classification_sha256,
        base: contract.base,
        delta: contract.delta,
        finding_reconciliation: contract.finding_reconciliation
    });
}

export function buildReviewRemediationFindingReconciliation(
    baseline: ReviewRemediationBaselineArtifact | null,
    deltaTargets: readonly string[]
): ReviewRemediationFindingReconciliationContract {
    const baselineFindingIds = normalizeCanonicalIds(
        baseline?.accepted_findings.map((finding) => finding.id) ?? []
    );
    const targetSet = new Set(deltaTargets);
    const resolvableFindingIds = normalizeCanonicalIds(
        baseline?.accepted_findings
            .filter((finding) => {
                const paths = getReviewRemediationFindingPaths(baseline!, finding);
                return paths !== null && paths.every((filePath) => targetSet.has(filePath));
            })
            .map((finding) => finding.id) ?? []
    );
    const resolvableSet = new Set(resolvableFindingIds);
    const protectedOpenFindingIds = baselineFindingIds.filter((findingId) => !resolvableSet.has(findingId));
    const protectedOpenSet = new Set(protectedOpenFindingIds);
    const protectedFixNowFindingIds = normalizeCanonicalIds(
        baseline?.fix_now_items
            .filter((item) => item.kind === 'finding' && protectedOpenSet.has(item.id))
            .map((item) => item.id) ?? []
    );
    return {
        baseline_finding_ids: baselineFindingIds,
        baseline_finding_ids_sha256: hashList(baselineFindingIds),
        resolvable_finding_ids: resolvableFindingIds,
        resolvable_finding_ids_sha256: hashList(resolvableFindingIds),
        protected_open_finding_ids: protectedOpenFindingIds,
        protected_open_finding_ids_sha256: hashList(protectedOpenFindingIds),
        protected_fix_now_finding_ids: protectedFixNowFindingIds,
        protected_fix_now_finding_ids_sha256: hashList(protectedFixNowFindingIds)
    };
}

export function getReviewRemediationFindingReconciliationViolations(
    value: unknown,
    baseline: ReviewRemediationBaselineArtifact | null,
    deltaTargets: readonly string[]
): string[] {
    if (!isPlainRecord(value)) {
        return ['review_execution finding reconciliation contract is missing.'];
    }
    const expected = buildReviewRemediationFindingReconciliation(baseline, deltaTargets);
    return JSON.stringify(value) === JSON.stringify(expected)
        ? []
        : [
            'review_execution finding reconciliation does not match the authenticated baseline and exact DELTA targets.'
        ];
}
