import { stringSha256 } from '../shared/helpers';

export function canonicalJson(value: unknown): string {
    if (value === null) return 'null';
    if (typeof value === 'string' || typeof value === 'boolean') {
        return JSON.stringify(value);
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new Error('Workspace snapshot cache binding contains a non-finite number.');
        }
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((entry) => canonicalJson(entry === undefined ? null : entry)).join(',')}]`;
    }
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        return `{${Object.keys(record)
            .filter((key) => record[key] !== undefined)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
            .join(',')}}`;
    }
    throw new Error('Workspace snapshot cache binding contains an unsupported value.');
}

export function hashCanonicalJson(value: unknown): string {
    return stringSha256(canonicalJson(value)) || '';
}

function measureJsonStringUtf8Bytes(value: string, limit: number): number | null {
    let byteLength = 2;
    for (let index = 0; index < value.length; index += 1) {
        const codeUnit = value.charCodeAt(index);
        if (codeUnit === 0x22 || codeUnit === 0x5c || codeUnit === 0x08
            || codeUnit === 0x0c || codeUnit === 0x0a || codeUnit === 0x0d || codeUnit === 0x09) {
            byteLength += 2;
        } else if (codeUnit <= 0x1f) {
            byteLength += 6;
        } else if (codeUnit <= 0x7f) {
            byteLength += 1;
        } else if (codeUnit <= 0x7ff) {
            byteLength += 2;
        } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
            const nextCodeUnit = value.charCodeAt(index + 1);
            if (nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff) {
                byteLength += 4;
                index += 1;
            } else {
                byteLength += 6;
            }
        } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
            byteLength += 6;
        } else {
            byteLength += 3;
        }
        if (byteLength > limit) return null;
    }
    return byteLength;
}

export function measureBoundedJsonUtf8Bytes(value: unknown, limit: number): number | null {
    const ancestors = new WeakSet<object>();

    const measure = (current: unknown, remaining: number, inArray: boolean): number | null => {
        if (current === null) return remaining >= 4 ? 4 : null;
        if (typeof current === 'string') return measureJsonStringUtf8Bytes(current, remaining);
        if (typeof current === 'boolean') {
            const size = current ? 4 : 5;
            return remaining >= size ? size : null;
        }
        if (typeof current === 'number') {
            const serialized = Number.isFinite(current) ? String(current) : 'null';
            return remaining >= serialized.length ? serialized.length : null;
        }
        if (typeof current === 'bigint') return null;
        if (current === undefined || typeof current === 'function' || typeof current === 'symbol') {
            return inArray && remaining >= 4 ? 4 : null;
        }
        if (!current || typeof current !== 'object' || ancestors.has(current)) return null;

        ancestors.add(current);
        let byteLength = 2;
        if (byteLength > remaining) {
            ancestors.delete(current);
            return null;
        }

        if (Array.isArray(current)) {
            for (let index = 0; index < current.length; index += 1) {
                if (index > 0) byteLength += 1;
                const entrySize = measure(current[index], remaining - byteLength, true);
                if (entrySize === null) {
                    ancestors.delete(current);
                    return null;
                }
                byteLength += entrySize;
            }
        } else {
            if (Object.getPrototypeOf(current) !== Object.prototype && Object.getPrototypeOf(current) !== null) {
                ancestors.delete(current);
                return null;
            }
            let emittedEntries = 0;
            for (const key of Object.keys(current)) {
                const entry = (current as Record<string, unknown>)[key];
                if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
                if (emittedEntries > 0) byteLength += 1;
                const keySize = measureJsonStringUtf8Bytes(key, remaining - byteLength);
                if (keySize === null) {
                    ancestors.delete(current);
                    return null;
                }
                byteLength += keySize + 1;
                const entrySize = measure(entry, remaining - byteLength, false);
                if (entrySize === null) {
                    ancestors.delete(current);
                    return null;
                }
                byteLength += entrySize;
                emittedEntries += 1;
            }
        }
        ancestors.delete(current);
        return byteLength <= remaining ? byteLength : null;
    };

    return measure(value, limit, false);
}
