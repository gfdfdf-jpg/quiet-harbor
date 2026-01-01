import { isContainedFocusedTarget, parseMissingFocusedValidationMarkerTargets } from './missing-focused-validation-marker';
import { getAllFindings, type ReviewFinding, type ReviewFindingsBySeverity, type ReviewFindingsValidationNote,
    type ReviewResidualRisk } from './review-findings-report-contract';
import { focusedCommandExecutesMarkerTarget } from './review-focused-command-inspection';
import { normalizeFocusedTargetPath } from './review-focused-command-invocation';
import { focusedEvidenceExplainsTargetRelevance, isActionableFocusedDiagnostics } from './review-focused-validation-evidence';
import { REVIEWER_FOCUSED_SELF_VALIDATION_TOPIC } from './reviewer-execution-contract';

// Inspect overlapping starts so an ignored negated claim cannot consume the next affirmative one.
const MISSING_FOCUSED_VALIDATION_CLAIM_PATTERN =
    /(?=\b(?:missing|absent|no)\s+(?:prior\s+)?focused\s+(?:(?:test|check|validation)\s+)?(?:execution|run|evidence)\b|\bfocused\s+(?:test|check|validation|execution)(?:\s+(?:execution|run|evidence))?\b.{0,48}?\b(?:missing|absent|unavailable|prohibited|not\s+(?:run|executed))\b|\b(?:could\s+not|cannot|can't|unable\s+to)\s+(?:run|execute)\b.{0,48}?\bfocused\s+(?:test|check|validation)\b)/giu;
const NEGATED_FOCUSED_VALIDATION_CLAIM_PREFIX_PATTERN =
    /\b(?:not\s+(?:an?|the)\s+(?:claim|assertion)\s+(?:that|of)|(?:do|does|did)\s+not\s+(?:claim|assert|report)(?:\s+that)?)\s+(?:(?:an?|the|any|prior|particular|specific|relevant)\s+){0,4}$/iu;
const FOCUSED_VALIDATION_CLAIM_PREFIX_LIMIT = 160;

function validateFailedFocusedFindingLinks(
    validationNotes: readonly ReviewFindingsValidationNote[],
    allFindings: readonly ReviewFinding[],
    violations: string[]
): void {
    const ordinaryFindingsById = new Map<string, ReviewFinding>(allFindings
        .filter((finding) => finding.id !== 'F-000')
        .map((finding): [string, ReviewFinding] => [finding.id, finding]));
    for (const note of validationNotes.filter((entry) => entry.command_outcome === 'failed')) {
        for (const findingId of note.finding_ids || []) {
            const finding = ordinaryFindingsById.get(findingId);
            if (!finding) {
                violations.push(`A failed focused-self-validation command references unknown ordinary finding id '${findingId}'.`);
                continue;
            }
            const noteEvidenceLocations = new Set(note.evidence.map((entry) => (
                normalizeFocusedTargetPath(entry.location)
            )));
            if (!finding.evidence.some((entry) => noteEvidenceLocations.has(
                normalizeFocusedTargetPath(entry.location)
            ))) {
                violations.push(
                    `A failed focused-self-validation command and linked ordinary finding '${findingId}' `
                    + 'must share at least one exact changed-file evidence location.'
                );
            }
        }
    }
}

function getMissingFocusedValidationMarkerTargets(finding: ReviewFinding): string[] {
    return [finding.title, finding.description]
        .flatMap(parseMissingFocusedValidationMarkerTargets);
}

function containsMissingFocusedValidationClaim(value: string): boolean {
    if (parseMissingFocusedValidationMarkerTargets(value).length > 0) return true;
    for (const match of value.matchAll(MISSING_FOCUSED_VALIDATION_CLAIM_PATTERN)) {
        const prefix = value.slice(Math.max(0, match.index - FOCUSED_VALIDATION_CLAIM_PREFIX_LIMIT), match.index);
        if (!NEGATED_FOCUSED_VALIDATION_CLAIM_PREFIX_PATTERN.test(prefix)) return true;
    }
    return false;
}

function validateMissingFocusedValidationClaimChannels(
    allFindings: readonly ReviewFinding[],
    residualRisks: readonly ReviewResidualRisk[],
    violations: string[]
): void {
    for (const finding of allFindings.filter((entry) => entry.id !== 'F-000')) {
        const hasCanonicalMarker = getMissingFocusedValidationMarkerTargets(finding).length > 0;
        if (!hasCanonicalMarker && (
            containsMissingFocusedValidationClaim(finding.title)
            || containsMissingFocusedValidationClaim(finding.description)
        )) {
            violations.push(
                `Finding '${finding.id}' must not report missing focused execution through an ordinary noncanonical finding; `
                + 'use F-000 with the exact canonical marker only after an unavailable or prohibited real attempt.'
            );
        }
    }
    for (const risk of residualRisks) {
        if (containsMissingFocusedValidationClaim(risk.description)) {
            violations.push(
                `Residual risk '${risk.id}' must not report missing focused execution; `
                + 'passed attempts produce no risk, failed attempts produce ordinary findings, and unavailable or prohibited attempts use canonical F-000.'
            );
        }
    }
}

function validateMissingFocusedMarkerOwnership(
    allFindings: readonly ReviewFinding[],
    violations: string[]
): ReviewFinding[] {
    const markerFindings = allFindings.filter((finding) => (
        getMissingFocusedValidationMarkerTargets(finding).length > 0
    ));
    for (const finding of markerFindings) {
        if (finding.id !== 'F-000') {
            violations.push('The missing-focused-validation marker is reserved for finding id F-000.');
        }
    }
    const evidenceOnlyFindings = allFindings.filter((finding) => finding.id === 'F-000');
    for (const finding of evidenceOnlyFindings) {
        const markerTargets = getMissingFocusedValidationMarkerTargets(finding);
        if (markerTargets.length === 0) {
            violations.push('Finding id F-000 is reserved for the exact canonical missing-focused-validation marker.');
        }
    }
    return evidenceOnlyFindings;
}

function getFocusedAttemptNotes(
    validationNotes: readonly ReviewFindingsValidationNote[]
): ReviewFindingsValidationNote[] {
    return validationNotes.filter((note) => (
        note.topic.trim().toLowerCase() === REVIEWER_FOCUSED_SELF_VALIDATION_TOPIC
        && Boolean(note.command)
        && Boolean(note.command_outcome)
        && Boolean(note.diagnostics)
    ));
}

interface FocusedTargetAttempts {
    commandTargetAttempts: ReviewFindingsValidationNote[];
    authenticatedTargetAttempts: ReviewFindingsValidationNote[];
}

function getFocusedTargetAttempts(
    attemptNotes: readonly ReviewFindingsValidationNote[],
    markerTarget: string,
    repoRoot?: string,
    expectedTaskId?: string
): FocusedTargetAttempts {
    const commandTargetAttempts = attemptNotes.filter((note) => (
        Boolean(note.command)
        && focusedCommandExecutesMarkerTarget(note.command as string, markerTarget, repoRoot, expectedTaskId)
    ));
    return {
        commandTargetAttempts,
        authenticatedTargetAttempts: commandTargetAttempts.filter((note) => (
            isActionableFocusedDiagnostics(note.diagnostics as string)
            && focusedEvidenceExplainsTargetRelevance(note.evidence, markerTarget, expectedTaskId)
        ))
    };
}

function validateFocusedTargetAttemptOutcome(
    attempts: FocusedTargetAttempts,
    violations: string[]
): void {
    if (attempts.commandTargetAttempts.some((note) => (
        note.command_outcome === 'passed' || note.command_outcome === 'failed'
    ))) {
        violations.push(
            'F-000 missing-focused-validation is valid only when the target command outcome is unavailable or prohibited; ' +
            'it is invalid when any matching passed or failed attempt exists, because passed produces no finding and failed must be an ordinary severity finding.'
        );
        return;
    }
    if (
        attempts.authenticatedTargetAttempts.length > 0
        && !attempts.authenticatedTargetAttempts.some((note) => (
            note.command_outcome === 'unavailable' || note.command_outcome === 'prohibited'
        ))
    ) {
        violations.push(
            'F-000 missing-focused-validation is valid only when the target command outcome is unavailable or prohibited; passed produces no finding and failed must be an ordinary severity finding.'
        );
    }
}

function validateEvidenceOnlyFocusedTarget(
    markerTarget: string,
    attemptNotes: readonly ReviewFindingsValidationNote[],
    violations: string[],
    repoRoot?: string,
    expectedTaskId?: string
): void {
    if (!isContainedFocusedTarget(markerTarget)) {
        violations.push(
            `F-000 missing-focused-validation target '${markerTarget}' must be a repository-relative path without dot segments.`
        );
        return;
    }
    const attempts = getFocusedTargetAttempts(attemptNotes, markerTarget, repoRoot, expectedTaskId);
    if (attempts.authenticatedTargetAttempts.length === 0) {
        violations.push(
            `F-000 missing-focused-validation requires the exact attempted command to execute target '${markerTarget}' through a focused test or validation runner and authenticated validation-note evidence to name that target's relevance.`
        );
    }
    validateFocusedTargetAttemptOutcome(attempts, violations);
}

function validateEvidenceOnlyFocusedFinding(
    finding: ReviewFinding,
    attemptNotes: readonly ReviewFindingsValidationNote[],
    violations: string[],
    repoRoot?: string,
    expectedTaskId?: string
): void {
    const markerTargets = [...new Set(getMissingFocusedValidationMarkerTargets(finding))];
    for (const markerTarget of markerTargets) {
        validateEvidenceOnlyFocusedTarget(markerTarget, attemptNotes, violations, repoRoot, expectedTaskId);
    }
}

export function validateMissingFocusedValidationPostAttemptEvidence(
    validationNotes: readonly ReviewFindingsValidationNote[],
    findings: ReviewFindingsBySeverity | null,
    residualRisks: readonly ReviewResidualRisk[],
    violations: string[],
    repoRoot?: string,
    expectedTaskId?: string
): void {
    const allFindings = getAllFindings(findings);
    validateFailedFocusedFindingLinks(validationNotes, allFindings, violations);
    validateMissingFocusedValidationClaimChannels(allFindings, residualRisks, violations);
    const evidenceOnlyFindings = validateMissingFocusedMarkerOwnership(allFindings, violations);
    if (evidenceOnlyFindings.length === 0) {
        return;
    }
    const attemptNotes = getFocusedAttemptNotes(validationNotes);
    if (attemptNotes.length === 0) {
        violations.push(
            'F-000 missing-focused-validation requires a focused-self-validation validation note with exact command, command_outcome, and actionable diagnostics from a real attempt.'
        );
        return;
    }
    for (const finding of evidenceOnlyFindings) {
        validateEvidenceOnlyFocusedFinding(finding, attemptNotes, violations, repoRoot, expectedTaskId);
    }
}
