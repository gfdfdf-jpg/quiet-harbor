import { reviewFindingsReportJsonSchema, type ReviewFindingsEvidence } from './review-findings-report-contract';

const EVIDENCE_KEYS = new Set(Object.keys(reviewFindingsReportJsonSchema.definitions.evidence.properties));

export function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function normalizeSha256(value: unknown): string | null {
    const normalized = normalizeString(value);
    return normalized && /^[a-f0-9]{64}$/u.test(normalized) ? normalized : null;
}

export function pushUnknownKeyViolations(
    subject: string,
    input: Record<string, unknown>,
    allowedKeys: ReadonlySet<string>,
    violations: string[]
): void {
    for (const key of Object.keys(input)) {
        if (!allowedKeys.has(key)) {
            violations.push(`${subject} contains unknown field '${key}'.`);
        }
    }
}

export function pushDuplicateViolations(subject: string, ids: readonly string[], violations: string[]): void {
    const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))].sort();
    duplicates.forEach((id) => violations.push(`Duplicate ${subject} id '${id}'.`));
}

export function parseEvidenceArray(
    value: unknown,
    subject: string,
    violations: string[],
    allowEmptyEvidence = false
): ReviewFindingsEvidence[] {
    if (!Array.isArray(value)) {
        violations.push(`${subject}.evidence must be an array.`);
        return [];
    }
    const evidence: ReviewFindingsEvidence[] = [];
    value.forEach((entry, index) => {
        const entrySubject = `${subject}.evidence[${index}]`;
        if (!isRecord(entry)) {
            violations.push(`${entrySubject} must be an object.`);
            return;
        }
        pushUnknownKeyViolations(entrySubject, entry, EVIDENCE_KEYS, violations);
        const location = normalizeString(entry.location);
        const observation = normalizeString(entry.observation);
        if (!location) {
            violations.push(`${entrySubject}.location is required.`);
        }
        if (!observation) {
            violations.push(`${entrySubject}.observation is required.`);
        }
        if (location && observation) {
            evidence.push({ location, observation });
        }
    });
    if (evidence.length === 0 && !allowEmptyEvidence) {
        violations.push(`${subject}.evidence must contain at least one concrete evidence item.`);
    }
    return evidence;
}

export function parseStringArray(value: unknown, subject: string, violations: string[]): string[] {
    if (!Array.isArray(value)) {
        violations.push(`${subject} must be an array.`);
        return [];
    }
    const entries: string[] = [];
    value.forEach((entry, index) => {
        const normalized = normalizeString(entry);
        if (!normalized) {
            violations.push(`${subject}[${index}] must be a non-empty string.`);
            return;
        }
        entries.push(normalized);
    });
    return entries;
}
