import { isPlainRecord } from '../../core/records';
import type { CatalogRowProvenance } from './sqlite-catalog-contracts';
import {
    CanonicalCatalogInputError,
    type CanonicalSourceSnapshot
} from './sqlite-catalog-source-files';

export interface JsonlRecord {
    readonly text: string;
    readonly lineNumber: number;
    readonly offset: number;
}

export function textOrNull(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
}

export function nonEmptyText(value: unknown, fallback: string): string {
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

export function shaOrNull(value: unknown): string | null {
    const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : null;
}

export function utcOrNull(value: unknown): string | null {
    if (typeof value !== 'string' || !value.trim() || !Number.isFinite(Date.parse(value))) {
        return null;
    }
    return value;
}

export function sourceProvenance(
    source: CanonicalSourceSnapshot,
    recordContentSha256: string,
    options: {
        sequence?: number | null;
        offset?: number | null;
        timestampUtc?: string | null;
    } = {}
): CatalogRowProvenance {
    return {
        sourceKind: source.kind,
        sourcePath: source.path,
        sourceContentSha256: source.contentSha256,
        sourceObservedAtUtc: source.observedAtUtc,
        sourceSequence: options.sequence ?? null,
        sourceOffset: options.offset ?? null,
        sourceTimestampUtc: options.timestampUtc ?? null,
        recordContentSha256
    };
}

export function readJsonlRecords(source: CanonicalSourceSnapshot): JsonlRecord[] {
    const records: JsonlRecord[] = [];
    let start = 0;
    let lineNumber = 0;
    for (let cursor = 0; cursor <= source.content.length; cursor += 1) {
        if (cursor < source.content.length && source.content[cursor] !== 0x0a) continue;
        lineNumber += 1;
        let end = cursor;
        if (end > start && source.content[end - 1] === 0x0d) end -= 1;
        const text = source.content.subarray(start, end).toString('utf8');
        if (text.trim()) records.push({ text, lineNumber, offset: start });
        start = cursor + 1;
    }
    return records;
}

export function parseJsonRecord(source: CanonicalSourceSnapshot, record: JsonlRecord): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(record.text);
        if (!isPlainRecord(parsed)) throw new Error('expected a JSON object');
        return parsed;
    } catch (error: unknown) {
        throw new CanonicalCatalogInputError(
            source.path,
            `invalid JSON at line ${record.lineNumber}: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}
