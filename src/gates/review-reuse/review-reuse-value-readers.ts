import { isPlainRecord } from '../../core/records';

export function toRecord(value: unknown): Record<string, unknown> {
    return isPlainRecord(value) ? value : {};
}

export function toStringList(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.map((entry) => String(entry || '').trim()).filter(Boolean);
}

export function toSourceFileSummary(value: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .map((entry) => toRecord(entry))
        .filter((entry) => Object.keys(entry).length > 0)
        .map((entry) => ({
            path: String(entry.path || entry.file || '').trim() || null,
            sha256: String(entry.content_sha256 || entry.sha256 || entry.hash || '').trim() || null
        }));
}

export function toLowerHash(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(normalized) ? normalized : null;
}
