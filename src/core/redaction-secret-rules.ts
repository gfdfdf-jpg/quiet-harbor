/** The secret rules shared by the per-line redaction and the replay of the previous release. */

export const AUTHORIZATION_PATTERN = /\b(Authorization\s*[:=]\s*)(Bearer|Basic)\s+([^\s"',;]+)/gi;
export const TOKEN_LITERAL_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,})\b/g;
export const CANONICAL_REDACTED_UNQUOTED_VALUE_PATTERN = /^<redacted>(?:\\r\\n|\\r|\\n)?$/u;
export const AUTHORIZATION_SCHEME_PATTERN = /^(Bearer|Basic)$/i;
const TOKEN_TELEMETRY_KEY_PARTS = new Set([
    'token',
    'tokens',
    'economy',
    'count',
    'estimate',
    'estimates',
    'estimated',
    'estimator',
    'saved',
    'saving',
    'savings',
    'raw',
    'filtered',
    'legacy',
    'active',
    'enabled',
    'budget',
    'total',
    'output',
    'usage',
    'forecast',
    'depth',
    'for',
    'chars',
    'per',
    '4',
    'verdict'
]);
const TOKEN_SECRET_CONTEXT_PARTS = new Set(['api', 'access', 'refresh', 'id', 'session', 'auth', 'bearer', 'secret', 'private', 'credential', 'credentials']);

function splitKeyParts(key: string): string[] {
    return key
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

/** previousRelease: the key set of the redaction before the per-line redesign (no 'passwd'). */
export function isSensitiveKey(key: string, previousRelease = false): boolean {
    const parts = splitKeyParts(key);
    if (parts.length === 0) {
        return false;
    }
    if (parts.some((part) => part === 'secret' || part === 'password' || part === 'credential' || part === 'credentials'
        || (part === 'passwd' && !previousRelease))) {
        return true;
    }
    if (parts.some((part) => part === 'authorization' || part === 'auth')) {
        return true;
    }
    for (let index = 0; index < parts.length - 1; index += 1) {
        if ((parts[index] === 'api' || parts[index] === 'private') && parts[index + 1] === 'key') {
            return true;
        }
    }

    const hasTokenPart = parts.some((part) => part === 'token' || part === 'tokens');
    if (!hasTokenPart) {
        return false;
    }
    if (parts.length === 1) {
        return true;
    }
    if (parts.some((part) => TOKEN_SECRET_CONTEXT_PARTS.has(part))) {
        return true;
    }
    if (parts.every((part) => TOKEN_TELEMETRY_KEY_PARTS.has(part))) {
        return false;
    }
    return true;
}

export function isAuthorizationKey(key: string): boolean {
    return splitKeyParts(key).includes('authorization');
}

export function isSourceLocationAssignment(key: string, separator: string, value: string): boolean {
    return separator.trim() === ':'
        && /\.[a-z0-9]+$/iu.test(key)
        && /^\d+(?::\d+)?$/u.test(value);
}
