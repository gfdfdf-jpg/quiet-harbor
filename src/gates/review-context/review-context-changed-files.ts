import * as path from 'node:path';
import { normalizePath } from '../shared/helpers';

export function readReviewContextChangedFiles(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.map((entry) => {
        const normalized = normalizeReviewContextChangedFilePath(entry);
        if (!normalized) {
            throw new Error(`Preflight changed_files contains an unsafe path for reviewer diff collection: ${String(entry || '')}`);
        }
        return normalized;
    });
}

function normalizeReviewContextChangedFilePath(value: unknown): string | null {
    const raw = String(value || '').trim();
    if (!raw) {
        return null;
    }
    if (/[\u0000-\u001f\u007f]/.test(raw)) {
        return null;
    }
    const slashPath = raw.replace(/\\/g, '/');
    if (
        slashPath.startsWith('/')
        || /^[A-Za-z]:\//.test(slashPath)
        || slashPath === '.'
        || slashPath === '..'
        || slashPath.startsWith('../')
        || slashPath.endsWith('/..')
        || slashPath.includes('/../')
        || slashPath.startsWith(':')
    ) {
        return null;
    }
    const normalized = normalizePath(slashPath);
    if (
        !normalized
        || normalized === '.'
        || normalized === '..'
        || normalized.startsWith('../')
        || normalized.endsWith('/..')
        || normalized.includes('/../')
        || normalized.startsWith(':')
        || path.isAbsolute(normalized)
    ) {
        return null;
    }
    return normalized;
}
