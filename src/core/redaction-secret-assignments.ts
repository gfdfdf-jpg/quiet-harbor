import {
    AUTHORIZATION_SCHEME_PATTERN,
    CANONICAL_REDACTED_UNQUOTED_VALUE_PATTERN,
    isAuthorizationKey,
    isSensitiveKey,
    isSourceLocationAssignment
} from './redaction-secret-rules';

const SENSITIVE_KEY_WORD_PATTERN = /secret|token|passw(?:or)?d|credential|auth|key/i;
const ASSIGNMENT_KEY_PATTERN = /[A-Za-z0-9_.-]+/g;
const ASSIGNMENT_SEPARATOR_PATTERN = /\s*[:=][:=>]?\s*/y;
const UNQUOTED_VALUE_PATTERN = /[^\s"',;]+/y;
const BLOCK_SCALAR_INDICATOR_PATTERN = /^[|>][0-9+-]*$/;
/** A JSON scalar after a quoted key keeps the JSON rule; any other unquoted value is a YAML value. */
const JSON_LITERAL_VALUE_PATTERN = /(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=[\s,}\]]|$)/y;
/** Credentials after an Authorization scheme other than Bearer or Basic; sticky, so no tail copy is made per key. */
const AUTHORIZATION_CREDENTIALS_FOLLOW_PATTERN = /\s+[^\s#]/y;
/** Only whitespace up to the end of the line; sticky, so no tail copy is made per key. */
const BLANK_LINE_TAIL_PATTERN = /\s*$/y;
/** Characters that end a YAML tag or anchor token. */
const YAML_PROPERTY_END_PATTERN = /[\s,[\]{}"'`;]/;

/** A construct opened on one line whose secret continues on the next lines. */
export type OpenSecretBlock =
    /** A quoted value (or a template literal holding a secret key) not closed on its line: hidden until it closes. */
    | { kind: 'quote'; quote: string }
    /** A secret key or Authorization scheme with nothing after it: the next non-blank line holds the value. */
    | { kind: 'next_line'; indent: number | null; /** A quoted key last on its line: its separator must come first. */ separatorPending?: true }
    /** A YAML block scalar or nested value: lines indented deeper than the key belong to it. */
    | { kind: 'indented'; indent: number }
    | { kind: 'private_key' };

export function lineIndent(line: string): number {
    let index = 0;
    while (index < line.length && (line[index] === ' ' || line[index] === '\t')) index += 1;
    return index;
}

/** Index of the quote that closes a value opened before `from`; a backslash escapes one character. */
export function findClosingQuote(line: string, from: number, quote: string): number {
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

interface ValueScan {
    end: number;
    replacement: string | null;
    open: OpenSecretBlock | null;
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
export function scanAssignments(line: string): { text: string; open: OpenSecretBlock | null; lastSecretKeyAt: number } {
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
