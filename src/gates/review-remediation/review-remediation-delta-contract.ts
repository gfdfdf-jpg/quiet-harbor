import { countNextStepWork } from '../../core/next-step-measurement';

import {
    hasLineEvidenceDisallowedCharacter,
    redactPreviousReleaseSecretText,
    redactSecretText,
    redactSensitiveData,
    sha256RedactedJsonPayload
} from '../../core/redaction';
import { normalizePath } from '../shared/helpers';
import {
    buildDeltaEntry,
    REVIEW_REMEDIATION_DELTA_MAX_TEXT_BYTES,
    type ReviewRemediationDeltaBaseEntry
} from './review-remediation-delta-entry';
import {
    isPreviousReleaseStableLineEvidence,
    REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE,
    sha256Hex,
    type SnapshotCapture
} from './review-remediation-line-evidence';

export {
    REVIEW_REMEDIATION_DELTA_MAX_TEXT_BYTES,
    type ReviewRemediationDeltaBaseEntry,
    type ReviewRemediationDeltaPathStatus,
    type ReviewRemediationLineAnalysis
} from './review-remediation-delta-entry';
export {
    buildBoundedLineEvidence,
    REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE,
    type BoundedLineEvidence,
    type BoundedLineEvidenceResult
} from './review-remediation-line-evidence';

export const REVIEW_REMEDIATION_DELTA_BASE_SCHEMA_VERSION = 2;
export const REVIEW_REMEDIATION_DELTA_LINE_EVIDENCE_VERSION = 2;
export const REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_LINES = 16384;
export const REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_BYTES = 4 * REVIEW_REMEDIATION_DELTA_MAX_TEXT_BYTES;
export const REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES = 512;

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export interface ReviewRemediationDeltaBase {
    schema_version: typeof REVIEW_REMEDIATION_DELTA_BASE_SCHEMA_VERSION;
    task_id: string;
    review_type: string;
    review_tree_state_sha256: string;
    changed_files: string[];
    changed_files_sha256: string;
    entries: ReviewRemediationDeltaBaseEntry[];
    entries_sha256: string;
    /** Absent on older bases. When present, the snapshot hash binds the version. */
    line_evidence_version?: typeof REVIEW_REMEDIATION_DELTA_LINE_EVIDENCE_VERSION;
    snapshot_sha256: string;
}

function normalizeChangedFiles(files: readonly string[]): string[] {
    return [...new Set(files.map((file) => normalizePath(file)).filter(Boolean))].sort();
}

interface DeltaSnapshotOptions {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewTreeStateSha256: string;
    changedFiles: readonly string[];
    deferSnapshotPath?: (filePath: string) => boolean;
}

function captureDeltaSnapshot(options: DeltaSnapshotOptions, capture: SnapshotCapture) {
    if (options.changedFiles.length > REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES) {
        throw new Error(
            `Review remediation delta snapshot accepts at most ${REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES} changed files.`
        );
    }
    const changedFiles = normalizeChangedFiles(options.changedFiles);
    let remainingSnapshotLines = REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_LINES;
    let remainingSnapshotBytes = REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_BYTES;
    let remainingRedactedBytes = REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_BYTES;
    const snapshotOrder = options.deferSnapshotPath
        ? [...changedFiles.filter((file) => !options.deferSnapshotPath!(file)), ...changedFiles.filter(options.deferSnapshotPath)]
        : changedFiles;
    const entries = snapshotOrder.map((file) => {
        const built = buildDeltaEntry(options.repoRoot, file, remainingSnapshotLines, remainingSnapshotBytes,
            remainingRedactedBytes, capture);
        const entry = built.entry;
        // Lines are charged as the release capture charged them, even for a file whose evidence is now withheld,
        // so withholding evidence never frees budget for a file the release gave none.
        remainingSnapshotLines -= built.charged_lines ?? 0;
        remainingSnapshotBytes -= built.bytes_read;
        remainingRedactedBytes -= built.redacted_bytes ?? 0;
        if (built.exhausts_line_budget) {
            remainingSnapshotLines = 0;
        }
        return entry;
    }).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    return {
        schema_version: REVIEW_REMEDIATION_DELTA_BASE_SCHEMA_VERSION,
        task_id: String(options.taskId || '').trim(),
        review_type: String(options.reviewType || '').trim().toLowerCase(),
        review_tree_state_sha256: String(options.reviewTreeStateSha256 || '').trim().toLowerCase(),
        changed_files: changedFiles,
        changed_files_sha256: sha256Hex(changedFiles.join('\n')),
        entries
    } as const;
}

export function buildReviewRemediationDeltaBase(options: DeltaSnapshotOptions): ReviewRemediationDeltaBase {
    return bindDeltaSnapshot(captureDeltaSnapshot(options, 'current'));
}

function bindDeltaSnapshot(snapshot: ReturnType<typeof captureDeltaSnapshot>): ReviewRemediationDeltaBase {
    const base = {
        ...snapshot,
        entries_sha256: sha256RedactedJsonPayload(snapshot.entries),
        line_evidence_version: REVIEW_REMEDIATION_DELTA_LINE_EVIDENCE_VERSION
    } as const;
    return {
        ...base,
        snapshot_sha256: sha256RedactedJsonPayload(base)
    };
}

/** The snapshot hash an earlier serializer wrote: keepLines is its test for writing redacted_lines as captured. */
function sha256EarlierSnapshot(
    snapshot: ReturnType<typeof captureDeltaSnapshot>,
    keepLines: (lines: readonly string[]) => boolean,
    lineEvidenceVersion: typeof REVIEW_REMEDIATION_DELTA_LINE_EVIDENCE_VERSION | undefined
): string {
    const redactedEntries = snapshot.entries.map(entry => {
        const redacted = redactSensitiveData({ ...entry, redacted_lines: null }) as Record<string, unknown>;
        const lines = entry.redacted_lines;
        if (lines !== null) {
            redacted.redacted_lines = keepLines(lines) ? lines : lines.map(() => '<redacted>');
        }
        return redacted;
    });
    const payload = redactSensitiveData({ ...snapshot, entries: null,
        entries_sha256: sha256Hex(`${JSON.stringify(redactedEntries, null, 2)}\n`),
        ...(lineEvidenceVersion === undefined ? {} : { line_evidence_version: lineEvidenceVersion }) }) as Record<string, unknown>;
    payload.entries = redactedEntries;
    return sha256Hex(`${JSON.stringify(payload, null, 2)}\n`);
}

/** Compare a recorded 2.0 snapshot without exposing its historical line evidence to callers. */
export function matchesLegacyReviewRemediationSnapshot(options: DeltaSnapshotOptions, recordedSha256: string): boolean {
    // The old serializer used text stability alone for this field.
    return sha256EarlierSnapshot(captureDeltaSnapshot(options, 'legacy'), (lines) => {
        const joined = lines.join('');
        return redactPreviousReleaseSecretText(joined) === joined && lines.every(line => redactPreviousReleaseSecretText(line) === line);
    }, undefined) === recordedSha256;
}

/** Reproduce earlier versioned writers only when rechecking an authenticated decision. */
export function matchesPreviousRedactionReviewRemediationSnapshot(options: DeltaSnapshotOptions, recordedSha256: string): boolean {
    const perLine = captureDeltaSnapshot(options, 'per_line_before_digest');
    if (perLine.entries.some(entry => entry.status === 'unreviewable' && entry.line_analysis === 'snapshot_line_budget_exceeded')
        && bindDeltaSnapshot(perLine).snapshot_sha256 === recordedSha256) return true;
    return sha256EarlierSnapshot(captureDeltaSnapshot(options, 'previous'), isPreviousReleaseStableLineEvidence,
        REVIEW_REMEDIATION_DELTA_LINE_EVIDENCE_VERSION) === recordedSha256;
}

/**
 * Whether a delta base carries aligned line evidence. Only deciding a new DELTA (the classifier) requires it; a DELTA
 * decided, built, launched or finished before the update completes as the earlier release would have completed it.
 */
export function hasAlignedLineEvidence(base: { line_evidence_version?: unknown }): boolean {
    return base.line_evidence_version === REVIEW_REMEDIATION_DELTA_LINE_EVIDENCE_VERSION;
}

interface DeltaBaseExpectation {
    taskId?: string;
    reviewType?: string;
    reviewTreeStateSha256?: string;
}

function collectDeltaBaseIdentityViolations(
    base: Partial<ReviewRemediationDeltaBase>,
    expected: DeltaBaseExpectation,
    violations: string[]
): void {
    if (base.schema_version !== REVIEW_REMEDIATION_DELTA_BASE_SCHEMA_VERSION) {
        violations.push(`delta_base.schema_version must be ${REVIEW_REMEDIATION_DELTA_BASE_SCHEMA_VERSION}.`);
    }
    if (base.line_evidence_version !== undefined && !hasAlignedLineEvidence(base)) {
        violations.push(`delta_base.line_evidence_version must be ${REVIEW_REMEDIATION_DELTA_LINE_EVIDENCE_VERSION} when present.`);
    }
    if (!String(base.task_id || '').trim()) {
        violations.push('delta_base.task_id is required.');
    } else if (expected.taskId && base.task_id !== expected.taskId) {
        violations.push(`delta_base.task_id mismatch: expected ${expected.taskId}, found ${base.task_id}.`);
    }
    if (!String(base.review_type || '').trim()) {
        violations.push('delta_base.review_type is required.');
    } else if (expected.reviewType && base.review_type !== expected.reviewType) {
        violations.push(`delta_base.review_type mismatch: expected ${expected.reviewType}, found ${base.review_type}.`);
    }
    const treeHash = String(base.review_tree_state_sha256 || '').trim().toLowerCase();
    if (!SHA256_PATTERN.test(treeHash)) {
        violations.push('delta_base.review_tree_state_sha256 must be a SHA-256 hash.');
    } else if (expected.reviewTreeStateSha256 && treeHash !== expected.reviewTreeStateSha256) {
        violations.push('delta_base.review_tree_state_sha256 does not match the remediation baseline tree binding.');
    }
}

function collectEntryMetadataViolations(
    entry: Partial<ReviewRemediationDeltaBaseEntry>,
    normalizedPath: string,
    subject: string,
    violations: string[]
): void {
    if (!normalizedPath || normalizedPath !== entry.path) {
        violations.push(`${subject}.path must be a normalized relative path.`);
    }
    if (!['text', 'binary', 'missing', 'symbolic_link', 'unreviewable'].includes(String(entry.status))) {
        violations.push(`${subject}.status is invalid.`);
    }
    if (entry.mode !== null && (!Number.isInteger(entry.mode) || (entry.mode as number) < 0)) {
        violations.push(`${subject}.mode must be null or a non-negative integer.`);
    }
    if (![
        'available',
        'not_text',
        'unreviewable',
        'content_size_limit_exceeded',
        'line_count_limit_exceeded',
        'redaction_line_mismatch',
        'snapshot_line_budget_exceeded',
        'snapshot_byte_budget_exceeded',
        'snapshot_file_budget_exceeded'
    ].includes(String(entry.line_analysis))) {
        violations.push(`${subject}.line_analysis is invalid.`);
    }
    if (entry.content_sha256 !== null && !SHA256_PATTERN.test(String(entry.content_sha256 || ''))) {
        violations.push(`${subject}.content_sha256 must be null or a SHA-256 hash.`);
    }
    if (entry.link_sha256 !== null && !SHA256_PATTERN.test(String(entry.link_sha256 || ''))) {
        violations.push(`${subject}.link_sha256 must be null or a SHA-256 hash.`);
    } else if (entry.status === 'symbolic_link' && entry.link_sha256 === null) {
        violations.push(`${subject}.link_sha256 is required for symbolic links.`);
    }
    if (typeof entry.redaction_applied !== 'boolean') {
        violations.push(`${subject}.redaction_applied must be boolean.`);
    }
}

function getLineHashLimitViolation(lineHashes: unknown, precedingLineHashes: number, subject: string): string | null {
    if (!Array.isArray(lineHashes)) {
        return null;
    }
    if (lineHashes.length > REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE) {
        return `${subject}.line_hashes must contain at most ${REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE} hashes.`;
    }
    return precedingLineHashes + lineHashes.length > REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_LINES
        ? `delta_base line_hashes must contain at most ${REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_LINES} hashes in aggregate.`
        : null;
}

function collectWithheldLineViolations(
    entry: Partial<ReviewRemediationDeltaBaseEntry>,
    subject: string,
    violations: string[]
): void {
    if (entry.line_count !== null) {
        violations.push(`${subject}.line_count must be null when line_hashes are unavailable.`);
    } else if (entry.line_analysis === 'available') {
        violations.push(`${subject}.line_analysis cannot be available when line_hashes are unavailable.`);
    } else if (entry.redacted_lines !== null || entry.redacted_lines_sha256 !== null || entry.redaction_applied === true) {
        violations.push(`${subject} must not retain readable text when line evidence is unavailable.`);
    }
}

/** Checks the retained line hashes and readable lines, and returns the readable bytes they add to the snapshot. */
function collectRetainedLineViolations(
    entry: Partial<ReviewRemediationDeltaBaseEntry>,
    subject: string,
    violations: string[]
): number {
    if (!Array.isArray(entry.line_hashes) || entry.line_hashes.some((hash) => !SHA256_PATTERN.test(hash))) {
        violations.push(`${subject}.line_hashes must contain only SHA-256 hashes.`);
    } else if (entry.line_count !== entry.line_hashes.length) {
        violations.push(`${subject}.line_count does not match line_hashes.`);
    } else if (entry.line_analysis !== 'available') {
        violations.push(`${subject}.line_analysis must be available when line_hashes are present.`);
    }
    if (!Array.isArray(entry.redacted_lines)) {
        violations.push(`${subject}.redacted_lines must accompany line_hashes.`);
        return 0;
    }
    const redactedText = entry.redacted_lines.join('');
    if (!Array.isArray(entry.line_hashes) || entry.redacted_lines.length !== entry.line_hashes.length) {
        violations.push(`${subject}.redacted_lines must match line_hashes length.`);
    }
    if (entry.redacted_lines.some((line) => typeof line !== 'string')) {
        violations.push(`${subject}.redacted_lines must contain only strings.`);
    } else if (entry.redacted_lines.some((line) => redactSecretText(line) !== line)) {
        violations.push(`${subject}.redacted_lines contains unredacted secret-like text.`);
    } else if (hasLineEvidenceDisallowedCharacter(redactedText)
        || entry.redacted_lines.some((line) => hasLineEvidenceDisallowedCharacter(line))) {
        violations.push(`${subject}.redacted_lines contains a control or line separator character outside the line evidence allowlist.`);
    }
    if (entry.redacted_lines_sha256 !== sha256Hex(redactedText)) {
        violations.push(`${subject}.redacted_lines_sha256 does not match redacted_lines.`);
    }
    return Buffer.byteLength(redactedText, 'utf8');
}

function collectDeltaBaseSealViolations(base: Partial<ReviewRemediationDeltaBase>, violations: string[]): void {
    // Both seals contain the same entries. Redact them once, preserving the existing
    // two independently serialized payloads and their exact hash format.
    const redactedEntries = redactSensitiveData(base.entries);
    if (base.entries_sha256 !== sha256Hex(`${JSON.stringify(redactedEntries, null, 2)}\n`)) {
        violations.push('delta_base.entries_sha256 does not match entries.');
    }
    const snapshotPayload = {
        schema_version: base.schema_version,
        task_id: base.task_id,
        review_type: base.review_type,
        review_tree_state_sha256: base.review_tree_state_sha256,
        changed_files: base.changed_files,
        changed_files_sha256: base.changed_files_sha256,
        entries: base.entries,
        entries_sha256: base.entries_sha256,
        ...(base.line_evidence_version === undefined ? {} : { line_evidence_version: base.line_evidence_version })
    };
    const redactedSnapshot = redactSensitiveData({ ...snapshotPayload, entries: null }) as Record<string, unknown>;
    redactedSnapshot.entries = redactedEntries;
    if (base.snapshot_sha256 !== sha256Hex(`${JSON.stringify(redactedSnapshot, null, 2)}\n`)) {
        violations.push('delta_base.snapshot_sha256 does not match the baseline snapshot payload.');
    }
}

export function getReviewRemediationDeltaBaseViolations(
    value: unknown,
    expected: DeltaBaseExpectation = {}
): string[] {
    const violations: string[] = [];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return ['delta_base must be an object.'];
    }
    const base = value as Partial<ReviewRemediationDeltaBase>;
    collectDeltaBaseIdentityViolations(base, expected, violations);
    if (!Array.isArray(base.changed_files) || !Array.isArray(base.entries)) {
        violations.push('delta_base changed_files and entries must be arrays.');
        return violations;
    }
    if (base.changed_files.length > REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES) {
        violations.push(
            `delta_base.changed_files must contain at most ${REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES} paths.`
        );
        return violations;
    }
    if (base.entries.length > REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES) {
        violations.push(
            `delta_base.entries must contain at most ${REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES} entries.`
        );
        return violations;
    }
    const changedFiles = normalizeChangedFiles(base.changed_files);
    if (JSON.stringify(changedFiles) !== JSON.stringify(base.changed_files)) {
        violations.push('delta_base.changed_files must be normalized, unique, and sorted.');
    }
    if (base.changed_files_sha256 !== sha256Hex(changedFiles.join('\n'))) {
        violations.push('delta_base.changed_files_sha256 does not match changed_files.');
    }
    const entryPaths: string[] = [];
    let lineHashCount = 0;
    let redactedTextBytes = 0;
    for (const [index, entryValue] of base.entries.entries()) {
        countNextStepWork('visit:review-remediation-delta-contract:event:514');
        const subject = `delta_base.entries[${index}]`;
        if (!entryValue || typeof entryValue !== 'object' || Array.isArray(entryValue)) {
            violations.push(`${subject} must be an object.`);
            continue;
        }
        const entry = entryValue as Partial<ReviewRemediationDeltaBaseEntry>;
        const normalizedPath = normalizePath(entry.path);
        entryPaths.push(normalizedPath);
        collectEntryMetadataViolations(entry, normalizedPath, subject, violations);
        if (entry.line_hashes === null) {
            collectWithheldLineViolations(entry, subject, violations);
            continue;
        }
        const limitViolation = getLineHashLimitViolation(entry.line_hashes, lineHashCount, subject);
        if (limitViolation) {
            violations.push(limitViolation);
            return violations;
        }
        redactedTextBytes += collectRetainedLineViolations(entry, subject, violations);
        lineHashCount += Array.isArray(entry.line_hashes) ? entry.line_hashes.length : 0;
    }
    if (redactedTextBytes > REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_BYTES) {
        violations.push(
            `delta_base redacted_lines must contain at most ${REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_BYTES} UTF-8 bytes in aggregate.`
        );
    }
    if (JSON.stringify(entryPaths) !== JSON.stringify(changedFiles)) {
        violations.push('delta_base entries must match changed_files exactly and in order.');
    }
    collectDeltaBaseSealViolations(base, violations);
    return violations;
}
