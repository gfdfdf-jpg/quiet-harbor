import {
    findClosingQuote,
    lineIndent,
    scanAssignments,
    type OpenSecretBlock
} from './redaction-secret-assignments';
import { AUTHORIZATION_PATTERN, TOKEN_LITERAL_PATTERN, isSensitiveKey } from './redaction-secret-rules';

/**
 * The JSON field patterns of the per-line redaction. A key is at most 256 characters, so a match attempt from a quote
 * inside a long string (each `\"` of an escaped JSON string) stops early and the scan stays linear.
 */
const LINE_JSON_DOUBLE_QUOTED_FIELD_PATTERN = /("((?:[^"\\]|\\.){0,256})"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/g;
const LINE_JSON_SINGLE_QUOTED_FIELD_PATTERN = /('((?:[^'\\]|\\.){0,256})'\s*:\s*')([^'\\]*(?:\\.[^'\\]*)*)(')/g;
/** A map of file paths to digests in indented JSON text: the line that opens it and an entry of a path without a colon and a digest. */
const FILE_DIGEST_MAP_OPEN_LINE_PATTERN = /^\s*"(?:\w*_)?(?:hashes|content_sha256|protected_snapshot)": \{$/u;
const FILE_DIGEST_ENTRY_LINE_PATTERN = /^\s*"[^"\\:]+": (?:"(?:[0-9a-f]{40}|[0-9a-f]{64})"|null),?$/u;

/** Fixed placeholder for a line whose secret part cannot be told apart from the rest with confidence. */
export const REDACTED_LINE_PLACEHOLDER = '[REDACTED LINE]';

/**
 * Line evidence lines longer than one readable diff page (16 KiB) skip the redaction patterns: such a line is
 * kept as is when it holds nothing secret-like and hidden whole otherwise.
 */
const LINE_EVIDENCE_PATTERN_MAX_CHARS = 16 * 1024;
/** Superset of what any redaction rule acts on, so a line without a match is left unchanged by every rule. */
const SECRET_LIKE_TEXT_PATTERN = /secret|token|passw(?:or)?d|credential|auth|api[^a-z0-9]*key|private[^a-z0-9]*key|gh[pousr]_|github_pat_|npm_|:\/\/[^:\s/@]+:[^@\s/]+@/i;
/**
 * A next line that starts with a value an earlier redaction wrote, ending where that redaction ended its value (the
 * previous release kept the text after it). Text glued to the marker (`<redacted>abc`) is not such a value.
 */
const REDACTED_NEXT_LINE_VALUE_PATTERN = /^\s*(?:<redacted>(?=[\s"',;]|$)|<redacted(?:-[a-z]+)+>(?!\w)|(["'])<redacted>\1)/u;
/** A line holding only an assignment separator. */
const NEXT_LINE_SEPARATOR_ONLY_PATTERN = /^\s*[:=][:=>]?\s*$/;
const PRIVATE_KEY_BEGIN_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PRIVATE_KEY_END_PATTERN = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const GENERAL_LINE_BREAK_PATTERN = /\r\n|[\r\n\u2028\u2029]/g;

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
export function redactTextByLine(text: string, lineEvidence: boolean): string {
    let output = '';
    let open: OpenSecretBlock | null = null;
    let inDigestMap = false;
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
        inDigestMap = !lineEvidence && open === null
            && (inDigestMap && FILE_DIGEST_ENTRY_LINE_PATTERN.test(line) || FILE_DIGEST_MAP_OPEN_LINE_PATTERN.test(line));
        if (inDigestMap) {
            output += line + ending;
            start = next;
            continue;
        }
        const result = redactLineInBlock(line, open, lineEvidence);
        open = result.open;
        const hide = result.hide || (lineEvidence && hasLineEvidenceDisallowedCharacter(line + ending));
        output += (hide ? REDACTED_LINE_PLACEHOLDER : result.text) + ending;
        start = next;
    }
    return output;
}

function firstNonSpaceIndex(line: string): number {
    const match = /\S/.exec(line);
    return match ? match.index : line.length;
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

const LINE_EVIDENCE_DISALLOWED_CHARACTER_PATTERN = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]|\r(?!\n|$)|[\u2028\u2029]/u;

/**
 * Whether the text holds a character that line evidence must not store. Allowed: TAB, LF, CR before LF, and a CR
 * that ends the text. Every other C0 control, DEL, every C1 control (NEL included), U+2028 and U+2029 is refused:
 * the redaction patterns do not treat these as line ends, so a value after one could sit unredacted in a line.
 */
export function hasLineEvidenceDisallowedCharacter(text: string): boolean {
    return LINE_EVIDENCE_DISALLOWED_CHARACTER_PATTERN.test(text);
}
