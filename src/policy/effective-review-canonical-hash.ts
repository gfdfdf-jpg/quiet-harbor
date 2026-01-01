import { createHash } from 'node:crypto';

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(canonicalize);
    }
    if (value && typeof value === 'object') {
        const source = value as Record<string, unknown>;
        return Object.keys(source).sort().reduce<Record<string, unknown>>((result, key) => {
            result[key] = canonicalize(source[key]);
            return result;
        }, {});
    }
    return value;
}

/** Hashes JSON data independently of object key order. */
export function sha256CanonicalJson(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(canonicalize(value)), 'utf8').digest('hex');
}
