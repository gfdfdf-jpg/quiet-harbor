import {
    createChangedFileLineCountResolver,
    formatReviewEvidenceLineCountSource,
    parseReviewEvidenceLocation,
    type ReviewCoverageContract
} from './review-coverage-ledger';
import type { ReviewEvidenceLineOptions } from './review-evidence-line-count';
import { formatReviewEvidenceDomainViolation, normalizeReviewEvidenceDomainPaths } from './review-evidence-domain';
import type { ReviewFindingsBySeverity, ReviewFindingsCoverageLedger, ReviewFindingsEvidence, ReviewFindingsValidationNote,
    ReviewResidualRisk } from './review-findings-report-contract';

interface EvidenceDomain {
    reviewType: string;
    admissiblePaths: readonly string[];
    changedFiles: ReadonlySet<string>;
    getChangedFileLineCount: ReturnType<typeof createChangedFileLineCountResolver> | null;
}

function validateEvidenceLocations(
    evidenceItems: readonly ReviewFindingsEvidence[],
    subject: string,
    { reviewType, admissiblePaths, changedFiles, getChangedFileLineCount }: EvidenceDomain,
    violations: string[]
): void {
    for (const [evidenceIndex, evidence] of evidenceItems.entries()) {
        const evidenceSubject = `${subject}.evidence[${evidenceIndex}]`;
        const location = parseReviewEvidenceLocation(evidence.location);
        if (!location || !changedFiles.has(location.filePath)) {
            violations.push(formatReviewEvidenceDomainViolation({
                subject: evidenceSubject,
                location: evidence.location,
                reviewType,
                admissiblePaths
            }));
            continue;
        }
        if (getChangedFileLineCount) {
            const lineEvidence = getChangedFileLineCount(location.filePath);
            if (lineEvidence == null) {
                violations.push(
                    `${evidenceSubject}.location '${evidence.location}' references a changed file that is unreadable in both the current repository and HEAD snapshot.`
                );
            } else if (location.line > lineEvidence.count) {
                violations.push(
                    `${evidenceSubject}.location '${evidence.location}' exceeds ` +
                    `${formatReviewEvidenceLineCountSource(lineEvidence.source)} line count ${lineEvidence.count}.`
                );
            }
        }
    }
}

export function validateConcreteReviewEvidenceLocations(
    reportParts: {
        validationNotes: readonly ReviewFindingsValidationNote[];
        coverageLedger: ReviewFindingsCoverageLedger | null;
        findings: ReviewFindingsBySeverity | null;
        residualRisks: readonly ReviewResidualRisk[];
    },
    expectedChangedFilePaths: readonly string[] | undefined,
    expectedReviewType: string,
    lineValidationOptions: ReviewEvidenceLineOptions & { coverageContract?: ReviewCoverageContract },
    violations: string[]
): void {
    if (!expectedChangedFilePaths) {
        return;
    }
    const admissiblePaths = normalizeReviewEvidenceDomainPaths(expectedChangedFilePaths);
    const domain: EvidenceDomain = {
        reviewType: expectedReviewType,
        admissiblePaths,
        changedFiles: new Set(admissiblePaths),
        getChangedFileLineCount: lineValidationOptions.repoRoot
            ? createChangedFileLineCountResolver(lineValidationOptions)
            : null
    };

    for (const [noteIndex, note] of reportParts.validationNotes.entries()) {
        validateEvidenceLocations(note.evidence, `validation_notes[${noteIndex}]`, domain, violations);
    }
    if (reportParts.coverageLedger) {
        const obligationsById = new Map<string, ReviewCoverageContract['obligations'][number]>();
        for (const obligation of lineValidationOptions.coverageContract?.obligations || []) {
            if (!obligationsById.has(obligation.id)) {
                obligationsById.set(obligation.id, obligation);
            }
        }
        for (const [entryIndex, entry] of reportParts.coverageLedger.entries.entries()) {
            const obligation = obligationsById.get(entry.obligation_id);
            const entryPaths = obligation?.kind === 'validation' && obligation.source
                ? normalizeReviewEvidenceDomainPaths([...admissiblePaths, obligation.source]) : null;
            validateEvidenceLocations(entry.evidence, `coverage_ledger.entries[${entryIndex}]`,
                entryPaths ? { ...domain, admissiblePaths: entryPaths, changedFiles: new Set(entryPaths) } : domain, violations);
        }
    }
    if (reportParts.findings) {
        for (const severity of ['critical', 'high', 'medium', 'low'] as const) {
            for (const [findingIndex, finding] of reportParts.findings[severity].entries()) {
                validateEvidenceLocations(finding.evidence, `findings.${severity}[${findingIndex}]`, domain, violations);
            }
        }
    }
    for (const [riskIndex, risk] of reportParts.residualRisks.entries()) {
        validateEvidenceLocations(risk.evidence, `residual_risks[${riskIndex}]`, domain, violations);
    }
}
