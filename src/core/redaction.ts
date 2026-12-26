import { restoreNativeTaskEntryIdentityMaps } from './task-entry-json';
import * as crypto from 'node:crypto';
import { redactPreviousReleaseSecretText } from './redaction-previous-release';
import { hasLineEvidenceDisallowedCharacter, redactTextByLine } from './redaction-secret-lines';
import { isSensitiveKey } from './redaction-secret-rules';

export { _resetCachedValues, redactHostname, redactPath } from './redaction-host-details';
export { redactLegacyRemediationLinesForHash, redactPreviousReleaseSecretText } from './redaction-previous-release';
export { REDACTED_LINE_PLACEHOLDER, hasLineEvidenceDisallowedCharacter } from './redaction-secret-lines';

/**
 * Central redaction utilities for stripping secrets and sensitive host details
 * from diagnostics, artifacts, and user-facing output.
 *
 * Redaction is deterministic: the same input always produces the same redacted
 * token within a single process lifetime, enabling correlation in diagnostic
 * output without leaking real values.
 */

const SECRET_ENV_PATTERNS: RegExp[] = [
    /(?:secret|token|password|credential|api[_-]?key|auth|private[_-]?key)/i,
];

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

/** Fields that map file paths to digests (`file_hashes`, `candidate_content_sha256`, `protected_snapshot`), and a digest. */
const FILE_DIGEST_MAP_FIELD_PATTERN = /(?:^|_)(?:hashes|content_sha256|protected_snapshot)$/u;
const FILE_DIGEST_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const FILE_STAT_FIELDS = new Set(['additions', 'deletions', 'changed_lines']);

/**
 * The check for a fact Garda computed about a file, or null when the field does not map file paths to such facts. The path
 * is no secret name there: hiding the digest of `docs/authorization.md` would make the unchanged file look changed on every
 * later check. Any other value under such a path stays subject to redaction.
 */
function fileFactCheck(mapField: string | undefined): ((value: unknown) => boolean) | null {
    if (!mapField) {
        return null;
    }
    if (mapField === 'changed_file_stats') {
        return (value) => !!value && typeof value === 'object' && Object.entries(value).every(([field, count]) => (
            FILE_STAT_FIELDS.has(field) && typeof count === 'number'));
    }
    if (mapField === 'reviewed_index_modes') {
        return (value) => typeof value === 'string' && /^(?:040000|100644|100755|120000|160000)$/u.test(value);
    }
    return FILE_DIGEST_MAP_FIELD_PATTERN.test(mapField)
        ? (value) => typeof value === 'string' && FILE_DIGEST_PATTERN.test(value)
        : null;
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

    const isFileFact = fileFactCheck(keyHint);
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        result[key] = isFileFact?.(entry)
            ? structuredClone(entry)
            : redactSensitiveData(entry, key);
    }
    return result;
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
        && (redactSecretText(joined) === joined || redactPreviousReleaseSecretText(joined) === joined);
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
