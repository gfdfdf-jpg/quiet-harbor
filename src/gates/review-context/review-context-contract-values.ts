import { normalizePath } from '../shared/helpers';

export function normalizeOptionalString(value: unknown): string | null {
    const trimmed = String(value || '').trim();
    return trimmed ? trimmed : null;
}

export function normalizeOptionalReviewType(value: unknown): string | null {
    const normalized = normalizeOptionalString(value);
    return normalized ? normalized.toLowerCase() : null;
}

export function normalizeOptionalHash(value: unknown): string | null {
    const normalized = normalizeOptionalString(value);
    return normalized ? normalized.toLowerCase() : null;
}

export function normalizeOptionalBoolean(value: unknown): boolean | null {
    if (typeof value === 'boolean') {
        return value;
    }
    const normalized = normalizeOptionalString(value)?.toLowerCase();
    if (normalized === 'true') {
        return true;
    }
    if (normalized === 'false') {
        return false;
    }
    return null;
}

export function normalizePathList(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return [...new Set(value
        .map((entry) => normalizeOptionalString(entry))
        .filter((entry): entry is string => Boolean(entry))
        .map((entry) => normalizePath(entry))
        .filter((entry) => entry.length > 0))].sort();
}

export function formatChangedFilesForDiagnostic(changedFiles: readonly string[]): string {
    if (changedFiles.length === 0) {
        return 'none';
    }
    const displayed = changedFiles.slice(0, 8);
    const suffix = changedFiles.length > displayed.length
        ? `, ... +${changedFiles.length - displayed.length} more`
        : '';
    return `${displayed.join(', ')}${suffix}`;
}

export function formatPathForDiagnostic(value: string | null | undefined): string {
    return value ? normalizePath(value) : 'missing';
}
