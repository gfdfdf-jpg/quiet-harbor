import { randomBytes } from 'node:crypto';
import { stringSha256, toPlainRecord } from '../shared/helpers';
import { getStagedIndexEntries, readStagedBlobText, type StagedIndexEntry } from './workspace-git-authority';
import { normalizeWorkspaceRelativePaths } from './workspace-relative-paths';

export interface StagedBaselineTrustEvidence {
    schema_version: 1;
    salt: string;
    files: Record<string, StagedBaselineTrustFileEvidence>;
}

export interface StagedBaselineTrustFileEvidence {
    schema_version: 1;
    status: 'present' | 'deleted';
    mode: string;
    object_id_sha256: string | null;
    content_sha256: string | null;
    line_fingerprint_sha256: string | null;
}

function buildStagedTrustFileEvidence(
    repoRoot: string,
    salt: string,
    entry: StagedIndexEntry
): StagedBaselineTrustFileEvidence {
    const blobText = readStagedBlobText(repoRoot, entry.objectId);
    const normalizedLines = blobText == null ? null : blobText.replace(/\r\n/g, '\n');
    return {
        schema_version: 1,
        status: entry.status,
        mode: entry.mode,
        object_id_sha256: stringSha256(`${salt}:object:${entry.status}:${entry.mode}:${entry.objectId}`),
        content_sha256: blobText == null ? null : stringSha256(`${salt}:content:${entry.status}:${blobText}`),
        line_fingerprint_sha256: normalizedLines == null
            ? null
            : stringSha256(`${salt}:lines:${entry.status}:${normalizedLines.split('\n').length}:${normalizedLines}`)
    };
}

export function buildStagedBaselineTrustEvidence(
    repoRoot: string,
    stagedFiles: string[]
): StagedBaselineTrustEvidence | null {
    const stagedEntries = getStagedIndexEntries(repoRoot, stagedFiles);
    if (stagedEntries.size === 0) {
        return null;
    }
    const salt = randomBytes(16).toString('hex');
    const files: Record<string, StagedBaselineTrustFileEvidence> = {};
    for (const entry of [...stagedEntries.values()].sort((left, right) => left.path.localeCompare(right.path))) {
        files[entry.path] = buildStagedTrustFileEvidence(repoRoot, salt, entry);
    }
    return {
        schema_version: 1,
        salt,
        files
    };
}

export function normalizeStagedTrustEvidence(
    value: unknown,
    allowedPaths: string[]
): StagedBaselineTrustEvidence | null {
    const evidence = toPlainRecord(value);
    if (!evidence || evidence.schema_version !== 1) {
        return null;
    }
    const salt = String(evidence.salt || '').trim();
    const rawFiles = toPlainRecord(evidence.files);
    if (!salt || !rawFiles) {
        return null;
    }
    const allowedPathSet = new Set(allowedPaths);
    const files: Record<string, StagedBaselineTrustFileEvidence> = {};
    for (const [filePath, rawEntry] of Object.entries(rawFiles)) {
        if (!allowedPathSet.has(filePath)) {
            continue;
        }
        const entry = toPlainRecord(rawEntry);
        if (!entry || entry.schema_version !== 1) {
            continue;
        }
        files[filePath] = {
            schema_version: 1,
            status: entry.status === 'deleted' ? 'deleted' : 'present',
            mode: String(entry.mode || '').trim(),
            object_id_sha256: String(entry.object_id_sha256 || '').trim().toLowerCase() || null,
            content_sha256: String(entry.content_sha256 || '').trim().toLowerCase() || null,
            line_fingerprint_sha256: String(entry.line_fingerprint_sha256 || '').trim().toLowerCase() || null
        };
    }
    return {
        schema_version: 1,
        salt,
        files
    };
}

export function verifyStagedBaselineTrust(
    repoRoot: string,
    baseline: { staged_files?: string[]; staged_trust?: StagedBaselineTrustEvidence | null },
    relevantBaselineFiles: string[]
): { status: 'NOT_APPLICABLE' | 'PASS' | 'FAIL'; violations: string[] } {
    const relevantFileSet = new Set(normalizeWorkspaceRelativePaths(repoRoot, relevantBaselineFiles));
    const baselineStagedFiles = normalizeWorkspaceRelativePaths(repoRoot, [
        ...(baseline.staged_files || []),
        ...Object.keys(baseline.staged_trust?.files || {})
    ]);
    const baselineStagedRelevantFiles = baselineStagedFiles.filter((relativePath) => relevantFileSet.has(relativePath));
    if (baselineStagedRelevantFiles.length === 0) {
        return { status: 'NOT_APPLICABLE', violations: [] };
    }
    const evidence = baseline.staged_trust || null;
    if (!evidence) {
        return {
            status: 'FAIL',
            violations: [
                `Missing staged dirty-baseline trust evidence for staged baseline files: ${baselineStagedRelevantFiles.join(', ')}.`
            ]
        };
    }
    const stagedEntries = getStagedIndexEntries(repoRoot, baselineStagedRelevantFiles);
    const violations: string[] = [];
    for (const relativePath of baselineStagedRelevantFiles) {
        const entry = stagedEntries.get(relativePath);
        if (!entry) {
            violations.push(`Missing current staged index entry for staged baseline file '${relativePath}'.`);
            continue;
        }
        const expected = evidence.files[relativePath];
        if (!expected) {
            violations.push(`Missing staged trust fingerprint for '${relativePath}'.`);
            continue;
        }
        const actual = buildStagedTrustFileEvidence(repoRoot, evidence.salt, entry);
        if (expected.status !== actual.status) {
            violations.push(`Staged trust status mismatch for '${relativePath}'.`);
        }
        if (expected.mode !== actual.mode) {
            violations.push(`Staged trust mode mismatch for '${relativePath}'.`);
        }
        if (!expected.object_id_sha256 || expected.object_id_sha256 !== actual.object_id_sha256) {
            violations.push(`Staged trust object fingerprint mismatch for '${relativePath}'.`);
        }
        if (!expected.content_sha256 || expected.content_sha256 !== actual.content_sha256) {
            violations.push(`Staged trust content fingerprint mismatch for '${relativePath}'.`);
        }
        if (!expected.line_fingerprint_sha256 || expected.line_fingerprint_sha256 !== actual.line_fingerprint_sha256) {
            violations.push(`Staged trust line fingerprint mismatch for '${relativePath}'.`);
        }
    }
    return {
        status: violations.length > 0 ? 'FAIL' : 'PASS',
        violations
    };
}
