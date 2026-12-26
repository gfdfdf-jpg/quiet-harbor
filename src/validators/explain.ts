import { resolveBundleName } from '../core/constants';
import { buildExplainEntries, type ExplainEntry } from './explain-entries';

export type { ExplainEntry };

export interface ExplainResult {
    found: boolean;
    failureId: string;
    entry: ExplainEntry | null;
    suggestions: string[];
}

/**
 * Canonical remediation database for known failure IDs.
 * IDs are normalised to upper-case before lookup.
 */
let cachedExplainDatabase: readonly ExplainEntry[] | null = null;

function getExplainDatabase(): readonly ExplainEntry[] {
    if (cachedExplainDatabase) return cachedExplainDatabase;
    cachedExplainDatabase = Object.freeze(buildExplainEntries(resolveBundleName()));
    return cachedExplainDatabase;
}

function normalizeFailureId(rawId: string): string {
    return rawId.trim().toUpperCase().replace(/[-\s]+/g, '_');
}

function findSuggestions(normalizedId: string): string[] {
    const suggestions: string[] = [];
    for (const entry of getExplainDatabase()) {
        if (entry.id.includes(normalizedId) || normalizedId.includes(entry.id.slice(0, 6))) {
            suggestions.push(entry.id);
        }
    }
    return suggestions.slice(0, 5);
}

export function explainFailure(rawFailureId: string): ExplainResult {
    const normalizedId = normalizeFailureId(rawFailureId);
    const entry = getExplainDatabase().find((e) => e.id === normalizedId) || null;

    if (entry) {
        return { found: true, failureId: normalizedId, entry, suggestions: [] };
    }

    const suggestions = findSuggestions(normalizedId);
    return { found: false, failureId: normalizedId, entry: null, suggestions };
}

export function listExplainIds(): string[] {
    return getExplainDatabase().map((e) => e.id);
}

export function formatExplainResult(result: ExplainResult): string {
    const lines: string[] = [];

    if (!result.found || !result.entry) {
        lines.push(`ExplainFailure: UNKNOWN_ID`);
        lines.push(`FailureId: ${result.failureId}`);
        lines.push('');
        lines.push('No remediation entry found for this failure ID.');
        if (result.suggestions.length > 0) {
            lines.push('');
            lines.push('Did you mean one of:');
            for (const suggestion of result.suggestions) {
                lines.push(`  - ${suggestion}`);
            }
        }
        lines.push('');
        lines.push('Available failure IDs:');
        for (const id of listExplainIds()) {
            lines.push(`  ${id}`);
        }
        return lines.join('\n');
    }

    const entry = result.entry;
    lines.push(`ExplainFailure: ${entry.id}`);
    lines.push(`Title: ${entry.title}`);
    lines.push('');
    lines.push('Description:');
    lines.push(`  ${entry.description}`);
    lines.push('');
    lines.push('Remediation steps:');
    for (let i = 0; i < entry.remediation.length; i++) {
        lines.push(`  ${i + 1}. ${entry.remediation[i]}`);
    }
    if (entry.seeAlso && entry.seeAlso.length > 0) {
        lines.push('');
        lines.push('See also:');
        for (const ref of entry.seeAlso) {
            lines.push(`  - ${ref}`);
        }
    }
    return lines.join('\n');
}
