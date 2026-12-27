import * as os from 'node:os';
import * as crypto from 'node:crypto';

function shortHash(value: string): string {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex').substring(0, 8);
}

/**
 * Replace a hostname with a deterministic redacted token.
 * Null/empty values pass through unchanged (they carry no sensitive signal).
 */
export function redactHostname(hostname: string | null | undefined): string | null {
    if (hostname == null) {
        return null;
    }
    const trimmed = String(hostname).trim();
    if (!trimmed) {
        return null;
    }
    return `<host-${shortHash(trimmed)}>`;
}

let cachedHomedir: string | null = null;
let cachedUsername: string | null = null;

function getHomedir(): string {
    if (cachedHomedir === null) {
        try {
            cachedHomedir = os.homedir();
        } catch {
            cachedHomedir = '';
        }
    }
    return cachedHomedir;
}

function getUsername(): string {
    if (cachedUsername === null) {
        try {
            cachedUsername = os.userInfo().username;
        } catch {
            cachedUsername = '';
        }
    }
    return cachedUsername;
}

/**
 * Redact absolute paths that may reveal user home directories or usernames.
 *
 * When `repoRoot` is supplied, paths under the repo root are relativized
 * instead of fully redacted to preserve diagnostic utility.
 */
export function redactPath(absolutePath: string, repoRoot?: string): string {
    if (!absolutePath || typeof absolutePath !== 'string') {
        return absolutePath;
    }

    const normalized = absolutePath.replace(/\\/g, '/');

    // If we have a repo root, try to relativize the path first —
    // repo-relative paths are safe to display.
    if (repoRoot) {
        const normalizedRoot = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '');
        if (normalized === normalizedRoot) {
            return '.';
        }
        const rootPrefix = normalizedRoot + '/';
        if (normalized.startsWith(rootPrefix)) {
            return normalized.slice(rootPrefix.length);
        }
        // Case-insensitive comparison for Windows
        if (normalized.toLowerCase().startsWith(rootPrefix.toLowerCase())) {
            return normalized.slice(rootPrefix.length);
        }
    }

    // Redact the user home-directory prefix if present.
    const homedir = getHomedir().replace(/\\/g, '/');
    if (homedir) {
        const homePrefix = homedir.endsWith('/') ? homedir : homedir + '/';
        if (normalized.startsWith(homePrefix) || normalized.toLowerCase().startsWith(homePrefix.toLowerCase())) {
            return `<home>/${normalized.slice(homePrefix.length)}`;
        }
        if (normalized === homedir || normalized.toLowerCase() === homedir.toLowerCase()) {
            return '<home>';
        }
    }

    // Fallback: redact any leading path segment that matches the username.
    const username = getUsername();
    if (username) {
        const escapedUsername = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const usernamePattern = new RegExp(`([/\\\\])${escapedUsername}([/\\\\]|$)`, 'gi');
        if (usernamePattern.test(normalized)) {
            return normalized.replace(usernamePattern, `$1<user>$2`);
        }
    }

    return absolutePath;
}

// For testing: reset cached values (not exported at module level).
export function _resetCachedValues(): void {
    cachedHomedir = null;
    cachedUsername = null;
}
