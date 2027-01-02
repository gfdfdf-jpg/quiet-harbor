import type { ReviewFindingPolicy } from '../../policy/profile-resolver';
import type { ReviewCoverageContract } from '../review/review-coverage-contract';
import type { ReviewRemediationDeltaBase } from './review-remediation-delta-contract';

export const REVIEW_REMEDIATION_BASELINE_ARTIFACT_TYPE = 'review_findings_remediation_baseline';
export const REVIEW_REMEDIATION_BASELINE_LEGACY_SCHEMA_VERSION = 1;
export const REVIEW_REMEDIATION_BASELINE_SCHEMA_VERSION = 2;

export type RemediationItemKind = 'finding' | 'residual_risk';

export interface ReviewRemediationAcceptedFinding {
    id: string;
    severity: 'critical' | 'high' | 'medium' | 'low';
    title: string;
    description: string;
    evidence_locations: string[];
    coverage_obligation_ids: string[];
}

export interface ReviewRemediationAcceptedResidualRisk {
    id: string;
    description: string;
    evidence_locations: string[];
}

export interface ReviewRemediationFixNowItem {
    id: string;
    kind: RemediationItemKind;
    severity: 'critical' | 'high' | 'medium' | 'low' | 'residual_risk';
    action: 'fix_now';
    source_rule: string;
    evidence_locations: string[];
}

export interface ReviewRemediationPathLineInventoryEntry {
    path: string;
    line: number;
    item_ids: string[];
}

export interface ReviewRemediationSnapshotBinding {
    artifact_path: string;
    artifact_sha256: string;
    snapshot_path: string;
    snapshot_sha256: string;
}

export interface ReviewRemediationBaselineArtifactCommon {
    artifact_type: typeof REVIEW_REMEDIATION_BASELINE_ARTIFACT_TYPE;
    task_id: string;
    review_type: string;
    accepted_findings: ReviewRemediationAcceptedFinding[];
    accepted_residual_risks: ReviewRemediationAcceptedResidualRisk[];
    accepted_inventory_sha256: string;
    fix_now_items: ReviewRemediationFixNowItem[];
    fix_now_items_sha256: string;
    path_line_inventory: ReviewRemediationPathLineInventoryEntry[];
    path_line_inventory_sha256: string;
    origin_coverage_contract?: ReviewCoverageContract;
    bindings: {
        receipt: ReviewRemediationSnapshotBinding;
        review_artifact: ReviewRemediationSnapshotBinding;
        findings_validation: ReviewRemediationSnapshotBinding & {
            validation_result_sha256: string;
        };
        findings_disposition: ReviewRemediationSnapshotBinding & {
            disposition_result_sha256: string;
            source_validation_artifact_sha256: string;
            source_validation_result_sha256: string;
        };
        context: {
            review_context_path: string;
            review_context_sha256: string;
        };
        scope: {
            preflight_path: string;
            preflight_sha256: string;
            scope_sha256: string;
            review_scope_sha256: string;
            code_scope_sha256: string | null;
        };
        tree: {
            review_tree_state_sha256: string;
        };
        policy: {
            policy_id: string;
            policy_source: string;
            review_finding_policy: ReviewFindingPolicy;
            review_finding_policy_sha256: string;
            profile_policy_snapshot_sha256: string;
        };
        findings_report_sha256: string;
    };
}

export interface LegacyReviewRemediationBaselineArtifact extends ReviewRemediationBaselineArtifactCommon {
    schema_version: typeof REVIEW_REMEDIATION_BASELINE_LEGACY_SCHEMA_VERSION;
    delta_base?: ReviewRemediationDeltaBase;
}

export interface CurrentReviewRemediationBaselineArtifact extends ReviewRemediationBaselineArtifactCommon {
    schema_version: typeof REVIEW_REMEDIATION_BASELINE_SCHEMA_VERSION;
    delta_base: ReviewRemediationDeltaBase;
}

export type ReviewRemediationBaselineArtifact =
    | LegacyReviewRemediationBaselineArtifact
    | CurrentReviewRemediationBaselineArtifact;

export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export function normalizeHash(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return SHA256_PATTERN.test(normalized) ? normalized : null;
}
