import { invocationFileExists } from '../../core/invocation-file-observation';
import { readReviewArtifactJsonFile } from '../../gate-runtime/review-artifacts';
import { normalizePath, toPlainRecord } from '../shared/helpers';

export function normalizeNonEmptyPath(value: unknown): string | null {
    const normalized = normalizePath(value);
    return normalized || null;
}

export function normalizeNonNegativeInteger(value: unknown): number | null {
    return Number.isInteger(value) && Number(value) >= 0 ? Number(value) : null;
}

export function readJsonRecord(filePath: string, subject: string, violations: string[]): Record<string, unknown> | null {
    if (!invocationFileExists(filePath)) {
        violations.push(`${subject} '${normalizePath(filePath)}' is missing.`);
        return null;
    }
    try {
        return toPlainRecord(readReviewArtifactJsonFile(filePath));
    } catch {
        violations.push(`${subject} '${normalizePath(filePath)}' is not valid JSON.`);
        return null;
    }
}

export function assertEqual(
    violations: string[],
    subject: string,
    actual: unknown,
    expected: unknown
): void {
    if (actual !== expected) {
        violations.push(`${subject} mismatch: expected ${String(expected)}, found ${String(actual ?? 'missing')}.`);
    }
}
