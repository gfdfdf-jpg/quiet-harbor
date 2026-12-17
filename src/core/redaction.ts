import { restoreNativeTaskEntryIdentityMaps } from './task-entry-json';
import * as os from 'node:os';
import * as crypto from 'node:crypto';

/**
 * Central redaction utilities for stripping secrets and sensitive host details
 * from diagnostics, artifacts, and user-facing output.
 *
 * Redaction is deterministic: the same input always produces the same redacted
 * token within a single process lifetime, enabling correlation in diagnostic
 * output without leaking real values.
 */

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

const SECRET_ENV_PATTERNS: RegExp[] = [
    /(?:secret|token|password|credential|api[_-]?key|auth|private[_-]?key)/i,
];

const PRIVATE_KEY_BLOCK_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const AUTHORIZATION_PATTERN = /\b(Authorization\s*[:=]\s*)(Bearer|Basic)\s+([^\s"',;]+)/gi;
const URL_PASSWORD_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi;
const TOKEN_LITERAL_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,})\b/g;
const JSON_DOUBLE_QUOTED_FIELD_PATTERN = /("([^"\\]*(?:\\.[^"\\]*)*)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/g;
const JSON_SINGLE_QUOTED_FIELD_PATTERN = /('([^'\\]*(?:\\.[^'\\]*)*)'\s*:\s*')([^'\\]*(?:\\.[^'\\]*)*)(')/g;
/**
 * The JSON field patterns of the per-line redaction. A key is at most 256 characters, so a match attempt from a quote
 * inside a long string (each `\"` of an escaped JSON string) stops early and the scan stays linear. The two patterns
 * above belong to the previous release and are only replayed.
 */
const LINE_JSON_DOUBLE_QUOTED_FIELD_PATTERN = /("((?:[^"\\]|\\.){0,256})"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/g;
const LINE_JSON_SINGLE_QUOTED_FIELD_PATTERN = /('((?:[^'\\]|\\.){0,256})'\s*:\s*')([^'\\]*(?:\\.[^'\\]*)*)(')/g;
const ASSIGNMENT_QUOTED_FIELD_PATTERN = /\b([A-Z0-9_.-]*(?:SECRET|TOKEN|PASSWORD|CREDENTIAL|API[_-]?KEY|PRIVATE[_-]?KEY|AUTHORIZATION|AUTH)[A-Z0-9_.-]*)(\s*[:=]\s*)(["'])([\s\S]*?)(\3)/gi;
const ASSIGNMENT_UNQUOTED_FIELD_PATTERN = /\b([A-Z0-9_.-]*(?:SECRET|TOKEN|PASSWORD|CREDENTIAL|API[_-]?KEY|PRIVATE[_-]?KEY|AUTHORIZATION|AUTH)[A-Z0-9_.-]*)(\s*[:=]\s*)([^\s"',;]+)/gi;
const CANONICAL_REDACTED_UNQUOTED_VALUE_PATTERN = /^<redacted>(?:\\r\\n|\\r|\\n)?$/u;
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

/**
 * Redact environment variable values that look like secrets based on key name.
 * Returns a new object with sensitive values replaced by `<redacted>`.
 */
export function redactEnvObject(env: Record<string, string | undefined>): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined) {
            continue;
        }
        const isSensitive = SECRET_ENV_PATTERNS.some((p) => p.test(key));
        result[key] = isSensitive ? '<redacted>' : value;
    }
    return result;
}

function splitKeyParts(key: string): string[] {
    return key
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

/** previousRelease: the key set of the redaction before the per-line redesign (no 'passwd'). */
function isSensitiveKey(key: string, previousRelease = false): boolean {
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

function isSourceLocationAssignment(key: string, separator: string, value: string): boolean {
    return separator.trim() === ':'
        && /\.[a-z0-9]+$/iu.test(key)
        && /^\d+(?::\d+)?$/u.test(value);
}

/**
 * Redact secret-looking values from free-form text while preserving enough
 * surrounding syntax for diagnostics to remain useful.
 */
export function redactSecretText(text: string, options: { preserveLineCount?: boolean } = {}): string {
    if (!text || typeof text !== 'string') {
        return text;
    }
    return redactTextByLine(text, options.preserveLineCount === true);
}

/** Replay the pre-upgrade 2.0 line redaction when checking a recorded remediation snapshot hash. */
export function redactLegacyRemediationLinesForHash(text: string): string {
    return redactPreviousReleaseText(text, { preserveLineCount: true }, true);
}

/**
 * The whole-text redaction used before the per-line redesign. Only replays it: a decision or line evidence recorded
 * before the upgrade is checked against the text that release produced, so unchanged content is not re-reviewed.
 */
export function redactPreviousReleaseSecretText(text: string, options: { preserveLineCount?: boolean } = {}): string {
    return redactPreviousReleaseText(text, options);
}

/** Fixed placeholder for a line whose secret part cannot be told apart from the rest with confidence. */
export const REDACTED_LINE_PLACEHOLDER = '[REDACTED LINE]';

/**
 * Line evidence lines longer than one readable diff page (16 KiB) skip the redaction patterns: such a line is
 * kept as is when it holds nothing secret-like and hidden whole otherwise.
 */
const LINE_EVIDENCE_PATTERN_MAX_CHARS = 16 * 1024;
/** Superset of what any redaction rule acts on, so a line without a match is left unchanged by every rule. */
const SECRET_LIKE_TEXT_PATTERN = /secret|token|passw(?:or)?d|credential|auth|api[^a-z0-9]*key|private[^a-z0-9]*key|gh[pousr]_|github_pat_|npm_|:\/\/[^:\s/@]+:[^@\s/]+@/i;
const SENSITIVE_KEY_WORD_PATTERN = /secret|token|passw(?:or)?d|credential|auth|key/i;
const ASSIGNMENT_KEY_PATTERN = /[A-Za-z0-9_.-]+/g;
const ASSIGNMENT_SEPARATOR_PATTERN = /\s*[:=][:=>]?\s*/y;
const UNQUOTED_VALUE_PATTERN = /[^\s"',;]+/y;
const BLOCK_SCALAR_INDICATOR_PATTERN = /^[|>][0-9+-]*$/;
const AUTHORIZATION_SCHEME_PATTERN = /^(Bearer|Basic)$/i;
/**
 * A next line that starts with a value an earlier redaction wrote, ending where that redaction ended its value (the
 * previous release kept the text after it). Text glued to the marker (`<redacted>abc`) is not such a value.
 */
const REDACTED_NEXT_LINE_VALUE_PATTERN = /^\s*(?:<redacted>(?=[\s"',;]|$)|<redacted(?:-[a-z]+)+>(?!\w)|(["'])<redacted>\1)/u;
/** A JSON scalar after a quoted key keeps the JSON rule; any other unquoted value is a YAML value. */
const JSON_LITERAL_VALUE_PATTERN = /(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=[\s,}\]]|$)/y;
/** Credentials after an Authorization scheme other than Bearer or Basic; sticky, so no tail copy is made per key. */
const AUTHORIZATION_CREDENTIALS_FOLLOW_PATTERN = /\s+[^\s#]/y;
/** A line holding only an assignment separator. */
const NEXT_LINE_SEPARATOR_ONLY_PATTERN = /^\s*[:=][:=>]?\s*$/;
/** Only whitespace up to the end of the line; sticky, so no tail copy is made per key. */
const BLANK_LINE_TAIL_PATTERN = /\s*$/y;
/** Characters that end a YAML tag or anchor token. */
const YAML_PROPERTY_END_PATTERN = /[\s,[\]{}"'`;]/;
const PRIVATE_KEY_BEGIN_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PRIVATE_KEY_END_PATTERN = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const GENERAL_LINE_BREAK_PATTERN = /\r\n|[\r\n\u2028\u2029]/g;

/** A construct opened on one line whose secret continues on the next lines. */
type OpenSecretBlock =
    /** A quoted value (or a template literal holding a secret key) not closed on its line: hidden until it closes. */
    | { kind: 'quote'; quote: string }
    /** A secret key or Authorization scheme with nothing after it: the next non-blank line holds the value. */
    | { kind: 'next_line'; indent: number | null; /** A quoted key last on its line: its separator must come first. */ separatorPending?: true }
    /** A YAML block scalar or nested value: lines indented deeper than the key belong to it. */
    | { kind: 'indented'; indent: number }
    | { kind: 'private_key' };

interface LineRedaction {
    text: string;
    hide: boolean;
    open: OpenSecretBlock | null;
}

/**
 * Per-line redaction: every input line gives exactly one output line with the same line ending. A line whose secret
 * part cannot be parsed with confidence (an unclosed quoted secret, a private key block, a template literal holding
 * a secret key, the line after a secret key with no value) becomes REDACTED_LINE_PLACEHOLDER. For line evidence
 * (lineEvidence) lines split on LF only, and a line with a character line evidence refuses (other controls, a lone
 * CR, U+2028, U+2029) or a long secret-like line is hidden whole too. Every step is linear in the line length.
 */
function redactTextByLine(text: string, lineEvidence: boolean): string {
    let output = '';
    let open: OpenSecretBlock | null = null;
    let start = 0;
    while (start < text.length) {
        let end: number;
        let next: number;
        if (lineEvidence) {
            const lineFeed = text.indexOf('\n', start);
            next = lineFeed < 0 ? text.length : lineFeed + 1;
            end = lineFeed < 0 ? text.length : lineFeed;
            if (end > start && text.charCodeAt(end - 1) === 0x0d) end -= 1;
        } else {
            GENERAL_LINE_BREAK_PATTERN.lastIndex = start;
            const lineBreak = GENERAL_LINE_BREAK_PATTERN.exec(text);
            end = lineBreak ? lineBreak.index : text.length;
            next = lineBreak ? lineBreak.index + lineBreak[0].length : text.length;
        }
        const line = text.slice(start, end);
        const ending = text.slice(end, next);
        const result = redactLineInBlock(line, open, lineEvidence);
        open = result.open;
        const hide = result.hide || (lineEvidence && hasLineEvidenceDisallowedCharacter(line + ending));
        output += (hide ? REDACTED_LINE_PLACEHOLDER : result.text) + ending;
        start = next;
    }
    return output;
}

function lineIndent(line: string): number {
    let index = 0;
    while (index < line.length && (line[index] === ' ' || line[index] === '\t')) index += 1;
    return index;
}

function firstNonSpaceIndex(line: string): number {
    const match = /\S/.exec(line);
    return match ? match.index : line.length;
}

/** Index of the quote that closes a value opened before `from`; a backslash escapes one character. */
function findClosingQuote(line: string, from: number, quote: string): number {
    if (quote.length > 1) return line.indexOf(quote, from);
    for (let index = from; index < line.length; index += 1) {
        const character = line[index];
        if (character === '\\') {
            index += 1;
        } else if (character === quote) {
            return index;
        }
    }
    return -1;
}

function hiddenLine(line: string, rest: string | null, lineEvidence: boolean): LineRedaction {
    return { text: line, hide: true, open: rest === null ? null : redactLine(rest, lineEvidence).open };
}

function redactLineInBlock(line: string, open: OpenSecretBlock | null, lineEvidence: boolean): LineRedaction {
    if (open?.kind === 'private_key') {
        PRIVATE_KEY_END_PATTERN.lastIndex = 0;
        const end = PRIVATE_KEY_END_PATTERN.exec(line);
        return end ? hiddenLine(line, line.slice(end.index + end[0].length), lineEvidence) : { text: line, hide: true, open };
    }
    if (open?.kind === 'quote') {
        const close = findClosingQuote(line, 0, open.quote);
        return close < 0 ? { text: line, hide: true, open } : hiddenLine(line, line.slice(close + open.quote.length), lineEvidence);
    }
    if (open && line.trim() === '') {
        return { text: line, hide: false, open };
    }
    if (open?.kind === 'indented' && lineIndent(line) > open.indent) {
        // Everything indented deeper belongs to the block, so what the line itself opens ends inside it.
        return { text: line, hide: true, open };
    }
    if (open?.kind === 'next_line') {
        const valueStart = firstNonSpaceIndex(line);
        const quote = line[valueStart];
        // A comment line does not take the value's place: it is hidden and the value is still expected after it.
        if (line[valueStart] === '#') return { text: line, hide: true, open };
        // A quoted word last on its line is a key only when the next line starts with its separator; otherwise it was
        // a value (an array element such as `"authorization_boundary_remediation"`) and the next line is ordinary text.
        if (open.separatorPending && line[valueStart] !== ':' && line[valueStart] !== '=') return redactLine(line, lineEvidence);
        // A separator alone on its line (`"password"` / `:` / `"value"`): the value is still expected after it.
        if (NEXT_LINE_SEPARATOR_ONLY_PATTERN.test(line)) return { text: line, hide: false, open: { kind: 'next_line', indent: open.indent } };
        // Text already redacted by an earlier release (or this one) is the value itself, not a secret.
        if (!REDACTED_NEXT_LINE_VALUE_PATTERN.test(line)) {
            const continued = open.indent !== null && lineIndent(line) > open.indent
                ? { kind: 'indented' as const, indent: open.indent } : null;
            if (quote === '"' || quote === '\'' || quote === '`') {
                const opener = line.startsWith(quote.repeat(3), valueStart) ? quote.repeat(3) : quote;
                if (findClosingQuote(line, valueStart + opener.length, opener) < 0) {
                    return { text: line, hide: true, open: { kind: 'quote', quote: opener } };
                }
            }
            const inner = redactLine(line, lineEvidence).open;
            return { text: line, hide: true,
                open: inner?.kind === 'quote' || inner?.kind === 'private_key' ? inner : continued ?? inner };
        }
    }
    return redactLine(line, lineEvidence);
}

/** Replaces each private key block that ends on this line; `open` when a block begins and does not end here. */
function redactInlinePrivateKeys(line: string): { text: string; open: boolean } {
    if (!line.includes('PRIVATE KEY-----')) return { text: line, open: false };
    let output = '';
    let copied = 0;
    for (;;) {
        PRIVATE_KEY_BEGIN_PATTERN.lastIndex = copied;
        const begin = PRIVATE_KEY_BEGIN_PATTERN.exec(line);
        if (!begin) break;
        PRIVATE_KEY_END_PATTERN.lastIndex = begin.index + begin[0].length;
        const end = PRIVATE_KEY_END_PATTERN.exec(line);
        if (!end) return { text: line, open: true };
        output += `${line.slice(copied, begin.index)}<redacted-private-key>`;
        copied = end.index + end[0].length;
    }
    return { text: output + line.slice(copied), open: false };
}

function isUrlSchemeCharacter(character: string): boolean {
    return /[A-Za-z0-9+.-]/.test(character);
}

/** Linear form of the `scheme://user:password@` rule: the password is replaced, scheme and user are kept. */
function redactUrlPasswords(line: string): string {
    if (!line.includes('://')) return line;
    let output = '';
    let copied = 0;
    let from = 0;
    for (;;) {
        const marker = line.indexOf('://', from);
        if (marker < 0) break;
        from = marker + 3;
        let scheme = false;
        for (let index = marker - 1; index >= 0 && isUrlSchemeCharacter(line[index]); index -= 1) {
            if (/[A-Za-z]/.test(line[index]) && (index === 0 || !/\w/.test(line[index - 1]))) scheme = true;
        }
        if (!scheme) continue;
        let index = marker + 3;
        while (index < line.length && !/[:\s/@]/.test(line[index])) index += 1;
        if (index === marker + 3 || line[index] !== ':') continue;
        const passwordStart = index + 1;
        index = passwordStart;
        while (index < line.length && !/[@\s/]/.test(line[index])) index += 1;
        if (index === passwordStart || line[index] !== '@') continue;
        output += `${line.slice(copied, passwordStart)}<redacted>`;
        copied = index;
        from = index + 1;
    }
    return output + line.slice(copied);
}

function countUnescapedDoubleQuotes(line: string, end: number): number {
    let count = 0;
    for (let index = 0; index < end; index += 1) {
        if (line[index] === '\\') {
            index += 1;
        } else if (line[index] === '"') {
            count += 1;
        }
    }
    return count;
}

/** Index of a backtick opened and not closed on the line, or -1. */
function unclosedBacktickIndex(line: string): number {
    let count = 0;
    let last = -1;
    for (let index = 0; index < line.length; index += 1) {
        if (line[index] === '\\') {
            index += 1;
        } else if (line[index] === '`') {
            count += 1;
            last = index;
        }
    }
    return count % 2 === 1 ? last : -1;
}

interface ValueScan {
    end: number;
    replacement: string | null;
    open: OpenSecretBlock | null;
}

function isAuthorizationKey(key: string): boolean {
    return splitKeyParts(key).includes('authorization');
}

function scanSecretValue(line: string, valueStart: number, key: string, separator: string, keyStart: number): ValueScan {
    const indent = lineIndent(line);
    if (valueStart >= line.length) {
        // A YAML-like key first on its line may hold a nested block; elsewhere only the next line is the value.
        const nested = separator.includes(':') && /^\s*(?:-\s+)?["']?$/.test(line.slice(0, keyStart));
        return { end: valueStart, replacement: null, open: { kind: 'next_line', indent: nested ? indent : null } };
    }
    const first = line[valueStart];
    if (separator.includes(':') && (first === '!' || first === '&')) {
        // YAML tags and anchors come before the value, which may be empty here and follow on the next lines.
        let position = valueStart;
        while (line[position] === '!' || line[position] === '&') {
            while (position < line.length && !YAML_PROPERTY_END_PATTERN.test(line[position])) position += 1;
            if (position < line.length && !/\s/.test(line[position])) break;
            while (position < line.length && /\s/.test(line[position])) position += 1;
        }
        if (position > valueStart && (position >= line.length || /\s/.test(line[position - 1]))) {
            const value = scanSecretValue(line, position, key, separator, keyStart);
            return value.open?.kind === 'quote' ? value
                : { end: Math.max(value.end, position), replacement: '<redacted>', open: value.open };
        }
        // Properties glued to a break character: hide them and resume after them, so no later key rescans this run.
        if (position > valueStart) return { end: position, replacement: '<redacted>', open: null };
    }
    if (first === '#' && separator.includes(':') && /\s/.test(line[valueStart - 1] ?? '')) {
        // A YAML comment after the key: the value is on the next lines; the comment is hidden too.
        const nested = /^\s*(?:-\s+)?["']?$/.test(line.slice(0, keyStart));
        return { end: line.length, replacement: '<redacted>', open: { kind: 'next_line', indent: nested ? indent : null } };
    }
    if (first === '"' || first === '\'' || first === '`') {
        const quote = line.startsWith(first.repeat(3), valueStart) ? first.repeat(3) : first;
        const close = findClosingQuote(line, valueStart + quote.length, quote);
        if (close < 0) {
            // After an odd number of double quotes this one ends the string holding the key (`"TOKEN="`): the value
            // is empty. Otherwise it opens a value that continues on the next lines. Reached once per line at most:
            // no unescaped double quote follows.
            return quote === '"' && countUnescapedDoubleQuotes(line, valueStart) % 2 === 1
                ? { end: valueStart, replacement: null, open: null }
                : { end: line.length, replacement: null, open: { kind: 'quote', quote } };
        }
        const value = line.slice(valueStart + quote.length, close);
        const end = close + quote.length;
        if (value === '<redacted>' || (isAuthorizationKey(key) && AUTHORIZATION_SCHEME_PATTERN.test(value))) {
            return { end, replacement: null, open: null };
        }
        return { end, replacement: `${quote}<redacted>${quote}`, open: null };
    }
    UNQUOTED_VALUE_PATTERN.lastIndex = valueStart;
    const unquoted = UNQUOTED_VALUE_PATTERN.exec(line);
    if (!unquoted) return { end: valueStart, replacement: null, open: null };
    const value = unquoted[0];
    const end = valueStart + value.length;
    if (CANONICAL_REDACTED_UNQUOTED_VALUE_PATTERN.test(value) || isSourceLocationAssignment(key, separator, value)) {
        return { end, replacement: null, open: null };
    }
    if (isAuthorizationKey(key) && AUTHORIZATION_SCHEME_PATTERN.test(value)) {
        BLANK_LINE_TAIL_PATTERN.lastIndex = end;
        return { end, replacement: null, open: BLANK_LINE_TAIL_PATTERN.test(line) ? { kind: 'next_line', indent: null } : null };
    }
    AUTHORIZATION_CREDENTIALS_FOLLOW_PATTERN.lastIndex = end;
    if (isAuthorizationKey(key) && AUTHORIZATION_CREDENTIALS_FOLLOW_PATTERN.test(line)) {
        // Another scheme (Digest, Negotiate, AWS4-HMAC-SHA256 ...) carries its credentials in the rest of the line; a
        // secret value opened in that rest still continues on the next lines. Reached once per line: the rest is consumed.
        return { end: line.length, replacement: '<redacted>', open: scanAssignments(line.slice(end)).open };
    }
    if (separator.includes(':') && BLOCK_SCALAR_INDICATOR_PATTERN.test(value) && /^\s*(?:#.*)?$/.test(line.slice(end))) {
        return { end, replacement: null, open: { kind: 'indented', indent } };
    }
    return { end, replacement: '<redacted>', open: null };
}

/**
 * Finds every `key: value` / `key = value` on the line (key bare or quoted) and redacts the value of each secret
 * key. A non-secret key's value is scanned too, so a secret key inside it is still found. Linear: the key scan only
 * moves forward and each value is read once.
 */
function scanAssignments(line: string): { text: string; open: OpenSecretBlock | null; lastSecretKeyAt: number } {
    let output = '';
    let copied = 0;
    let lastSecretKeyAt = -1;
    let open: OpenSecretBlock | null = null;
    ASSIGNMENT_KEY_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ASSIGNMENT_KEY_PATTERN.exec(line)) !== null) {
        const key = match[0];
        let position = match.index + key.length;
        const keyQuote = line[match.index - 1];
        const quotedKey = (keyQuote === '"' || keyQuote === '\'') && line[position] === keyQuote;
        if (quotedKey) position += 1;
        ASSIGNMENT_SEPARATOR_PATTERN.lastIndex = position;
        const separator = ASSIGNMENT_SEPARATOR_PATTERN.exec(line);
        if (!separator) {
            // A quoted secret key last on its line (pretty-printed JSON): the separator and value follow on the next
            // lines, which the next-line block hides. Reached once per line at most: nothing but blanks follows.
            BLANK_LINE_TAIL_PATTERN.lastIndex = position;
            if (quotedKey && SENSITIVE_KEY_WORD_PATTERN.test(key) && isSensitiveKey(key) && BLANK_LINE_TAIL_PATTERN.test(line)) {
                lastSecretKeyAt = output.length + match.index - copied;
                open = { kind: 'next_line', indent: null, separatorPending: true };
            }
            continue;
        }
        const valueStart = position + separator[0].length;
        // After a quoted key a JSON scalar, object or array stays as written, so redacted JSON stays valid JSON; any
        // other unquoted value is a quoted-key YAML value. With nothing after the separator the value is on the next
        // line, which scanSecretValue hides.
        if (!SENSITIVE_KEY_WORD_PATTERN.test(key) || !isSensitiveKey(key)
            || (quotedKey && valueStart < line.length && isJsonStructureOrLiteral(line, valueStart))) {
            ASSIGNMENT_KEY_PATTERN.lastIndex = valueStart;
            continue;
        }
        lastSecretKeyAt = output.length + match.index - copied;
        const value = scanSecretValue(line, valueStart, key, separator[0], match.index);
        if (value.replacement !== null) {
            output += line.slice(copied, valueStart) + value.replacement;
            copied = value.end;
        }
        open = value.open;
        if (open?.kind === 'quote') break;
        ASSIGNMENT_KEY_PATTERN.lastIndex = Math.max(value.end, valueStart);
    }
    return { text: output + line.slice(copied), open, lastSecretKeyAt };
}

function isJsonStructureOrLiteral(line: string, valueStart: number): boolean {
    if (line[valueStart] === '{' || line[valueStart] === '[') return true;
    JSON_LITERAL_VALUE_PATTERN.lastIndex = valueStart;
    return JSON_LITERAL_VALUE_PATTERN.test(line);
}

function redactLine(line: string, lineEvidence: boolean): LineRedaction {
    const longLine = lineEvidence && line.length > LINE_EVIDENCE_PATTERN_MAX_CHARS;
    if (longLine && !SECRET_LIKE_TEXT_PATTERN.test(line)) {
        return { text: line, hide: false, open: null };
    }
    const privateKeys = redactInlinePrivateKeys(line);
    if (privateKeys.open) {
        return { text: line, hide: true, open: { kind: 'private_key' } };
    }
    // A long line is hidden whole: only the linear assignment scan runs, to find a block it opens.
    const patterned = longLine ? privateKeys.text : redactUrlPasswords(privateKeys.text.replace(AUTHORIZATION_PATTERN, '$1$2 <redacted>'))
        .replace(TOKEN_LITERAL_PATTERN, '<redacted-token>')
        .replace(LINE_JSON_DOUBLE_QUOTED_FIELD_PATTERN, (match, prefix: string, key: string, _value: string, suffix: string) =>
            isSensitiveKey(key) ? `${prefix}<redacted>${suffix}` : match)
        .replace(LINE_JSON_SINGLE_QUOTED_FIELD_PATTERN, (match, prefix: string, key: string, _value: string, suffix: string) =>
            isSensitiveKey(key) ? `${prefix}<redacted>${suffix}` : match);
    const scanned = scanAssignments(patterned);
    if (scanned.open?.kind === 'quote') {
        return { text: line, hide: true, open: scanned.open };
    }
    const backtick = unclosedBacktickIndex(scanned.text);
    if (backtick >= 0 && scanned.lastSecretKeyAt > backtick) {
        // A template literal holding a secret key continues on the next lines.
        return { text: line, hide: true, open: { kind: 'quote', quote: '`' } };
    }
    return { text: scanned.text, hide: longLine, open: scanned.open };
}

function redactPreviousReleaseText(text: string, options: { preserveLineCount?: boolean }, preserveAuthorizationLineCount = false): string {
    if (!text || typeof text !== 'string') {
        return text;
    }
    // Line-aligned evidence must keep one output line per input line, even when a redacted value spans lines.
    const keepLineBreaks = (match: string, replacement: string): string => {
        if (!options.preserveLineCount) return replacement;
        const missing = (match.match(/\n/g)?.length ?? 0) - (replacement.match(/\n/g)?.length ?? 0);
        return missing > 0 ? replacement + '\n'.repeat(missing) : replacement;
    };

    const withoutPrivateKeys = text.replace(PRIVATE_KEY_BLOCK_PATTERN, (match) => keepLineBreaks(match, '<redacted-private-key>'));
    const withoutAuthorization = preserveAuthorizationLineCount
        ? withoutPrivateKeys.replace(AUTHORIZATION_PATTERN, (match, prefix: string, scheme: string) =>
            keepLineBreaks(match, `${prefix}${scheme} <redacted>`))
        : withoutPrivateKeys.replace(AUTHORIZATION_PATTERN, '$1$2 <redacted>');
    return withoutAuthorization
        .replace(URL_PASSWORD_PATTERN, '$1<redacted>$3')
        .replace(TOKEN_LITERAL_PATTERN, '<redacted-token>')
        .replace(JSON_DOUBLE_QUOTED_FIELD_PATTERN, (match, prefix: string, key: string, _value: string, suffix: string) => {
            return isSensitiveKey(key, true) ? keepLineBreaks(match, `${prefix}<redacted>${suffix}`) : match;
        })
        .replace(JSON_SINGLE_QUOTED_FIELD_PATTERN, (match, prefix: string, key: string, _value: string, suffix: string) => {
            return isSensitiveKey(key, true) ? keepLineBreaks(match, `${prefix}<redacted>${suffix}`) : match;
        })
        .replace(ASSIGNMENT_QUOTED_FIELD_PATTERN, (match, key: string, separator: string, quote: string, value: string, suffix: string) => {
            if (splitKeyParts(key).includes('authorization') && /^(Bearer|Basic)$/i.test(value)) {
                return match;
            }
            return isSensitiveKey(key, true) ? keepLineBreaks(match, `${key}${separator}${quote}<redacted>${suffix}`) : match;
        })
        .replace(ASSIGNMENT_UNQUOTED_FIELD_PATTERN, (match, key: string, separator: string, value: string) => {
            if (CANONICAL_REDACTED_UNQUOTED_VALUE_PATTERN.test(value)) {
                return match;
            }
            if (splitKeyParts(key).includes('authorization') && /^(Bearer|Basic)$/i.test(value)) {
                return match;
            }
            if (isSourceLocationAssignment(key, separator, value)) {
                return match;
            }
            return isSensitiveKey(key, true) ? `${key}${separator}<redacted>` : match;
        });
}

/**
 * Redact secret-looking values from JSON-like data before it is written to
 * durable runtime artifacts.
 */
export function redactSensitiveData(value: unknown, keyHint?: string): unknown {
    if (keyHint && isSensitiveKey(keyHint)) {
        if (value == null) {
            return value;
        }
        return '<redacted>';
    }

    if (typeof value === 'string') {
        return redactSecretText(value);
    }
    if (Array.isArray(value)) {
        if (value.every((entry) => typeof entry === 'string')) {
            if (keyHint === 'redacted_lines') {
                const lines = value as string[];
                return isStableRedactedLineEvidence(lines)
                    ? [...lines]
                    : lines.map(() => '<redacted>');
            }
            const joinedRedacted = redactSecretText(value.join('\n'));
            if (value.some((entry) => /[\r\n]/u.test(entry))) {
                // Elements are multiline values, not output lines: redact them in place unless a
                // secret spans elements, which only the joined redaction can mask.
                const inPlace = (value as string[]).map((entry) => redactSecretText(entry));
                if (inPlace.join('\n') === joinedRedacted) {
                    return inPlace;
                }
            }
            return splitRedactedTextLines(joinedRedacted);
        }
        return value.map((entry) => redactSensitiveData(entry));
    }
    if (!value || typeof value !== 'object') {
        return value;
    }

    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        result[key] = redactSensitiveData(entry, key);
    }
    return result;
}

const LINE_EVIDENCE_DISALLOWED_CHARACTER_PATTERN = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]|\r(?!\n|$)|[\u2028\u2029]/u;

/**
 * Whether the text holds a character that line evidence must not store. Allowed: TAB, LF, CR before LF, and a CR
 * that ends the text. Every other C0 control, DEL, every C1 control (NEL included), U+2028 and U+2029 is refused:
 * the redaction patterns do not treat these as line ends, so a value after one could sit unredacted in a line.
 */
export function hasLineEvidenceDisallowedCharacter(text: string): boolean {
    return LINE_EVIDENCE_DISALLOWED_CHARACTER_PATTERN.test(text);
}

/**
 * Line arrays already proven stable, with a copy of the lines proven: capture proves them once and every later
 * serialization of the same unchanged array (artifact, entries hash, snapshot hash) reuses the proof.
 */
const verifiedStableLineEvidence = new WeakMap<readonly string[], readonly string[]>();

/**
 * Whether redacted line evidence is written exactly as given: redaction leaves the joined text and every line
 * unchanged, and no line holds a character line evidence must not store. Evidence capture keeps only lines that
 * pass, so its hash covers the bytes the serializer writes.
 */
export function isStableRedactedLineEvidence(lines: readonly string[]): boolean {
    const verified = verifiedStableLineEvidence.get(lines);
    if (verified && verified.length === lines.length && verified.every((line, index) => line === lines[index])) {
        return true;
    }
    const joined = lines.join('');
    // Every line must be stable under the current rules. Across lines, evidence captured before the per-line
    // redesign was proven stable by that release's whole-text redaction; it stays written as captured.
    const stable = !hasLineEvidenceDisallowedCharacter(joined)
        && lines.every((line) => !hasLineEvidenceDisallowedCharacter(line) && redactSecretText(line) === line)
        && (redactSecretText(joined) === joined || redactPreviousReleaseText(joined, {}) === joined);
    if (stable) {
        verifiedStableLineEvidence.set(lines, [...lines]);
    }
    return stable;
}

export function serializeRedactedJson(value: unknown, indent = 2): string {
    return `${JSON.stringify(restoreNativeTaskEntryIdentityMaps(value, redactSensitiveData(value)), null, indent)}\n`;
}

export function sha256RedactedJsonPayload(value: unknown): string {
    return crypto.createHash('sha256')
        .update(serializeRedactedJson(value))
        .digest('hex');
}

function splitRedactedTextLines(text: string): string[] {
    const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    while (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
    }
    return lines;
}

/**
 * Scrub a free-form diagnostic string of hostnames, home-directory paths,
 * and usernames. Best-effort: applies known-value replacement only.
 */
export function redactDiagnosticText(text: string, repoRoot?: string): string {
    if (!text || typeof text !== 'string') {
        return text;
    }

    let result = redactSecretText(text);

    // Replace the real hostname with a redacted token.
    let currentHostname: string;
    try {
        currentHostname = os.hostname();
    } catch {
        currentHostname = '';
    }
    if (currentHostname) {
        const hostToken = redactHostname(currentHostname)!;
        result = replaceAll(result, currentHostname, hostToken);
    }

    // Replace home-directory prefix.
    const homedir = getHomedir();
    if (homedir) {
        const forwardSlash = homedir.replace(/\\/g, '/');
        const backSlash = homedir.replace(/\//g, '\\');
        result = replaceAllAtPathBoundary(result, forwardSlash, '<home>');
        if (backSlash !== forwardSlash) {
            result = replaceAllAtPathBoundary(result, backSlash, '<home>');
        }
    }

    // Replace bare username occurrences that form a path segment.
    const username = getUsername();
    if (username && username.length >= 2) {
        const escapedUsername = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const segmentPattern = new RegExp(`([/\\\\])${escapedUsername}([/\\\\])`, 'gi');
        result = result.replace(segmentPattern, '$1<user>$2');
    }

    // Redact paths relative to repo root last so earlier replacements take effect first.
    if (repoRoot) {
        const normalizedRoot = repoRoot.replace(/\\/g, '/');
        const backSlashRoot = repoRoot.replace(/\//g, '\\');
        if (normalizedRoot.length > 3) {
            result = replaceAll(result, normalizedRoot, '<repo>');
        }
        if (backSlashRoot !== normalizedRoot && backSlashRoot.length > 3) {
            result = replaceAll(result, backSlashRoot, '<repo>');
        }
    }

    return result;
}

export interface RedactionContext {
    readonly repoRoot: string | undefined;
    redactHostname(hostname: string | null | undefined): string | null;
    redactPath(absolutePath: string): string;
    redactDiagnosticText(text: string): string;
}

/**
 * Build a reusable redaction context scoped to a repository root.
 */
export function createRedactionContext(repoRoot?: string): RedactionContext {
    return {
        repoRoot,
        redactHostname(hostname: string | null | undefined): string | null {
            return redactHostname(hostname);
        },
        redactPath(absolutePath: string): string {
            return redactPath(absolutePath, repoRoot);
        },
        redactDiagnosticText(text: string): string {
            return redactDiagnosticText(text, repoRoot);
        },
    };
}

function replaceAll(source: string, search: string, replacement: string): string {
    if (!search) {
        return source;
    }
    // Case-insensitive replacement for path segments that may differ in casing.
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return source.replace(new RegExp(escaped, 'gi'), replacement);
}

// Like replaceAll, but skips matches that continue a path segment (`/home/dev` must not
// rewrite `/home/dev2/...`).
function replaceAllAtPathBoundary(source: string, search: string, replacement: string): string {
    if (!search) {
        return source;
    }
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return source.replace(new RegExp(`${escaped}(?![\\p{L}\\p{N}_-])`, 'giu'), () => replacement);
}

// For testing: reset cached values (not exported at module level).
export function _resetCachedValues(): void {
    cachedHomedir = null;
    cachedUsername = null;
}
