import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildBundleRelativePath } from '../../core/constants';
import { getClassificationConfig, isSafeOrdinaryDocumentationPath } from '../preflight/classify-change';
import { buildScopeContentFingerprint } from '../compile/compile-gate';
import {
    getWorkspaceSnapshotCached,
    resolveWorkspaceSnapshotRequest,
    type WorkspaceSnapshot,
    type WorkspaceSnapshotRequest
} from '../workspace/workspace-snapshot-cache';
import {
    detectProtectedDirtyWorkspaceDrift,
    getProtectedDirtyWorkspaceScopeFromPreflight
} from '../workspace/dirty-worktree-protection';
import { excludeControlPlaneFiles } from '../workspace/task-baseline-drift';
import { stringSha256, toPosix } from '../shared/helpers';
import { canonicalPathList } from '../shared/canonical-path-list';
import {
    buildAuditedScopeFingerprint,
    changedFilesSha256,
    normalizeOptionalHash,
    readAuditedScopeFingerprint,
    readFinalCloseoutImplementationSummary,
    type AuditedScopeFingerprint
} from './task-audit-summary-audited-scope';
import type { BlockerEntry, FinalCloseoutDocsSummary } from './task-audit-summary-collectors';
import { INTERNAL_CHANGELOG_PATH } from './task-audit-summary-commit-paths';
import { evaluateStagedAuditedScope } from './task-audit-summary-staged-scope';

export { buildAuditedScopeFingerprint, readAuditedScopeFingerprint, type AuditedScopeFingerprint } from './task-audit-summary-audited-scope';
export { readRecoverableCloseoutContentHash } from './task-audit-summary-closeout-recovery';
export { ignoredTaskCommitWarning, isLocalControlPlaneCommitPath, resolveCommittableChangedFiles } from './task-audit-summary-commit-paths';
export { evaluateStagedAuditedScope, type StagedScopeDecision } from './task-audit-summary-staged-scope';

const PROJECT_MEMORY_ROOT = buildBundleRelativePath('live/docs/project-memory/');

/** A blocker with it says that the files or the published closeout no longer hold the accepted content. */
export const ACCEPTED_CONTENT_GATE = 'final-closeout';

export function buildAuditedChangedFiles(
    repoRoot: string,
    preflightChangedFiles: string[],
    docsSummary: FinalCloseoutDocsSummary
): { changedFiles: string[]; violations: string[] } {
    const changedFiles: string[] = [];
    const seen = new Set<string>();
    const preflightPathSet = new Set(preflightChangedFiles.map((entry) => toPosix(String(entry || '').trim())).filter(Boolean));
    const classificationConfig = getClassificationConfig(repoRoot);
    const violations: string[] = [];
    const appendPath = (value: unknown): void => {
        const normalized = toPosix(String(value || '').trim());
        if (!normalized || seen.has(normalized)) {
            return;
        }
        seen.add(normalized);
        changedFiles.push(normalized);
    };

    for (const changedFile of preflightChangedFiles) {
        appendPath(changedFile);
    }
    if (docsSummary.decision === 'DOCS_UPDATED') {
        for (const docsUpdatedPath of docsSummary.docs_updated) {
            const normalized = toPosix(String(docsUpdatedPath || '').trim());
            if (!normalized || preflightPathSet.has(normalized)) {
                appendPath(normalized);
                continue;
            }
            const isAcceptedDocPath = isSafeOrdinaryDocumentationPath(normalized, classificationConfig);
            if (isAcceptedDocPath) {
                appendPath(normalized);
                continue;
            }
            if (isInternalCloseoutEvidencePath(normalized)) {
                appendPath(normalized);
                continue;
            }
            violations.push(
                `Doc impact docs_updated contains non-documentation path '${normalized}' that is not in preflight changed_files. ` +
                'Refresh preflight for implementation drift or remove the path from docs_updated.'
            );
        }
    }
    return { changedFiles, violations };
}

function isInternalCloseoutEvidencePath(normalizedPath: string): boolean {
    return normalizedPath === INTERNAL_CHANGELOG_PATH
        || normalizedPath.startsWith(PROJECT_MEMORY_ROOT);
}

/** Content that cannot be read refuses the task only where Git metadata exists to compare it with. */
function buildInspectionFailureBlocker(repoRoot: string, failure: string, error: unknown): BlockerEntry | null {
    if (!fs.existsSync(path.join(repoRoot, '.git'))) {
        return null;
    }
    return {
        gate: ACCEPTED_CONTENT_GATE,
        reason: `${failure}: ${error instanceof Error ? error.message : String(error)}.`
    };
}

/**
 * Why the files of a finished task are not the content it was accepted with. The commit of the task is refused with it;
 * an audit only keeps the closeout that was published for the accepted content.
 */
export function buildAcceptedContentBlocker(
    repoRoot: string,
    auditedChangedFiles: string[],
    preflightChangedFiles: string[],
    preflight: Record<string, unknown> | null,
    finalCloseoutJsonPath: string,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest,
    recoverContentHash?: () => string | null
): BlockerEntry | null {
    const authenticatedWorkspaceSnapshotRequest = workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(repoRoot, workspaceSnapshotRequest)
        : undefined;
    let snapshot: WorkspaceSnapshot;
    try {
        snapshot = authenticatedWorkspaceSnapshotRequest
            ? authenticatedWorkspaceSnapshotRequest.read('git_auto', true, [])
            : getWorkspaceSnapshotCached(repoRoot, 'git_auto', true, [], {
                noCache: true,
                readOnly: true
            });
    } catch (error) {
        return buildInspectionFailureBlocker(repoRoot, 'Unable to inspect the workspace of the completed task closeout', error);
    }
    const auditedSet = new Set(auditedChangedFiles.map((entry) => toPosix(entry)).filter(Boolean));
    const protectedBaseline = readChangedProtectedBaseline(repoRoot, preflight);
    const changedProtectedFiles = protectedBaseline.changedFiles.filter(file => !auditedSet.has(file));
    if (protectedBaseline.integrityError || changedProtectedFiles.length > 0) {
        return {
            gate: ACCEPTED_CONTENT_GATE,
            reason: protectedBaseline.integrityError
                ? 'Dirty workspace protected-baseline authentication failed'
                    + (changedProtectedFiles.length > 0 ? ` for: ${changedProtectedFiles.join(', ')}.` : '.')
                : `Files that were already modified when the task started changed after completion: ${changedProtectedFiles.join(', ')}.`
        };
    }
    return buildChangedContentBlocker(repoRoot, auditedChangedFiles, preflightChangedFiles, preflight,
        finalCloseoutJsonPath, snapshot.changed_files.map(toPosix).filter(file => auditedSet.has(file)),
        authenticatedWorkspaceSnapshotRequest, recoverContentHash);
}

function buildChangedContentBlocker(
    repoRoot: string,
    auditedChangedFiles: string[],
    preflightChangedFiles: string[],
    preflight: Record<string, unknown> | null,
    finalCloseoutJsonPath: string,
    currentChangedFiles: string[],
    authenticatedWorkspaceSnapshotRequest?: WorkspaceSnapshotRequest,
    recoverContentHash?: () => string | null
): BlockerEntry | null {
    const auditedSet = new Set(auditedChangedFiles.map((entry) => toPosix(entry)).filter(Boolean));
    const stagedScopeDecision = evaluateStagedAuditedScope({
        repoRoot,
        auditedFiles: canonicalPathList([...auditedSet]),
        currentChangedFiles,
        finalCloseoutJsonPath,
        preflight,
        workspaceSnapshotRequest: authenticatedWorkspaceSnapshotRequest
    });
    if (stagedScopeDecision) {
        return stagedScopeDecision.blocked
            ? { gate: ACCEPTED_CONTENT_GATE, reason: stagedScopeDecision.reason }
            : null;
    }
    const completeAuditedFiles = canonicalPathList([...auditedSet]);
    const recoveredContentHash = recoverContentHash?.();
    const auditedScopeBlocker = buildChangedCloseoutContentBlocker(
        repoRoot,
        completeAuditedFiles,
        finalCloseoutJsonPath,
        authenticatedWorkspaceSnapshotRequest,
        recoveredContentHash
    );
    if (auditedScopeBlocker) {
        return auditedScopeBlocker;
    }
    if (!currentChangedFiles.some(file => auditedSet.has(file))) {
        return null;
    }
    return buildChangedImplementationBlocker(
        repoRoot,
        auditedChangedFiles,
        preflightChangedFiles,
        preflight,
        finalCloseoutJsonPath,
        authenticatedWorkspaceSnapshotRequest,
        recoveredContentHash
    );
}

/** Protected control-plane files that were already modified when the task started and differ now; every other file outside the task is its own affair. */
function readChangedProtectedBaseline(
    repoRoot: string, preflight: Record<string, unknown> | null
): { changedFiles: string[]; integrityError: boolean } {
    const triggers = preflight?.triggers && typeof preflight.triggers === 'object' && !Array.isArray(preflight.triggers)
        ? preflight.triggers as Record<string, unknown>
        : null;
    if (String(triggers?.dirty_workspace_protection_status || '').trim().toUpperCase() !== 'PASS') {
        return { changedFiles: [], integrityError: false };
    }
    const protection = detectProtectedDirtyWorkspaceDrift(repoRoot, getProtectedDirtyWorkspaceScopeFromPreflight(preflight));
    const recordedProtectedFilesSha256 = normalizeOptionalHash(triggers?.dirty_workspace_protected_files_sha256);
    if (!recordedProtectedFilesSha256
        || recordedProtectedFilesSha256 !== stringSha256(protection.protected_files.join('\n'))) {
        return { changedFiles: canonicalPathList(protection.protected_files.map(toPosix)), integrityError: true };
    }
    const outsideControlPlane = new Set(excludeControlPlaneFiles(repoRoot, protection.protected_files));
    return {
        changedFiles: canonicalPathList(protection.protected_files.filter(file => {
            if (outsideControlPlane.has(file)) return false;
            const baselineHash = normalizeOptionalHash(protection.baseline_file_hashes[file]);
            return !baselineHash || normalizeOptionalHash(protection.current_file_hashes[file]) !== baselineHash;
        }).map(toPosix)),
        integrityError: false
    };
}

/** The content hash and line count the preflight classified; null when it recorded neither. */
function readClassifiedImplementation(
    preflight: Record<string, unknown> | null
): { scopeContentSha256: string; changedLinesTotal: number } | null {
    if (!preflight || typeof preflight !== 'object') {
        return null;
    }
    const metrics = preflight.metrics && typeof preflight.metrics === 'object'
        ? preflight.metrics as Record<string, unknown>
        : null;
    const scopeContentSha256 = typeof metrics?.scope_content_sha256 === 'string'
        ? metrics.scope_content_sha256.trim().toLowerCase()
        : '';
    const changedLinesTotal = typeof metrics?.changed_lines_total === 'number'
        ? metrics.changed_lines_total
        : Number(metrics?.changed_lines_total);
    return scopeContentSha256 || Number.isFinite(changedLinesTotal) ? { scopeContentSha256, changedLinesTotal } : null;
}

function buildChangedImplementationBlocker(
    repoRoot: string,
    auditedChangedFiles: string[],
    preflightChangedFiles: string[],
    preflight: Record<string, unknown> | null,
    finalCloseoutJsonPath: string,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest,
    recoveredContentHash?: string | null
): BlockerEntry | null {
    const authenticatedWorkspaceSnapshotRequest = workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(repoRoot, workspaceSnapshotRequest)
        : undefined;
    const implementationFiles = canonicalPathList(preflightChangedFiles.map((entry) => toPosix(entry)).filter(Boolean));
    const auditedFiles = canonicalPathList(auditedChangedFiles.map((entry) => toPosix(entry)).filter(Boolean));
    if (implementationFiles.length === 0) {
        return buildChangedCloseoutContentBlocker(
            repoRoot,
            auditedFiles,
            finalCloseoutJsonPath,
            authenticatedWorkspaceSnapshotRequest,
            recoveredContentHash
        );
    }
    const expected = readClassifiedImplementation(preflight);
    if (!expected) {
        return null;
    }

    let currentImplementationSnapshot: ReturnType<typeof getWorkspaceSnapshotCached>;
    let currentScopeContentSha256: string;
    try {
        currentImplementationSnapshot = authenticatedWorkspaceSnapshotRequest
            ? authenticatedWorkspaceSnapshotRequest.read('explicit_changed_files', true, implementationFiles)
            : getWorkspaceSnapshotCached(repoRoot, 'explicit_changed_files', true, implementationFiles, {
                noCache: true,
                readOnly: true
            });
        // Committed audited files can disappear from the Git diff while protected parent WIP remains.
        currentScopeContentSha256 = buildScopeContentFingerprint(
            repoRoot, 'explicit_changed_files', implementationFiles
        ) || '';
    } catch (error) {
        return buildInspectionFailureBlocker(repoRoot, 'Unable to inspect audited implementation content for the completed task closeout', error);
    }

    const contentChanged = !!expected.scopeContentSha256
        && currentScopeContentSha256 !== expected.scopeContentSha256;
    // Staging can change Git diff statistics while the selected file content is unchanged.
    const lineCountChanged = !expected.scopeContentSha256 && Number.isFinite(expected.changedLinesTotal)
        && currentImplementationSnapshot.changed_lines_total !== expected.changedLinesTotal;
    if (!contentChanged && !lineCountChanged) {
        return buildChangedCloseoutContentBlocker(
            repoRoot,
            auditedFiles,
            finalCloseoutJsonPath,
            authenticatedWorkspaceSnapshotRequest,
            recoveredContentHash
        );
    }

    const details = [
        contentChanged ? 'scope_content_sha256 differs from completed preflight' : '',
        lineCountChanged ? `changed_lines_total ${currentImplementationSnapshot.changed_lines_total} differs from completed preflight ${expected.changedLinesTotal}` : ''
    ].filter(Boolean).join('; ');
    return {
        gate: ACCEPTED_CONTENT_GATE,
        reason:
            'Work after completion changed audited implementation content: ' +
            `${implementationFiles.join(', ')} (${details}).`
    };
}

function buildChangedCloseoutContentBlocker(
    repoRoot: string,
    auditedFiles: string[],
    finalCloseoutJsonPath: string,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest,
    recoveredContentHash?: string | null
): BlockerEntry | null {
    const authenticatedWorkspaceSnapshotRequest = workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(repoRoot, workspaceSnapshotRequest)
        : undefined;
    if (auditedFiles.length === 0) {
        return null;
    }
    const implementationSummary = readFinalCloseoutImplementationSummary(finalCloseoutJsonPath, repoRoot);
    const expectedScopeContentSha256 = recoveredContentHash ?? normalizeOptionalHash(implementationSummary?.scope_content_sha256);
    const expectedChangedFilesSha256 = recoveredContentHash ? changedFilesSha256(auditedFiles)
        : normalizeOptionalHash(implementationSummary?.changed_files_sha256);
    if (!expectedScopeContentSha256 || !expectedChangedFilesSha256) {
        return {
            gate: ACCEPTED_CONTENT_GATE,
            reason:
                'Materialized final closeout is missing valid audited scope hashes: ' +
                `${auditedFiles.join(', ')}. ` +
                'Both changed_files_sha256 and scope_content_sha256 must be valid SHA-256 values before committed scope can remain complete.'
        };
    }

    let currentAuditedSnapshot: AuditedScopeFingerprint;
    try {
        currentAuditedSnapshot = recoveredContentHash
            ? buildAuditedScopeFingerprint(repoRoot, auditedFiles, authenticatedWorkspaceSnapshotRequest)
            : readAuditedScopeFingerprint(repoRoot, auditedFiles, implementationSummary, authenticatedWorkspaceSnapshotRequest);
    } catch (error) {
        return buildInspectionFailureBlocker(repoRoot, 'Unable to inspect audited closeout content', error);
    }

    const contentChanged = currentAuditedSnapshot.scope_content_sha256 !== expectedScopeContentSha256;
    const fileSetChanged = currentAuditedSnapshot.changed_files_sha256 !== expectedChangedFilesSha256;
    if (!contentChanged && !fileSetChanged) {
        return null;
    }

    const details = [
        contentChanged ? 'audited scope_content_sha256 differs from materialized final closeout' : '',
        fileSetChanged ? 'audited changed_files_sha256 differs from materialized final closeout' : ''
    ].filter(Boolean).join('; ');
    return {
        gate: ACCEPTED_CONTENT_GATE,
        reason:
            'Work after completion changed audited closeout content: ' +
            `${auditedFiles.join(', ')} (${details}).`
    };
}
