import { isPlainRecord } from '../../core/records';
import {
    extractMarkdownSectionLines,
    getFindingsBySeverity
} from '../completion/completion-verdict-markdown';
import { missingFocusedValidationTarget } from './missing-focused-validation-marker';
import { parseReviewReportJson } from './review-report-json';

interface ReviewCoverageEvidenceEntry {
    location: string;
    observation: string;
}

export interface ReviewCoverageLedgerEntry {
    id: string;
    evidence: ReviewCoverageEvidenceEntry[];
    result: 'finding' | 'no-finding' | null;
    finding_ids: string[];
    case_resolution?: unknown;
}

export const FINDING_ID_PATTERN = /^F-\d{3}$/u;
const FINDING_ID_GLOBAL_PATTERN = /\[(F-\d{3})\]/gu;
const EVIDENCE_ONLY_FINDING_ID = 'F-000';

function readJsonReportSection(
    reviewContent: string,
    section: 'coverage_ledger' | 'findings'
): Record<string, unknown> | null {
    let parsed: unknown;
    try {
        parsed = parseReviewReportJson(reviewContent);
    } catch {
        return null;
    }
    const value = isPlainRecord(parsed) ? parsed[section] : null;
    return isPlainRecord(value) ? value : null;
}

function normalizeLedgerEvidence(members: readonly unknown[]): ReviewCoverageEvidenceEntry[] {
    return members.filter(isPlainRecord).map((entry) => ({
        location: String(entry.location || '').trim(),
        observation: String(entry.observation || '').trim()
    }));
}

function normalizeLedgerFindingIds(members: readonly unknown[]): string[] {
    return members
        .filter((entry): entry is string => typeof entry === 'string' && Boolean(entry.trim()))
        .map((entry) => entry.trim().toUpperCase());
}

export function parseCoverageLedgerEntries(reviewContent: string): {
    entries: ReviewCoverageLedgerEntry[];
    violations: string[];
} {
    const jsonEntries = parseJsonCoverageLedgerEntries(reviewContent);
    if (jsonEntries) {
        return jsonEntries;
    }
    const sectionLines = extractMarkdownSectionLines(String(reviewContent || '').split('\n'), 'Coverage Ledger');
    if (sectionLines.length === 0) {
        return { entries: [], violations: ["Review output is missing required section '## Coverage Ledger'."] };
    }
    const entries: ReviewCoverageLedgerEntry[] = [];
    const violations: string[] = [];
    for (const rawLine of sectionLines) {
        const trimmed = rawLine.trim();
        if (!trimmed) {
            continue;
        }
        if (!trimmed.startsWith('- ')) {
            violations.push(`Coverage ledger entry must be a JSON bullet: ${trimmed}`);
            continue;
        }
        try {
            entries.push(readMarkdownLedgerEntry(JSON.parse(trimmed.slice(2)) as Record<string, unknown>, violations));
        } catch {
            violations.push(`Coverage ledger entry is not valid JSON: ${trimmed}`);
        }
    }
    return { entries, violations };
}

function readMarkdownLedgerEntry(parsed: Record<string, unknown>, violations: string[]): ReviewCoverageLedgerEntry {
    const entryId = String(parsed.id || '').trim().toUpperCase();
    const evidenceMembers = Array.isArray(parsed.evidence) ? parsed.evidence as unknown[] : [];
    evidenceMembers.forEach((entry, index) => {
        const keys = isPlainRecord(entry) ? Object.keys(entry).sort() : [];
        if (
            !isPlainRecord(entry)
            || keys.length !== 2
            || keys[0] !== 'location'
            || keys[1] !== 'observation'
            || typeof entry.location !== 'string'
            || typeof entry.observation !== 'string'
        ) {
            violations.push(
                `Coverage ledger entry '${entryId || '<missing>'}' has malformed evidence member at index ${index}.`
            );
        }
    });
    const evidence = normalizeLedgerEvidence(evidenceMembers);
    const findingIdMembers = Array.isArray(parsed.finding_ids) ? parsed.finding_ids as unknown[] : [];
    if (!Array.isArray(parsed.finding_ids)) {
        violations.push(`Coverage ledger entry '${entryId || '<missing>'}' must use a finding_ids array.`);
    }
    findingIdMembers.forEach((entry, index) => {
        if (typeof entry !== 'string' || !entry.trim()) {
            violations.push(
                `Coverage ledger entry '${entryId || '<missing>'}' has malformed finding_ids member at index ${index}.`
            );
        }
    });
    const findingIds = normalizeLedgerFindingIds(findingIdMembers);
    const result = parsed.result === 'finding' || parsed.result === 'no-finding'
        ? parsed.result
        : null;
    if (!result) {
        violations.push(
            `Coverage ledger entry '${String(parsed.id || '').trim() || '<missing>'}' must use result 'finding' or 'no-finding'.`
        );
    }
    return { id: entryId, evidence, result, finding_ids: findingIds };
}

function parseJsonCoverageLedgerEntries(reviewContent: string): {
    entries: ReviewCoverageLedgerEntry[];
    violations: string[];
} | null {
    const ledger = readJsonReportSection(reviewContent, 'coverage_ledger');
    if (!ledger) {
        return null;
    }
    const rawEntries = ledger.entries;
    if (!Array.isArray(rawEntries)) {
        return {
            entries: [],
            violations: ['JSON coverage_ledger.entries must be an array.']
        };
    }
    const entries: ReviewCoverageLedgerEntry[] = [];
    const violations: string[] = [];
    rawEntries.forEach((record: unknown, entryIndex) => {
        if (!isPlainRecord(record)) {
            violations.push(`JSON coverage ledger entry at index ${entryIndex} must be an object.`);
            return;
        }
        const entryId = String(record.obligation_id || record.id || '').trim().toUpperCase();
        const evidenceMembers = Array.isArray(record.evidence) ? record.evidence as unknown[] : [];
        if (!entryId) {
            violations.push(`JSON coverage ledger entry at index ${entryIndex} is missing obligation_id.`);
        }
        if (!Array.isArray(record.evidence)) {
            violations.push(`JSON coverage ledger entry '${entryId || '<missing>'}' must use an evidence array.`);
        }
        evidenceMembers.forEach((evidenceEntry, evidenceIndex) => {
            if (
                !isPlainRecord(evidenceEntry)
                || typeof evidenceEntry.location !== 'string'
                || typeof evidenceEntry.observation !== 'string'
            ) {
                violations.push(
                    `JSON coverage ledger entry '${entryId || '<missing>'}' has malformed evidence member at index ${evidenceIndex}.`
                );
            }
        });
        const evidence = normalizeLedgerEvidence(evidenceMembers);
        if (!Array.isArray(record.finding_ids)) {
            violations.push(`JSON coverage ledger entry '${entryId || '<missing>'}' must use a finding_ids array.`);
        }
        const findingIds = normalizeLedgerFindingIds(Array.isArray(record.finding_ids) ? record.finding_ids : []);
        entries.push({
            id: entryId,
            evidence,
            result: findingIds.length > 0 ? 'finding' : 'no-finding',
            finding_ids: findingIds,
            ...(record.case_resolution !== undefined ? { case_resolution: record.case_resolution } : {})
        });
    });
    return { entries, violations };
}

function rejectDuplicateFindingIds(ids: string[], violations: string[]): { ids: string[]; violations: string[] } {
    const duplicateIds = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))].sort();
    for (const duplicateId of duplicateIds) {
        violations.push(`Finding identifier '${duplicateId}' is used by more than one active finding.`);
    }
    return { ids: [...new Set(ids)].sort(), violations };
}

export function collectFindingIds(reviewContent: string): { ids: string[]; violations: string[] } {
    const jsonFindingIds = collectJsonFindingIds(reviewContent);
    if (jsonFindingIds) {
        return jsonFindingIds;
    }
    const findingsLines = extractMarkdownSectionLines(String(reviewContent || '').split('\n'), 'Findings by Severity');
    const findingsBySeverity = getFindingsBySeverity(findingsLines);
    const ids: string[] = [];
    const violations: string[] = [];
    for (const finding of Object.values(findingsBySeverity).flat()) {
        const findingIds = [...finding.matchAll(FINDING_ID_GLOBAL_PATTERN)].map((match) => match[1]);
        if (findingIds.length === 0 && missingFocusedValidationTarget(finding.trim())) {
            ids.push(EVIDENCE_ONLY_FINDING_ID);
            continue;
        }
        if (findingIds.includes(EVIDENCE_ONLY_FINDING_ID)) {
            violations.push(
                `Finding identifier '${EVIDENCE_ONLY_FINDING_ID}' is reserved for the exact canonical evidence-only marker.`
            );
        }
        if (findingIds.length !== 1) {
            violations.push(
                `Every active finding must contain exactly one identifier like [F-001]: ${finding}`
            );
            continue;
        }
        ids.push(findingIds[0]);
    }
    return rejectDuplicateFindingIds(ids, violations);
}

function collectJsonFindingIds(reviewContent: string): { ids: string[]; violations: string[] } | null {
    const findings = readJsonReportSection(reviewContent, 'findings');
    if (!findings) {
        return null;
    }
    const ids: string[] = [];
    const violations: string[] = [];
    for (const severity of ['critical', 'high', 'medium', 'low'] as const) {
        const entries = findings[severity];
        if (!Array.isArray(entries)) {
            violations.push(`JSON findings.${severity} must be an array.`);
            continue;
        }
        entries.forEach((entry, index) => {
            const record = Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
                ? entry as Record<string, unknown>
                : null;
            const id = String(record?.id || '').trim().toUpperCase();
            if (!FINDING_ID_PATTERN.test(id)) {
                violations.push(`JSON findings.${severity}[${index}].id must use an identifier like F-001.`);
                return;
            }
            if (id === EVIDENCE_ONLY_FINDING_ID) {
                const markerTextCandidates = [
                    typeof record?.title === 'string' ? record.title.trim() : '',
                    typeof record?.description === 'string' ? record.description.trim() : ''
                ].filter(Boolean);
                if (!markerTextCandidates.some((candidate) => missingFocusedValidationTarget(candidate))) {
                    violations.push(
                        `Finding identifier '${EVIDENCE_ONLY_FINDING_ID}' is reserved for the exact canonical evidence-only marker.`
                    );
                    return;
                }
            }
            ids.push(id);
        });
    }
    return rejectDuplicateFindingIds(ids, violations);
}
