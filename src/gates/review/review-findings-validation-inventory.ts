import { normalizePath } from '../shared/helpers';
import type {
    ReviewFinding,
    ReviewFindingsEvidence,
    ReviewFindingsReport,
    ReviewFindingsSeverity
} from './review-findings-schema';
import type {
    NormalizedReviewFindingInventoryEntry,
    NormalizedReviewFindingsInventory,
    ReviewFindingsEvidenceDiagnostics
} from './review-findings-validation-contract';

function evidenceLocations(evidence: readonly ReviewFindingsEvidence[] | undefined): string[] {
    return [...new Set((evidence || [])
        .map((entry) => normalizePath(entry.location || ''))
        .filter(Boolean))]
        .sort();
}

function normalizeFinding(finding: ReviewFinding, severity: ReviewFindingsSeverity): NormalizedReviewFindingInventoryEntry {
    return {
        id: finding.id,
        ...(finding.minimum_fix_profile ? { minimum_fix_profile: finding.minimum_fix_profile } : {}),
        severity,
        title: finding.title,
        description: finding.description,
        evidence_locations: evidenceLocations(finding.evidence),
        coverage_obligation_ids: [...new Set(finding.coverage_obligation_ids)].sort()
    };
}

function emptyInventory(): NormalizedReviewFindingsInventory {
    return {
        finding_count: 0,
        residual_risk_count: 0,
        findings_by_severity: {
            critical: [],
            high: [],
            medium: [],
            low: []
        },
        residual_risks: []
    };
}

export function buildNormalizedInventory(report: ReviewFindingsReport | null): NormalizedReviewFindingsInventory {
    if (!report) {
        return emptyInventory();
    }
    const findingsBySeverity = {
        critical: report.findings.critical.map((finding) => normalizeFinding(finding, 'critical')),
        high: report.findings.high.map((finding) => normalizeFinding(finding, 'high')),
        medium: report.findings.medium.map((finding) => normalizeFinding(finding, 'medium')),
        low: report.findings.low.map((finding) => normalizeFinding(finding, 'low'))
    };
    const residualRisks = report.residual_risks
        .map((risk) => ({
            id: risk.id,
            ...(risk.minimum_fix_profile ? { minimum_fix_profile: risk.minimum_fix_profile } : {}),
            description: risk.description,
            evidence_locations: evidenceLocations(risk.evidence)
        }))
        .sort((left, right) => left.id.localeCompare(right.id));
    return {
        finding_count: Object.values(findingsBySeverity).reduce((total, findings) => total + findings.length, 0),
        residual_risk_count: residualRisks.length,
        findings_by_severity: findingsBySeverity,
        residual_risks: residualRisks
    };
}

export function collectEvidenceDiagnostics(report: ReviewFindingsReport | null): ReviewFindingsEvidenceDiagnostics {
    if (!report) {
        return {
            validation_note_evidence_locations: [],
            coverage_evidence_locations: [],
            finding_evidence_locations: [],
            residual_risk_evidence_locations: [],
            total_evidence_locations: 0
        };
    }
    const validationNoteEvidence = evidenceLocations(report.validation_notes.flatMap((note) => note.evidence));
    const coverageEvidence = evidenceLocations(report.coverage_ledger.entries.flatMap((entry) => entry.evidence));
    const findingEvidence = evidenceLocations([
        ...report.findings.critical,
        ...report.findings.high,
        ...report.findings.medium,
        ...report.findings.low
    ].flatMap((finding) => finding.evidence));
    const residualRiskEvidence = evidenceLocations(report.residual_risks.flatMap((risk) => risk.evidence));
    return {
        validation_note_evidence_locations: validationNoteEvidence,
        coverage_evidence_locations: coverageEvidence,
        finding_evidence_locations: findingEvidence,
        residual_risk_evidence_locations: residualRiskEvidence,
        total_evidence_locations: [
            ...validationNoteEvidence,
            ...coverageEvidence,
            ...findingEvidence,
            ...residualRiskEvidence
        ].length
    };
}
