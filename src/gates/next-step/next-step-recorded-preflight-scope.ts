import {
    normalizeGitChangeClassificationEvidence,
    type GitChangeClassificationEvidence
} from '../../core/git-change-classification';
import { isPlainRecord } from '../../core/records';
import { stringSha256 } from '../scope/docs-only-delta-readiness';
import { normalizeDomainScopeFingerprints, type DomainScopeFingerprints } from '../scope/domain-scope-fingerprints';
import { normalizePath } from '../shared/helpers';

/** The scope a preflight classified, with the fingerprints the workspace must still match. */
export interface RecordedPreflightScope {
    detectionSource: string;
    includeUntracked: boolean;
    changedFiles: string[];
    authorizedFiles: string[];
    /** False for a preflight without metrics.actual_changed_files; its changed files stand in for them. */
    hasActualChangedFiles: boolean;
    metricsChangedFiles: string[];
    /** The Git/EOL classification when the preflight has a valid one, else the files of its metrics. */
    actualChangedFiles: string[];
    actualChangedFilesSha256: string;
    changedLinesTotal: number;
    contentSha256: string;
    scopeSha256: string;
    domainFingerprints: DomainScopeFingerprints | null;
    gitClassification: GitChangeClassificationEvidence | null;
    gitClassificationInvalid: boolean;
}

export function readRecordedPreflightScope(
    preflight: Record<string, unknown>,
    detectionSource: string,
    changedLinesTotal: number
): RecordedPreflightScope {
    const metrics = isPlainRecord(preflight.metrics) ? preflight.metrics : {};
    const includeUntracked = detectionSource.toLowerCase() === 'git_staged_only'
        ? false
        : (typeof preflight.include_untracked === 'boolean' ? preflight.include_untracked : true);
    const changedFiles = Array.isArray(preflight.changed_files)
        ? [...new Set(preflight.changed_files.map((entry) => normalizePath(entry)).filter(Boolean))].sort()
        : [];
    const authorizedFiles = Array.isArray(preflight.authorized_files)
        ? [...new Set(preflight.authorized_files.map((entry) => normalizePath(entry)).filter(Boolean))].sort()
        : changedFiles;
    const metricsChangedFiles = Array.isArray(metrics.actual_changed_files)
        ? [...new Set((metrics.actual_changed_files as unknown[])
            .map((entry) => normalizePath(String(entry || '')))
            .filter(Boolean))].sort()
        : changedFiles;
    const gitClassification = normalizeGitChangeClassificationEvidence(preflight.git_change_classification);
    const actualChangedFiles = gitClassification
        ? gitClassification.effective_changed_files
        : metricsChangedFiles;
    return {
        detectionSource,
        includeUntracked,
        changedFiles,
        authorizedFiles,
        hasActualChangedFiles: Array.isArray(metrics.actual_changed_files),
        metricsChangedFiles,
        actualChangedFiles,
        actualChangedFilesSha256: readMetricsSha256(metrics.actual_changed_files_sha256)
            ?? stringSha256(actualChangedFiles.join('\n')),
        changedLinesTotal,
        contentSha256: readMetricsSha256(metrics.scope_content_sha256) ?? '',
        scopeSha256: readMetricsSha256(metrics.scope_sha256) ?? '',
        domainFingerprints: normalizeDomainScopeFingerprints(
            isPlainRecord(metrics.domain_scope_fingerprints) ? metrics.domain_scope_fingerprints : null
        ),
        gitClassification,
        gitClassificationInvalid: preflight.git_change_classification != null && !gitClassification
    };
}

function readMetricsSha256(value: unknown): string | null {
    return typeof value === 'string' ? value.trim().toLowerCase() : null;
}
