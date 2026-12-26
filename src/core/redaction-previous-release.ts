import {
    AUTHORIZATION_PATTERN,
    AUTHORIZATION_SCHEME_PATTERN,
    CANONICAL_REDACTED_UNQUOTED_VALUE_PATTERN,
    TOKEN_LITERAL_PATTERN,
    isAuthorizationKey,
    isSensitiveKey,
    isSourceLocationAssignment
} from './redaction-secret-rules';

const PRIVATE_KEY_BLOCK_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_PASSWORD_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi;
const JSON_DOUBLE_QUOTED_FIELD_PATTERN = /("([^"\\]*(?:\\.[^"\\]*)*)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/g;
const JSON_SINGLE_QUOTED_FIELD_PATTERN = /('([^'\\]*(?:\\.[^'\\]*)*)'\s*:\s*')([^'\\]*(?:\\.[^'\\]*)*)(')/g;
const ASSIGNMENT_QUOTED_FIELD_PATTERN = /\b([A-Z0-9_.-]*(?:SECRET|TOKEN|PASSWORD|CREDENTIAL|API[_-]?KEY|PRIVATE[_-]?KEY|AUTHORIZATION|AUTH)[A-Z0-9_.-]*)(\s*[:=]\s*)(["'])([\s\S]*?)(\3)/gi;
const ASSIGNMENT_UNQUOTED_FIELD_PATTERN = /\b([A-Z0-9_.-]*(?:SECRET|TOKEN|PASSWORD|CREDENTIAL|API[_-]?KEY|PRIVATE[_-]?KEY|AUTHORIZATION|AUTH)[A-Z0-9_.-]*)(\s*[:=]\s*)([^\s"',;]+)/gi;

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
            if (isAuthorizationKey(key) && AUTHORIZATION_SCHEME_PATTERN.test(value)) {
                return match;
            }
            return isSensitiveKey(key, true) ? keepLineBreaks(match, `${key}${separator}${quote}<redacted>${suffix}`) : match;
        })
        .replace(ASSIGNMENT_UNQUOTED_FIELD_PATTERN, (match, key: string, separator: string, value: string) => {
            if (CANONICAL_REDACTED_UNQUOTED_VALUE_PATTERN.test(value)) {
                return match;
            }
            if (isAuthorizationKey(key) && AUTHORIZATION_SCHEME_PATTERN.test(value)) {
                return match;
            }
            if (isSourceLocationAssignment(key, separator, value)) {
                return match;
            }
            return isSensitiveKey(key, true) ? `${key}${separator}<redacted>` : match;
        });
}
