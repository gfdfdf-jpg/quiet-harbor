import { parseReviewEvidenceLocation } from './review-coverage-ledger';
import type { ReviewFindingsEvidence } from './review-findings-report-contract';
import { normalizeFocusedTargetPath } from './review-focused-command-invocation';

const REVIEWER_NON_ACTIONABLE_DIAGNOSTICS_PATTERN =
    /^(?:n\/?a|none|null|unknown|tbd|todo|not applicable|unavailable|prohibited|blocked|failed|failure|error|-)\.?$/iu;
const REVIEWER_GENERIC_DIAGNOSTICS_SENTENCE_PATTERN =
    /^(?:(?:the|a)\s+)?(?:focused\s+)?(?:command|check|test|validation|attempt|execution|runner|runtime|target)(?:\s+(?:command|check|test|validation|attempt|execution|runner|runtime|result|outcome|target))?\s+(?:(?:is|was|has been)\s+)?(?:unavailable|prohibited|blocked|failed|passed|errored|an? error)\.?$/iu;
const REVIEWER_GENERIC_DIAGNOSTICS_WORDS = new Set([
    'a', 'an', 'attempt', 'be', 'been', 'blocked', 'can', 'check', 'command', 'could', 'error', 'errored',
    'execute', 'executed', 'execution', 'failed', 'failure', 'focused', 'had', 'has', 'have', 'is', 'not',
    'outcome', 'passed', 'prohibited', 'result', 'run', 'runner', 'runtime', 'target', 'test', 'the', 'unknown',
    'unavailable', 'validation', 'was', 'were'
]);
const REVIEWER_CONCRETE_DIAGNOSTIC_COUNT_PATTERN =
    /\b\d+\s+(?:assertions?|cases?|checks?|errors?|failures?|tests?)\b/iu;

export function isActionableFocusedDiagnostics(diagnostics: string): boolean {
    const normalized = diagnostics.trim();
    const words = (normalized.match(/[a-z0-9]+/giu) || []).map((word) => word.toLowerCase());
    const detailWords = words.filter((word) => (
        !REVIEWER_GENERIC_DIAGNOSTICS_WORDS.has(word)
        && !/^\d+$/u.test(word)
    ));
    const hasConcreteCount = REVIEWER_CONCRETE_DIAGNOSTIC_COUNT_PATTERN.test(normalized);
    return normalized.length >= 12
        && words.length >= 3
        && (detailWords.length >= 2 || hasConcreteCount)
        && !REVIEWER_NON_ACTIONABLE_DIAGNOSTICS_PATTERN.test(normalized)
        && !REVIEWER_GENERIC_DIAGNOSTICS_SENTENCE_PATTERN.test(normalized);
}

const FOCUSED_EVIDENCE_CHANGED_BEHAVIOR_PATTERN =
    /\b(?:affected|changed|modified|new|updated)\b/u;
const FOCUSED_EVIDENCE_RELATIONSHIP_PATTERN =
    /\b(?:assert(?:s|ed|ing)?|consume(?:s|d|ing)?|cover(?:s|ed|ing)?|exercise(?:s|d|ing)?|guard(?:s|ed|ing)?|motivat(?:e|es|ed|ing)|own(?:s|ed|ing)?|validat(?:e|es|ed|ing)|verif(?:y|ies|ied|ying))\b/u;

export function focusedEvidenceExplainsTargetRelevance(
    evidence: readonly ReviewFindingsEvidence[],
    markerTarget: string,
    expectedTaskId?: string
): boolean {
    const normalizedTarget = normalizeFocusedTargetPath(markerTarget);
    const escapedTarget = normalizedTarget.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const exactTargetPattern = new RegExp(
        `(?<![a-z0-9._/\\-])${escapedTarget}(?![a-z0-9_/\\-]|\\.[a-z0-9])`,
        'u'
    );
    const expectedTaskPattern = expectedTaskId
        ? new RegExp(
            `(?<![a-z0-9-])${expectedTaskId.toLowerCase().replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![a-z0-9-])`,
            'u'
        )
        : null;
    return evidence.some((entry) => {
        const normalizedObservation = entry.observation.replace(/\\/gu, '/');
        const location = parseReviewEvidenceLocation(entry.location);
        const locationNamesExactTarget = location?.filePath === normalizedTarget;
        const targetMarker = '\u0000focused-target\u0000';
        const observationWithTargetMarker = normalizedObservation.replace(exactTargetPattern, targetMarker);
        if (observationWithTargetMarker === normalizedObservation && !locationNamesExactTarget) {
            return false;
        }
        const clauses = (locationNamesExactTarget && observationWithTargetMarker === normalizedObservation
            ? `${targetMarker} ${normalizedObservation}`
            : observationWithTargetMarker).split(
            /(?:[\n.;!?]+|,?\s+\b(?:but|however|whereas|while)\b[,;:]?\s+)/u
        );
        return clauses.some((clause) => {
            if (!clause.includes(targetMarker)) {
                return false;
            }
            const rationale = clause.replace(targetMarker, ' ').toLowerCase();
            const namesExpectedTask = expectedTaskPattern?.test(rationale) || false;
            return (FOCUSED_EVIDENCE_CHANGED_BEHAVIOR_PATTERN.test(rationale) || namesExpectedTask)
                && FOCUSED_EVIDENCE_RELATIONSHIP_PATTERN.test(rationale);
        });
    });
}
