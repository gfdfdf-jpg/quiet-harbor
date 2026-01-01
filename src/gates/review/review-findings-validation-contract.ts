import type { ReviewCoverageValidationSummary } from './review-coverage-ledger';
import type { ReviewExecutionEvidenceBindings } from './review-evidence-contract';
import type { ReviewFinding, ReviewFindingsSeverity } from './review-findings-schema';

export const REVIEW_FINDINGS_VALIDATION_ARTIFACT_TYPE = 'review_findings_validation';
export const REVIEW_FINDINGS_VALIDATION_ARTIFACT_SCHEMA_VERSION = 1;

export type ReviewFindingsValidationStatus = 'accepted' | 'rejected';

export interface ReviewFindingsValidationBindingInput {
    review_output_sha256: string | null;
}

export interface ReviewFindingsValidationBindingOutput {
    review_artifact_path: string | null;
    review_artifact_sha256: string | null;
}

export interface ReviewFindingsValidationBindingContext {
    review_context_path: string | null;
    review_context_sha256: string | null;
}

export interface ReviewFindingsValidationBindingScope {
    preflight_path: string | null;
    preflight_sha256: string | null;
    scope_sha256: string | null;
    review_scope_sha256: string | null;
    code_scope_sha256: string | null;
}

export interface ReviewFindingsValidationBindingTree {
    review_tree_state_sha256: string | null;
}

export interface ReviewFindingsValidationBindings {
    input: ReviewFindingsValidationBindingInput;
    output: ReviewFindingsValidationBindingOutput;
    context: ReviewFindingsValidationBindingContext;
    scope: ReviewFindingsValidationBindingScope;
    tree: ReviewFindingsValidationBindingTree;
    coverage_contract_sha256: string | null;
    execution?: ReviewExecutionEvidenceBindings | null;
}

export interface NormalizedReviewFindingInventoryEntry {
    id: string;
    minimum_fix_profile?: ReviewFinding['minimum_fix_profile'];
    severity: ReviewFindingsSeverity;
    title: string;
    description: string;
    evidence_locations: string[];
    coverage_obligation_ids: string[];
}

export interface NormalizedReviewResidualRiskInventoryEntry {
    minimum_fix_profile?: ReviewFinding['minimum_fix_profile'];
    id: string;
    description: string;
    evidence_locations: string[];
}

export interface NormalizedReviewFindingsInventory {
    finding_count: number;
    residual_risk_count: number;
    findings_by_severity: Record<ReviewFindingsSeverity, NormalizedReviewFindingInventoryEntry[]>;
    residual_risks: NormalizedReviewResidualRiskInventoryEntry[];
}

export interface ReviewFindingsEvidenceDiagnostics {
    validation_note_evidence_locations: string[];
    coverage_evidence_locations: string[];
    finding_evidence_locations: string[];
    residual_risk_evidence_locations: string[];
    total_evidence_locations: number;
}

export interface ReviewFindingsValidationResultCore {
    status: ReviewFindingsValidationStatus;
    accepted: boolean;
    detected: boolean;
    violations: string[];
    coverage_status: ReviewCoverageValidationSummary | null;
    normalized_inventory: NormalizedReviewFindingsInventory;
    evidence_diagnostics: ReviewFindingsEvidenceDiagnostics;
    bindings: ReviewFindingsValidationBindings;
}

export interface ReviewFindingsValidationArtifact {
    schema_version: 1;
    artifact_type: typeof REVIEW_FINDINGS_VALIDATION_ARTIFACT_TYPE;
    task_id: string;
    review_type: string;
    validation_result: ReviewFindingsValidationResultCore;
    validation_result_sha256: string;
}

export function getReviewFindingsValidationArtifactPath(reviewArtifactPath: string): string {
    return String(reviewArtifactPath || '').replace(/\.md$/u, '-findings-validation.json');
}

export function getReviewFindingsValidationArtifactSnapshotPath(
    reviewFindingsValidationArtifactPath: string,
    artifactSha256: string
): string {
    return String(reviewFindingsValidationArtifactPath || '')
        .replace(/\.json$/u, `-${artifactSha256}.json`);
}
