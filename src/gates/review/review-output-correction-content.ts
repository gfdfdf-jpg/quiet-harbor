import { createHash } from 'node:crypto';

import { normalizePath } from '../shared/helpers';
import { parseReviewEvidenceLocation } from './review-coverage-ledger';
import { parseReviewReportJson } from './review-report-json';
import type { ReviewOutputCorrectionDiagnostic, ReviewOutputCorrectionDiagnosticCode } from './review-output-correction-contract';

const MECHANICAL_PATTERNS: ReadonlyArray<readonly [RegExp, ReviewOutputCorrectionDiagnosticCode]> = [
    [/schema_version/iu, 'SCHEMA_BINDING'],
    [/task_id/iu, 'TASK_BINDING'],
    [/review_type/iu, 'REVIEW_TYPE_BINDING'],
    [/review_context_sha256/iu, 'CONTEXT_BINDING'],
    [/tree_state_sha256/iu, 'TREE_BINDING'],
    [/coverage_contract_sha256/iu, 'COVERAGE_BINDING'],
    [/review_execution(?:\.|\b)|execution evidence|execution contract/iu, 'EXECUTION_BINDING']
];

const PROVENANCE_PATTERN = /provenance|reviewer identity|reviewer attempt|tamper|original output|context changed|tree state changed/iu;
const SEMANTIC_PATTERN = /findings?\.|finding\b|residual_risks?|evidence\b|validation_notes?|coverage_ledger\.entries/iu;

export function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeSha256(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : null;
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(canonicalize);
    }
    if (!isRecord(value)) {
        return value;
    }
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
}

function hashText(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

export function computeRawReviewOutputSha256(rawOutput: string): string {
    return hashText(rawOutput);
}

function safeParseJsonObject(content: string): Record<string, unknown> | null {
    try {
        const parsed = parseReviewReportJson(content);
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/** Evidence locations are bound by the file the findings validator reads: adding or moving its line is a correction. */
function withoutEvidenceLineSuffixes(findings: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(findings).map(([severity, items]) => [severity, !Array.isArray(items) ? items
        : items.map((item) => !isRecord(item) || !Array.isArray(item.evidence) ? item : { ...item,
            evidence: item.evidence.map((entry) => isRecord(entry) && typeof entry.location === 'string'
                ? { ...entry, location: parseReviewEvidenceLocation(entry.location)?.filePath ?? normalizePath(entry.location) } : entry) })]));
}

export function computeReviewFindingsSemanticFingerprint(content: string): string | null {
    const parsed = safeParseJsonObject(content);
    const findings = isRecord(parsed?.findings) ? parsed.findings : null;
    if (!findings) {
        return null;
    }
    return hashText(JSON.stringify(canonicalize(withoutEvidenceLineSuffixes(findings))));
}

export function classifyReviewOutputCorrectionDiagnostics(
    violations: readonly string[]
): ReviewOutputCorrectionDiagnostic[] {
    return violations.map((rawViolation) => {
        const message = String(rawViolation || '').trim() || 'Review output validation failed without details.';
        if (/the independent quotation is absent from actual retained output\./u.test(message)) {
            return {
                code: 'EVIDENCE_QUOTE_NOT_FOUND' as const,
                category: 'semantic' as const,
                message,
                mechanically_correctable: false
            };
        }
        const mechanical = MECHANICAL_PATTERNS.find(([pattern]) => pattern.test(message));
        if (mechanical && !SEMANTIC_PATTERN.test(message.replace(mechanical[0], ''))) {
            return {
                code: mechanical[1],
                category: 'mechanical' as const,
                message,
                mechanically_correctable: true
            };
        }
        if (PROVENANCE_PATTERN.test(message)) {
            return {
                code: 'PROVENANCE_BINDING' as const,
                category: 'provenance' as const,
                message,
                mechanically_correctable: false
            };
        }
        if (SEMANTIC_PATTERN.test(message)) {
            return {
                code: 'FINDINGS_SEMANTICS' as const,
                category: 'semantic' as const,
                message,
                mechanically_correctable: false
            };
        }
        return {
            code: 'UNCLASSIFIED_VALIDATION' as const,
            category: 'semantic' as const,
            message,
            mechanically_correctable: false
        };
    });
}
