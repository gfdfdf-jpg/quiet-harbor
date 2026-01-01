import type { TaskCycleBindingSnapshot } from '../task-events-summary/task-events-summary';
import { isPlainRecord } from '../../core/records';
import { buildDomainScopeFingerprints } from '../scope/domain-scope-fingerprints';
import { buildScopeContentFingerprint } from '../compile/compile-gate';
import {
    getWorkspaceSnapshotCached,
    resolveWorkspaceSnapshotRequest,
    type WorkspaceSnapshotRequest
} from '../workspace/workspace-snapshot-cache';
import { stringSha256, toPosix } from '../shared/helpers';
import { canonicalPathList, pathListSha256 } from '../shared/canonical-path-list';
import type {
    FinalCloseoutAuditedScopeProvenance,
    FinalCloseoutImplementationSummary
} from './task-audit-summary-collectors';

function normalizeOptionalSha256(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : null;
}

function readRecord(value: unknown): Record<string, unknown> | null {
    return isPlainRecord(value) ? value : null;
}

function readPreflightChangedFiles(preflight: Record<string, unknown> | null): string[] {
    const changedFiles = Array.isArray(preflight?.changed_files)
        ? preflight.changed_files
        : [];
    return canonicalPathList(changedFiles
        .map((entry) => toPosix(String(entry || '').trim()))
        .filter(Boolean));
}

function inferUseStaged(detectionSource: string | null, explicitValue: unknown): boolean | null {
    if (typeof explicitValue === 'boolean') {
        return explicitValue;
    }
    if (!detectionSource) {
        return null;
    }
    return detectionSource === 'git_staged_only' || detectionSource === 'git_staged_plus_untracked';
}

function inferIncludeUntracked(detectionSource: string | null, explicitValue: unknown): boolean | null {
    if (typeof explicitValue === 'boolean') {
        return explicitValue;
    }
    if (!detectionSource) {
        return null;
    }
    return detectionSource !== 'git_staged_only';
}

function buildAuditedScopeProvenance(input: {
    repoRoot: string;
    preflight: Record<string, unknown> | null;
    currentCycle: TaskCycleBindingSnapshot | null;
    fallbackChangedFiles: string[];
    fallbackSnapshot: ReturnType<typeof getWorkspaceSnapshotCached> | null;
    closeoutExtraSnapshot: ReturnType<typeof getWorkspaceSnapshotCached> | null;
}): FinalCloseoutAuditedScopeProvenance | null {
    const metrics = readRecord(input.preflight?.metrics);
    const detectionSource = typeof input.preflight?.detection_source === 'string' && input.preflight.detection_source.trim()
        ? input.preflight.detection_source.trim().toLowerCase()
        : input.fallbackSnapshot?.detection_source ?? null;
    const preflightChangedFiles = readPreflightChangedFiles(input.preflight);
    const changedFiles = preflightChangedFiles.length > 0
        ? preflightChangedFiles
        : canonicalPathList(input.fallbackChangedFiles.map((entry) => toPosix(entry)).filter(Boolean));
    const changedFilesSha256 = normalizeOptionalSha256(metrics?.changed_files_sha256)
        ?? input.currentCycle?.scope_binding?.changed_files_sha256
        ?? input.fallbackSnapshot?.changed_files_sha256
        ?? null;
    const scopeContentSha256 = normalizeOptionalSha256(metrics?.scope_content_sha256)
        ?? input.currentCycle?.scope_binding?.scope_content_sha256
        ?? input.fallbackSnapshot?.scope_content_sha256
        ?? null;
    const scopeSha256 = normalizeOptionalSha256(metrics?.scope_sha256)
        ?? input.currentCycle?.scope_binding?.scope_sha256
        ?? input.fallbackSnapshot?.scope_sha256
        ?? null;
    if (!detectionSource && changedFiles.length === 0 && !changedFilesSha256 && !scopeContentSha256 && !scopeSha256) {
        return null;
    }
    const domainScopeFingerprints = readRecord(metrics?.domain_scope_fingerprints) as FinalCloseoutAuditedScopeProvenance['domain_scope_fingerprints'];
    return {
        source: metrics ? 'preflight' : 'workspace_snapshot',
        detection_source: detectionSource,
        use_staged: inferUseStaged(detectionSource, input.preflight?.use_staged),
        include_untracked: inferIncludeUntracked(detectionSource, input.preflight?.include_untracked),
        changed_files: changedFiles,
        changed_files_sha256: changedFilesSha256,
        scope_content_sha256: scopeContentSha256,
        scope_sha256: scopeSha256,
        domain_scope_fingerprints: domainScopeFingerprints ?? (
            input.fallbackSnapshot
                ? buildDomainScopeFingerprints({
                    repoRoot: input.repoRoot,
                    detectionSource: input.fallbackSnapshot.detection_source,
                    includeUntracked: !!input.fallbackSnapshot.include_untracked,
                    changedFiles: input.fallbackSnapshot.changed_files
                })
                : null
        ),
        closeout_extra_scope: input.closeoutExtraSnapshot
            ? {
                changed_files: input.closeoutExtraSnapshot.changed_files,
                changed_files_sha256: input.closeoutExtraSnapshot.changed_files_sha256,
                scope_content_sha256: input.closeoutExtraSnapshot.scope_content_sha256,
                scope_sha256: input.closeoutExtraSnapshot.scope_sha256,
                domain_scope_fingerprints: buildDomainScopeFingerprints({
                    repoRoot: input.repoRoot,
                    detectionSource: input.closeoutExtraSnapshot.detection_source,
                    includeUntracked: !!input.closeoutExtraSnapshot.include_untracked,
                    changedFiles: input.closeoutExtraSnapshot.changed_files
                })
            }
            : null,
        compile_gate_scope_binding: input.currentCycle?.scope_binding
            ? {
                changed_files_sha256: input.currentCycle.scope_binding.changed_files_sha256,
                scope_content_sha256: input.currentCycle.scope_binding.scope_content_sha256,
                scope_sha256: input.currentCycle.scope_binding.scope_sha256
            }
            : null
    };
}

function readAuditedCloseoutScopeSnapshot(
    repoRoot: string,
    auditedFiles: string[],
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): ReturnType<typeof getWorkspaceSnapshotCached> | null {
    const changedFiles = canonicalPathList(auditedFiles.map((entry) => toPosix(entry)).filter(Boolean));
    if (changedFiles.length === 0) {
        return null;
    }
    try {
        const snapshot = workspaceSnapshotRequest
            ? workspaceSnapshotRequest.read('explicit_changed_files', true, changedFiles)
            : getWorkspaceSnapshotCached(repoRoot, 'explicit_changed_files', true, changedFiles, {
                noCache: true,
                readOnly: true
            });
        if (snapshot.authorized_files.length !== changedFiles.length
            || !snapshot.authorized_files.every((entry, index) => entry === changedFiles[index])) {
            return null;
        }
        const changedFilesSha256 = pathListSha256(changedFiles);
        const scopeContentSha256 = buildScopeContentFingerprint(repoRoot, snapshot.detection_source, changedFiles);
        // Git statistics can shrink after commit; completed scope identity retains every audited file.
        return {
            ...snapshot,
            changed_files: changedFiles,
            changed_files_count: changedFiles.length,
            changed_files_sha256: changedFilesSha256,
            scope_content_sha256: scopeContentSha256,
            scope_sha256: stringSha256(
                `${snapshot.detection_source}|false|${snapshot.include_untracked}|${snapshot.authorized_files_count}|` +
                `${snapshot.authorized_files_sha256}|${changedFiles.length}|${snapshot.changed_lines_total}|` +
                `${changedFilesSha256}|${scopeContentSha256}`
            )
        };
    } catch {
        return null;
    }
}

/** Scope identity fields of the implementation summary, in artifact order. */
export function resolveFinalCloseoutScope(input: {
    repoRoot: string;
    auditStatus: 'PASS' | 'BLOCKED' | 'INCOMPLETE';
    preflight: Record<string, unknown> | null;
    currentCycle: TaskCycleBindingSnapshot | null;
    changedFiles: string[];
    recoveredContentHash?: string | null;
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest;
}): Pick<FinalCloseoutImplementationSummary, 'changed_files_sha256' | 'scope_content_sha256'
    | 'worktree_scope_content_sha256' | 'scope_sha256' | 'domain_scope_fingerprints' | 'audited_scope_provenance'> {
    const authenticatedWorkspaceSnapshotRequest = input.workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(input.repoRoot, input.workspaceSnapshotRequest)
        : undefined;
    const closeoutScopeSnapshot = readAuditedCloseoutScopeSnapshot(
        input.repoRoot, input.changedFiles, authenticatedWorkspaceSnapshotRequest
    );
    if (input.auditStatus === 'PASS' && input.recoveredContentHash
        && closeoutScopeSnapshot?.scope_content_sha256 !== input.recoveredContentHash) {
        throw new Error('Accepted scope could not be verified while rebuilding final closeout. Retry the task audit.');
    }
    const preflightChangedFiles = readPreflightChangedFiles(input.preflight);
    const preflightChangedFileSet = new Set(preflightChangedFiles);
    const closeoutExtraFiles = canonicalPathList(input.changedFiles
        .map((entry) => toPosix(entry))
        .filter((entry) => entry && !preflightChangedFileSet.has(entry)));
    const closeoutExtraSnapshot = readAuditedCloseoutScopeSnapshot(
        input.repoRoot, closeoutExtraFiles, authenticatedWorkspaceSnapshotRequest
    );
    const auditedScopeProvenance = buildAuditedScopeProvenance({
        repoRoot: input.repoRoot,
        preflight: input.preflight,
        currentCycle: input.currentCycle,
        fallbackChangedFiles: input.changedFiles,
        fallbackSnapshot: closeoutScopeSnapshot,
        closeoutExtraSnapshot
    });
    const stagedAuditedScope = auditedScopeProvenance?.use_staged === true;
    const emptyStagedAuditedScope = stagedAuditedScope && input.changedFiles.length === 0;
    const implementationChangedFilesSha256 = closeoutScopeSnapshot?.changed_files_sha256
        ?? (emptyStagedAuditedScope ? pathListSha256([]) : null);
    // Preserve reviewed index identity separately from the complete post-commit worktree binding.
    const implementationScopeContentSha256 = stagedAuditedScope
        ? auditedScopeProvenance.scope_content_sha256
        : closeoutScopeSnapshot?.scope_content_sha256 ?? null;
    const implementationScopeSha256 = stagedAuditedScope
        ? auditedScopeProvenance.scope_sha256
        : closeoutScopeSnapshot?.scope_sha256 ?? null;
    const implementationDomainScopeFingerprints = stagedAuditedScope
        ? auditedScopeProvenance.domain_scope_fingerprints
        : closeoutScopeSnapshot
            ? buildDomainScopeFingerprints({
                repoRoot: input.repoRoot,
                detectionSource: closeoutScopeSnapshot.detection_source,
                includeUntracked: !!closeoutScopeSnapshot.include_untracked,
                changedFiles: closeoutScopeSnapshot.changed_files
            })
            : null;

    return {
        changed_files_sha256: implementationChangedFilesSha256,
        scope_content_sha256: implementationScopeContentSha256,
        ...(stagedAuditedScope ? {
            worktree_scope_content_sha256: closeoutScopeSnapshot?.scope_content_sha256
                ?? (emptyStagedAuditedScope
                    ? buildScopeContentFingerprint(input.repoRoot, 'explicit_changed_files', []) : null)
        } : {}),
        scope_sha256: implementationScopeSha256,
        domain_scope_fingerprints: implementationDomainScopeFingerprints,
        audited_scope_provenance: auditedScopeProvenance
    };
}
