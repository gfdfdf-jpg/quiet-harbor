import { createHash } from 'node:crypto';

import {
    hasLineEvidenceDisallowedCharacter,
    isStableRedactedLineEvidence,
    redactLegacyRemediationLinesForHash,
    redactPreviousReleaseSecretText,
    redactSecretText
} from '../../core/redaction';

export const REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE = 4096;

export function sha256Hex(value: Buffer | string): string {
    return createHash('sha256').update(value).digest('hex');
}

function splitLinesPreservingEndings(content: string): string[] {
    if (!content) {
        return [];
    }
    return content.match(/[^\n]*\n|[^\n]+/gu) ?? [];
}

/** The release capture's split of redacted text: CRLF, LF or CR ends a line. */
function splitReleaseLines(content: string): string[] {
    if (!content) {
        return [];
    }
    return content.match(/.*?(?:\r\n|\n|\r|$)/gu)?.filter((line) => line.length > 0) ?? [];
}

export interface BoundedLineEvidence {
    lineHashes: string[];
    redactedLines: string[];
    redactionApplied: boolean;
}

/**
 * releaseLineCount is the number of lines the release capture stored as evidence for this file, or null when
 * it stored none. Snapshot budgets are charged by it, so the files that get evidence are always among those the
 * release gave evidence to.
 */
export type BoundedLineEvidenceResult =
    | { evidence: BoundedLineEvidence; failure: null; releaseLineCount: number }
    | { evidence: null; failure: 'line_count_limit_exceeded' | 'redaction_line_mismatch'; releaseLineCount: number | null };

export function buildBoundedLineEvidence(
    content: Buffer,
    redact: (text: string) => string = (text) => redactSecretText(text, { preserveLineCount: true })
): BoundedLineEvidenceResult {
    return buildLineEvidence(content, redact, 'current');
}

/**
 * current: this release's per-line redaction. previous: the 2.0 capture before the per-line redesign, replayed only
 * to recheck a decision recorded by it. legacy: the hash-only replay of the release capture.
 */
type LineEvidenceCapture = 'current' | 'previous' | 'legacy';
// The first per-line writer stopped capturing content hashes when it ran out of lines.
export type SnapshotCapture = LineEvidenceCapture | 'per_line_before_digest';

/** The previous capture's stability proof: its whole-text redaction left the joined text and every line unchanged. */
export function isPreviousReleaseStableLineEvidence(lines: readonly string[]): boolean {
    const joined = lines.join('');
    return !hasLineEvidenceDisallowedCharacter(joined) && redactPreviousReleaseSecretText(joined) === joined
        && lines.every((line) => !hasLineEvidenceDisallowedCharacter(line) && redactPreviousReleaseSecretText(line) === line);
}

function buildLineEvidence(
    content: Buffer,
    redact: (text: string) => string,
    capture: LineEvidenceCapture
): BoundedLineEvidenceResult {
    const legacyHashOnly = capture === 'legacy';
    if (content.length === 0) {
        return { evidence: { lineHashes: [], redactedLines: [], redactionApplied: false }, failure: null, releaseLineCount: 0 };
    }
    const lineLimitExceeded: BoundedLineEvidenceResult = { evidence: null, failure: 'line_count_limit_exceeded', releaseLineCount: null };
    const lineHashes: string[] = [];
    let start = 0;
    for (let index = 0; index < content.length; index += 1) {
        if (content[index] === 0x0a) {
            if (lineHashes.length >= REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE) {
                return lineLimitExceeded;
            }
            lineHashes.push(sha256Hex(content.subarray(start, index + 1)));
            start = index + 1;
        }
    }
    if (start < content.length) {
        if (lineHashes.length >= REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE) {
            return lineLimitExceeded;
        }
        lineHashes.push(sha256Hex(content.subarray(start)));
    }
    const decoded = content.toString('utf8');
    const redacted = redact(decoded);
    const legacyLines = legacyHashOnly ? splitLinesPreservingEndings(redacted) : null;
    // Earlier captures charged lines when their redacted split agreed with the raw line hashes.
    const chargedLineCount = (legacyLines ?? splitReleaseLines(redacted)).length;
    const releaseLineCount = chargedLineCount === lineHashes.length ? lineHashes.length : null;
    const mismatch: BoundedLineEvidenceResult = { evidence: null, failure: 'redaction_line_mismatch', releaseLineCount };
    // The current redaction hides a line holding a control or separator character other than TAB, LF and CRLF (or
    // a final CR); the previous capture withheld evidence for the whole file.
    if (releaseLineCount === null || (capture === 'previous' && hasLineEvidenceDisallowedCharacter(decoded))) {
        return mismatch;
    }
    const redactedLines = legacyLines ?? splitLinesPreservingEndings(redacted);
    // A redaction that changes the line structure, or lines the redacting serializer would rewrite (they could not
    // be reloaded under their hash), leave no evidence.
    const stable = capture === 'current' ? isStableRedactedLineEvidence(redactedLines)
        : legacyHashOnly || isPreviousReleaseStableLineEvidence(redactedLines);
    if (redactedLines.length !== lineHashes.length || !stable) {
        return mismatch;
    }
    return {
        evidence: { lineHashes, redactedLines, redactionApplied: redacted !== decoded },
        failure: null,
        releaseLineCount
    };
}

/** The line evidence the given capture recorded for this content. */
export function buildCapturedLineEvidence(content: Buffer, capture: SnapshotCapture): BoundedLineEvidenceResult {
    if (capture === 'current' || capture === 'per_line_before_digest') {
        return buildBoundedLineEvidence(content);
    }
    return buildLineEvidence(content, capture === 'legacy' ? redactLegacyRemediationLinesForHash
        : (text) => redactPreviousReleaseSecretText(text, { preserveLineCount: true }), capture);
}
