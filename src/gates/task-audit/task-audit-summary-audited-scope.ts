import * as path from 'node:path';
import { buildScopeContentFingerprint } from '../compile/compile-gate';
import { canonicalPathList, pathListSha256 } from '../shared/canonical-path-list';
import { toPosix } from '../shared/helpers';
import { resolveWorkspaceSnapshotRequest, type WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { readMaterializedTerminalProjection } from './task-audit-materialized-terminal';
import { safeReadJson } from './task-audit-summary-collectors';

export interface AuditedScopeFingerprint {
    changed_files: string[];
    changed_files_sha256: string | null;
    scope_content_sha256: string | null;
}

export function readFinalCloseoutImplementationSummary(finalCloseoutJsonPath: string, repoRoot: string): Record<string, unknown> | null {
    const terminal = readMaterializedTerminalProjection(repoRoot, finalCloseoutJsonPath,
        path.basename(finalCloseoutJsonPath).replace(/-final-closeout\.json$/u, ''));
    if (terminal) return terminal.projection.implementation_summary;
    const closeout = safeReadJson(finalCloseoutJsonPath);
    return closeout && typeof closeout.implementation_summary === 'object' && !Array.isArray(closeout.implementation_summary)
        ? closeout.implementation_summary as Record<string, unknown>
        : null;
}

export function normalizeChangedFiles(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return canonicalPathList(value.map((entry) => toPosix(String(entry || '').trim())).filter(Boolean));
}

export function normalizeOptionalHash(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : null;
}

export function changedFilesSha256(changedFiles: string[]): string | null {
    return pathListSha256(changedFiles.map((entry) => toPosix(entry)).filter(Boolean));
}

export function buildAuditedScopeFingerprint(
    repoRoot: string,
    auditedFiles: string[],
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): AuditedScopeFingerprint {
    if (workspaceSnapshotRequest) {
        resolveWorkspaceSnapshotRequest(repoRoot, workspaceSnapshotRequest);
    }
    const changedFiles = canonicalPathList(auditedFiles.map((entry) => toPosix(entry)).filter(Boolean));
    return {
        changed_files: changedFiles,
        changed_files_sha256: pathListSha256(changedFiles),
        scope_content_sha256: buildScopeContentFingerprint(repoRoot, 'explicit_changed_files', changedFiles)
    };
}

export function readAuditedScopeFingerprint(
    repoRoot: string,
    auditedFiles: string[],
    implementationSummary: Record<string, unknown> | null,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): AuditedScopeFingerprint {
    const authenticatedWorkspaceSnapshotRequest = workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(repoRoot, workspaceSnapshotRequest)
        : undefined;
    const normalizedAuditedFiles = normalizeChangedFiles(auditedFiles);
    const recordedList = implementationSummary?.changed_files;
    // Historical closeouts may omit the list, but its hash must authenticate the complete audited scope.
    const recordedChangedFiles = recordedList === undefined
        ? normalizedAuditedFiles
        : normalizeChangedFiles(recordedList);
    const recordedChangedFilesSha256 = normalizeOptionalHash(implementationSummary?.changed_files_sha256);
    const recordedFileListIsAuthenticated = (recordedList === undefined || Array.isArray(recordedList))
        && !!recordedChangedFilesSha256
        && recordedChangedFilesSha256 === changedFilesSha256(recordedChangedFiles)
        && recordedChangedFiles.length === normalizedAuditedFiles.length
        && recordedChangedFiles.every((entry, index) => entry === normalizedAuditedFiles[index]);
    if (recordedFileListIsAuthenticated) {
        return buildAuditedScopeFingerprint(
            repoRoot,
            normalizedAuditedFiles,
            authenticatedWorkspaceSnapshotRequest
        );
    }
    // Failed authentication must not fall back to the smaller Git diff remaining after a commit.
    return {
        changed_files: normalizedAuditedFiles,
        changed_files_sha256: null,
        scope_content_sha256: null
    };
}
