import { sha256RedactedJsonPayload } from '../../../../core/redaction';
import { normalizePath } from '../../../../gates/shared/helpers';
import {
    type ReviewCoverageContract
} from '../../../../gates/review/review-coverage-ledger';
import {
    type ReviewFindingsReport
} from '../../../../gates/review/review-findings-schema';
import {
    evaluateReviewFindingsReportDispositions,
    resolveLockedReviewFindingPolicyFromPreflight,
    type LockedReviewFindingPolicyResolution,
    type ReviewFindingsDispositionEvaluation
} from '../../../../gates/review/review-finding-disposition';
import {
    buildReviewFindingsDispositionArtifact,
    getReviewFindingsDispositionArtifactPath,
    getReviewFindingsDispositionArtifactSnapshotPath,
    type ReviewFindingsDispositionArtifact
} from '../../../../gates/review/review-findings-disposition-artifact';
import {
    type JsonReviewFindingsArtifactValidation
} from '../../../../gates/review/review-findings-artifact-verdict';
import {
    buildReviewFindingsValidationArtifact,
    getReviewFindingsValidationArtifactPath,
    getReviewFindingsValidationArtifactSnapshotPath,
    type ReviewFindingsValidationArtifact
} from '../../../../gates/review/review-findings-validation-artifact';

export interface ReviewFindingsValidationEvidence {
    artifactPath: string;
    snapshotPath: string;
    artifactSha256: string;
    payload: ReviewFindingsValidationArtifact;
}

export interface ReviewFindingsDispositionEvidence {
    artifactPath: string;
    snapshotPath: string;
    artifactSha256: string;
    payload: ReviewFindingsDispositionArtifact;
}

export function summarizeReviewFindingsReport(report: ReviewFindingsReport): Record<string, unknown> {
    const findingIdsBySeverity = {
        critical: report.findings.critical.map((finding) => finding.id),
        high: report.findings.high.map((finding) => finding.id),
        medium: report.findings.medium.map((finding) => finding.id),
        low: report.findings.low.map((finding) => finding.id)
    };
    return {
        schema_version: 1,
        validation_note_ids: report.validation_notes.map((note) => note.id),
        coverage_obligation_ids: report.coverage_ledger.entries.map((entry) => entry.obligation_id),
        finding_ids_by_severity: findingIdsBySeverity,
        active_finding_count: Object.values(findingIdsBySeverity)
            .reduce((total, ids) => total + ids.length, 0),
        residual_risk_ids: report.residual_risks.map((risk) => risk.id),
        residual_risk_count: report.residual_risks.length
    };
}

export function evaluateReviewFindingsReportDispositionsFromPreflight(
    report: ReviewFindingsReport,
    preflight: Record<string, unknown>
): ReviewFindingsDispositionEvaluation {
    return evaluateReviewFindingsReportDispositions(
        report,
        resolveLockedReviewFindingPolicyFromPreflight(preflight)
    );
}

export function getPreflightScopeSha256(preflight: Record<string, unknown>): string | null {
    const metrics = preflight.metrics && typeof preflight.metrics === 'object' && !Array.isArray(preflight.metrics)
        ? preflight.metrics as Record<string, unknown>
        : null;
    return String(metrics?.scope_sha256 || metrics?.changed_files_sha256 || '').trim() || null;
}

export function buildReviewFindingsValidationEvidence(options: {
    taskId: string;
    reviewType: string;
    validation: JsonReviewFindingsArtifactValidation;
    reviewOutputSha256?: string | null;
    reviewArtifactPath: string;
    reviewArtifactSha256?: string | null;
    reviewContextPath: string;
    reviewContextSha256?: string | null;
    preflightPath: string;
    preflightSha256?: string | null;
    scopeSha256?: string | null;
    reviewScopeSha256?: string | null;
    codeScopeSha256?: string | null;
    reviewTreeStateSha256?: string | null;
    coverageContract?: ReviewCoverageContract | null;
}): ReviewFindingsValidationEvidence {
    const artifactPath = getReviewFindingsValidationArtifactPath(options.reviewArtifactPath);
    const payload = buildReviewFindingsValidationArtifact({
        taskId: options.taskId,
        reviewType: options.reviewType,
        validation: options.validation,
        reviewOutputSha256: options.reviewOutputSha256 || null,
        reviewArtifactPath: options.reviewArtifactPath,
        reviewArtifactSha256: options.reviewArtifactSha256 || null,
        reviewContextPath: options.reviewContextPath,
        reviewContextSha256: options.reviewContextSha256 || null,
        preflightPath: options.preflightPath,
        preflightSha256: options.preflightSha256 || null,
        scopeSha256: options.scopeSha256 || null,
        reviewScopeSha256: options.reviewScopeSha256 || null,
        codeScopeSha256: options.codeScopeSha256 || null,
        reviewTreeStateSha256: options.reviewTreeStateSha256 || null,
        coverageContract: options.coverageContract || null
    });
    const artifactSha256 = sha256RedactedJsonPayload(payload);
    return {
        artifactPath,
        snapshotPath: getReviewFindingsValidationArtifactSnapshotPath(artifactPath, artifactSha256),
        artifactSha256,
        payload
    };
}

export function buildReviewFindingsDispositionEvidence(options: {
    taskId: string;
    reviewType: string;
    reviewArtifactPath: string;
    validationEvidence: ReviewFindingsValidationEvidence;
    policyResolution: LockedReviewFindingPolicyResolution;
}): ReviewFindingsDispositionEvidence {
    const artifactPath = getReviewFindingsDispositionArtifactPath(options.reviewArtifactPath);
    const payload = buildReviewFindingsDispositionArtifact({
        taskId: options.taskId,
        reviewType: options.reviewType,
        validationArtifact: options.validationEvidence.payload,
        validationArtifactPath: options.validationEvidence.artifactPath,
        validationArtifactSha256: options.validationEvidence.artifactSha256,
        policyResolution: options.policyResolution
    });
    const artifactSha256 = sha256RedactedJsonPayload(payload);
    return {
        artifactPath,
        snapshotPath: getReviewFindingsDispositionArtifactSnapshotPath(artifactPath, artifactSha256),
        artifactSha256,
        payload
    };
}

export function summarizeReviewFindingsValidationEvidence(evidence: ReviewFindingsValidationEvidence): Record<string, unknown> {
    return {
        artifact_path: normalizePath(evidence.artifactPath),
        artifact_sha256: evidence.artifactSha256,
        snapshot_path: normalizePath(evidence.snapshotPath),
        snapshot_sha256: evidence.artifactSha256,
        status: evidence.payload.validation_result.status,
        accepted: evidence.payload.validation_result.accepted,
        validation_result_sha256: evidence.payload.validation_result_sha256,
        violation_count: evidence.payload.validation_result.violations.length
    };
}

export function summarizeReviewFindingsDispositionEvidence(evidence: ReviewFindingsDispositionEvidence): Record<string, unknown> {
    return {
        artifact_path: normalizePath(evidence.artifactPath),
        artifact_sha256: evidence.artifactSha256,
        snapshot_path: normalizePath(evidence.snapshotPath),
        snapshot_sha256: evidence.artifactSha256,
        disposition_result_sha256: evidence.payload.disposition_result_sha256,
        policy_id: evidence.payload.policy.policy_id,
        policy_source: evidence.payload.policy.policy_source,
        item_count: evidence.payload.summary.item_count,
        fix_now_count: evidence.payload.summary.fix_now_count,
        follow_up_pending_count: evidence.payload.summary.follow_up_pending_count,
        ignored_count: evidence.payload.summary.ignored_count,
        blocking_count: evidence.payload.summary.blocking_count
    };
}
