import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { readHeadSha } from '../workspace/workspace-git-head';
import { hasGitWorktreeMetadata, readGitRenamePairs, runGit } from '../../core/git-helpers';

import {
    getClassificationConfig,
    isSafeOrdinaryDocumentationPath,
    type ResolvedClassificationConfig
} from '../preflight/classify-change';
import {
    buildDomainScopeFingerprints,
    normalizeDomainScopeFingerprints,
    supportingDocuments
} from './domain-scope-fingerprints';
import {
    isReviewReuseNeutralCloseoutEvidencePath
} from './closeout-evidence-paths';
import {
    normalizePath
} from '../shared/helpers';
import {
    safeReadJson
} from '../task-audit/task-audit-summary-collectors';
import {
    getWorkspaceSnapshotCached,
    resolveWorkspaceSnapshotRequest,
    type WorkspaceSnapshot,
    type WorkspaceSnapshotRequest
} from '../workspace/workspace-snapshot-cache';
import { isPlainRecord } from '../../core/records';

export interface DocsOnlyDeltaReadiness {
    ready: boolean;
    reason: string;
    currentChangedFiles?: string[];
    acceptedDocsOnlyDeltaFiles?: string[];
    acceptedCloseoutOnlyDeltaFiles?: string[];
    awaitingMaterializedPlannedScope?: boolean;
}

export function buildCompileEvidenceDocsOnlyExtensionReadiness(
    repoRoot: string,
    reviewsRoot: string,
    taskId: string,
    currentPreflight: Record<string, unknown>
): DocsOnlyDeltaReadiness | null {
    const compileEvidence = safeReadJson(path.join(reviewsRoot, `${taskId}-compile-gate.json`));
    if (!isPlainRecord(compileEvidence)) {
        return null;
    }
    return buildCompileEvidenceDocsOnlyExtensionReadinessFromEvidence(
        repoRoot,
        compileEvidence,
        currentPreflight
    );
}

export function buildCompileEvidenceDocsOnlyExtensionReadinessFromEvidence(
    repoRoot: string,
    compileEvidence: Record<string, unknown>,
    currentPreflight: Record<string, unknown>
): DocsOnlyDeltaReadiness | null {
    const evidenceStatus = String(compileEvidence.status || '').trim().toUpperCase();
    const evidenceOutcome = String(compileEvidence.outcome || '').trim().toUpperCase();
    if (evidenceStatus !== 'PASSED' || evidenceOutcome !== 'PASS') {
        return null;
    }
    const compileChangedFiles = Array.isArray(compileEvidence.scope_changed_files)
        ? [...new Set(compileEvidence.scope_changed_files.map((entry) => normalizePath(entry)).filter(Boolean))].sort()
        : [];
    const currentChangedFiles = Array.isArray(currentPreflight.changed_files)
        ? [...new Set(currentPreflight.changed_files.map((entry) => normalizePath(entry)).filter(Boolean))].sort()
        : [];
    if (compileChangedFiles.length === 0 || currentChangedFiles.length === 0) {
        return null;
    }
    const compileFileSet = new Set(compileChangedFiles);
    const addedFiles = currentChangedFiles.filter((entry) => !compileFileSet.has(entry));
    if (!addedFiles.length && !isPlainRecord(compileEvidence.domain_scope_fingerprints)) {
        return null;
    }

    const detectionSource = String(
        compileEvidence.scope_detection_source || currentPreflight.detection_source || 'git_auto'
    ).trim() || 'git_auto';
    const includeUntracked = compileEvidence.scope_include_untracked == null
        ? true
        : !!compileEvidence.scope_include_untracked;
    const changedLinesTotal = Number(compileEvidence.scope_changed_lines_total);
    if (!Number.isFinite(changedLinesTotal) || changedLinesTotal < 0) {
        return null;
    }
    const changedFilesSha256 = String(compileEvidence.scope_changed_files_sha256 || '').trim().toLowerCase()
        || stringSha256(compileChangedFiles.join('\n'));
    const scopeContentSha256 = String(compileEvidence.scope_content_sha256 || '').trim().toLowerCase();
    const compiledDomainScopeFingerprints = normalizeDomainScopeFingerprints(
        isPlainRecord(compileEvidence.domain_scope_fingerprints)
            ? compileEvidence.domain_scope_fingerprints
            : null
    );

    if (!compiledDomainScopeFingerprints && !scopeContentSha256) return null;
    return buildDocsOnlyDeltaReadiness(
        repoRoot,
        currentChangedFiles,
        compileChangedFiles,
        changedLinesTotal,
        includeUntracked,
        detectionSource,
        changedFilesSha256,
        scopeContentSha256,
        [],
        compiledDomainScopeFingerprints
    );
}

export function getDocImpactDeclaredDocsUpdated(docImpactPath: string | null | undefined): string[] {
    if (!docImpactPath) {
        return [];
    }
    const docImpact = safeReadJson(docImpactPath);
    if (!docImpact || String(docImpact.decision || '').trim().toUpperCase() !== 'DOCS_UPDATED') {
        return [];
    }
    return Array.isArray(docImpact.docs_updated)
        ? [...new Set(docImpact.docs_updated.map((entry) => normalizePath(entry)).filter(Boolean))].sort()
        : [];
}

/** Reverting a local edit removes its path from the diff. Deleting a tracked file does not. */
export function revertedSupportingDocs(repoRoot: string, preflight: Record<string, unknown> | null): string[] {
    if (!isPlainRecord(preflight?.metrics)) return [];
    const snapshot = normalizeDomainScopeFingerprints(preflight.metrics.domain_scope_fingerprints);
    return cleanSupportingDocs(repoRoot, snapshot);
}

// Only a clean path whose committed contents have not changed can drop out of the accepted diff.
// Include ignored files and both sides of renames. A peer commit on other paths is immaterial.
function cleanSupportingDocs(repoRoot: string, snapshot: ReturnType<typeof normalizeDomainScopeFingerprints>): string[] {
    const docs = supportingDocuments(repoRoot, snapshot);
    const base = snapshot?.docs_base_head;
    if (!base || !docs.length) return [];
    try {
        const head = readHeadSha(repoRoot);
        if (!head) return [];
        const status = runGit(repoRoot, ['--no-optional-locks', '--literal-pathspecs', 'status', '--porcelain', '-z', '--no-renames',
            '--untracked-files=all', '--ignored=traditional', '--', ...docs]);
        const dirty = new Set(status.split('\0').map(row => row.slice(3)));
        if (head !== base) {
            const committed = runGit(repoRoot, ['--literal-pathspecs', 'diff', '--name-only', '-z', '--no-renames', base, head, '--', ...docs]);
            for (const file of committed.split('\0')) dirty.add(file);
        }
        return docs.filter(file => !dirty.has(file));
    } catch { return []; }
}

export function revertedDocsConflict(repoRoot: string, preflight: Record<string, unknown> | null, impact: Record<string, unknown> | null): boolean {
    if (impact?.outcome !== 'PASS') return false;
    const recorded = Array.isArray(impact.reverted_supporting_docs) ? impact.reverted_supporting_docs : [];
    const current = revertedSupportingDocs(repoRoot, preflight);
    return recorded.length !== current.length || current.some(file => !recorded.includes(file));
}

function missingDocsAccountedFor(repoRoot: string, missing: string[], current: string[],
    expected: ReturnType<typeof normalizeDomainScopeFingerprints>): boolean {
    const docs = supportingDocuments(repoRoot, expected);
    if (!missing.every(file => docs.includes(file))) return false;
    const reverted = cleanSupportingDocs(repoRoot, expected);
    if (missing.every(file => reverted.includes(file))) return true;
    // Git's rename-aware diff reports the destination only. Keep both paths in the audit.
    try {
        const config = getClassificationConfig(repoRoot);
        const moves = readGitRenamePairs(repoRoot, ['diff', '--cached', '-M']);
        return missing.every(file => reverted.includes(file) || moves.some(([from, to]) =>
            from === file && current.includes(to) && isSafeOrdinaryDocumentationPath(to, config)));
    } catch { return false; }
}

function editedDocuments(repoRoot: string, expected: ReturnType<typeof normalizeDomainScopeFingerprints>,
    current: ReturnType<typeof buildDomainScopeFingerprints>): string[] | null {
    if (!expected?.domains.docs.changed_files.length) return [];
    const before = expected.domains.docs;
    const after = current.domains.docs;
    if (before.scope_sha256 === after.scope_sha256) return [];
    // When a new file is added, compare the original document set separately.
    const closeout = expected.domains.closeout;
    const retained = before.changed_files_sha256 === after.changed_files_sha256
        && closeout.changed_files_sha256 === current.domains.closeout.changed_files_sha256 ? current.domains
        : buildDomainScopeFingerprints({ repoRoot, detectionSource: current.detection_source,
            includeUntracked: current.include_untracked, changedFiles: [...before.changed_files, ...closeout.changed_files] }).domains;
    if (before.scope_sha256 && before.scope_sha256 === retained.docs.scope_sha256) return [];
    const docs = supportingDocuments(repoRoot, expected);
    if (!docs.length || docs.length !== before.changed_files.length || !closeout.scope_sha256
        || closeout.scope_sha256 !== retained.closeout.scope_sha256) return null;
    return docs;
}

export function buildDocsOnlyDeltaReadiness(
    repoRoot: string,
    currentChangedFiles: string[],
    preflightChangedFiles: string[],
    expectedChangedLinesTotal: number,
    includeUntracked: boolean,
    detectionSource: string,
    expectedChangedFilesSha256: string,
    expectedScopeContentSha256: string,
    declaredDocsUpdated: string[],
    expectedDomainScopeFingerprints: ReturnType<typeof normalizeDomainScopeFingerprints>,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): DocsOnlyDeltaReadiness | null {
    const authenticatedWorkspaceSnapshotRequest = workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(repoRoot, workspaceSnapshotRequest)
        : undefined;
    if (!isReviewScopeDetectionSourceSupportedForDocImpactExemption(detectionSource)) {
        return null;
    }

    const classificationConfig = getClassificationConfig(repoRoot);

    const currentFiles = [...new Set(currentChangedFiles.map(normalizePath).filter(Boolean))].sort();
    const docsOnlyDeltaFiles = currentFiles.filter(file => !preflightChangedFiles.includes(file));
    if (!docsOnlyDeltaFiles.length && !expectedDomainScopeFingerprints?.domains.docs.changed_files.length) return null;
    const missing = preflightChangedFiles.filter(file => !currentFiles.includes(file));
    if (missing.length && !missingDocsAccountedFor(repoRoot, missing, currentFiles, expectedDomainScopeFingerprints)) return null;

    const declaredDocsSet = declaredDocsUpdated.length > 0
        ? new Set(declaredDocsUpdated.map((entry) => normalizePath(entry)).filter(Boolean))
        : null;
    const currentDomainScopeFingerprints = buildDomainScopeFingerprints({
        repoRoot,
        detectionSource,
        includeUntracked,
        changedFiles: currentFiles
    });
    const domains = currentDomainScopeFingerprints.domains;
    const edited = editedDocuments(repoRoot, expectedDomainScopeFingerprints, currentDomainScopeFingerprints);
    if (!edited || (!docsOnlyDeltaFiles.length && !edited.length && !missing.length)) return null;
    docsOnlyDeltaFiles.push(...edited.filter(file => currentFiles.includes(file)));
    const acceptedDocsDeltaFiles = docsOnlyDeltaFiles.filter(file => domains.docs.changed_files.includes(file));
    const acceptedCloseoutDeltaFiles = docsOnlyDeltaFiles.filter((filePath) => {
        const normalizedPath = normalizePath(filePath);
        return currentDomainScopeFingerprints.domains.closeout.changed_files.includes(normalizedPath)
            && isReviewReuseNeutralCloseoutEvidencePath(normalizedPath);
    });
    if (acceptedDocsDeltaFiles.length + acceptedCloseoutDeltaFiles.length !== docsOnlyDeltaFiles.length) return null;
    // A prior doc-impact answer can be stale independently of the reviewed code.
    // With domain proof, closeout checks the new paths against that answer.
    if (declaredDocsSet && !expectedDomainScopeFingerprints) {
        const undeclaredDocs = acceptedDocsDeltaFiles.filter((entry) => !declaredDocsSet.has(entry));
        if (undeclaredDocs.length > 0) {
            return null;
        }
    }
    if (expectedDomainScopeFingerprints) {
        const protectedDomains = ['implementation', 'test', 'config'] as const;
        const staleDomains = protectedDomains.filter((domain) => (
            !expectedDomainScopeFingerprints.domains[domain].scope_sha256
            || !currentDomainScopeFingerprints.domains[domain].scope_sha256
            || expectedDomainScopeFingerprints.domains[domain].scope_sha256
                !== currentDomainScopeFingerprints.domains[domain].scope_sha256
        ));
        if (staleDomains.length > 0) {
            return null;
        }
        return {
            ready: true,
            reason:
                'Preflight implementation/test/config domains still match the current workspace after accepting docs/closeout updates. ' +
                `Docs: ${describePathList(acceptedDocsDeltaFiles)}; closeout: ${describePathList(acceptedCloseoutDeltaFiles)}.`,
            currentChangedFiles: currentFiles,
            acceptedDocsOnlyDeltaFiles: acceptedDocsDeltaFiles,
            acceptedCloseoutOnlyDeltaFiles: acceptedCloseoutDeltaFiles
        };
    }

    if (isStagedReviewScopeDetectionSource(detectionSource)) {
        return null;
    }

    const nonOrdinaryDocs = docsOnlyDeltaFiles.filter((filePath) => !isOrdinaryDocumentationDeltaPath(filePath, classificationConfig));
    if (nonOrdinaryDocs.length > 0) {
        return null;
    }

    const currentReviewScope = authenticatedWorkspaceSnapshotRequest
        ? authenticatedWorkspaceSnapshotRequest.read('explicit_changed_files', includeUntracked, preflightChangedFiles)
        : getWorkspaceSnapshotCached(
            repoRoot,
            'explicit_changed_files',
            includeUntracked,
            preflightChangedFiles,
            { noCache: true, readOnly: true }
        );
    const reviewScopeViolations: string[] = [];
    if (currentReviewScope.changed_files_sha256 !== expectedChangedFilesSha256) {
        reviewScopeViolations.push('preflight changed_files differ from the current non-doc workspace snapshot');
    }
    if (currentReviewScope.changed_lines_total !== expectedChangedLinesTotal) {
        reviewScopeViolations.push(
            `preflight changed_lines_total=${expectedChangedLinesTotal} differs from current non-doc changed_lines_total=${currentReviewScope.changed_lines_total}`
        );
    }
    if (
        expectedScopeContentSha256
        && currentReviewScope.scope_content_sha256 !== expectedScopeContentSha256
    ) {
        reviewScopeViolations.push(
            `preflight scope_content_sha256=${expectedScopeContentSha256} differs from current non-doc scope_content_sha256=${currentReviewScope.scope_content_sha256}`
        );
    }
    if (reviewScopeViolations.length > 0) {
        return null;
    }

    return {
        ready: true,
        reason:
            'Preflight implementation scope still matches the current workspace after accepting ordinary docs-only updates for doc-impact: ' +
            `${describePathList(docsOnlyDeltaFiles)}.`,
        currentChangedFiles: currentFiles,
        acceptedDocsOnlyDeltaFiles: docsOnlyDeltaFiles
    };
}

export function stringSha256(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function describePathList(paths: readonly string[], limit = 8): string {
    const normalized = [...new Set(paths.map((entry) => normalizePath(entry)).filter(Boolean))].sort();
    if (normalized.length === 0) {
        return '[]';
    }
    const visible = normalized.slice(0, limit);
    const suffix = normalized.length > visible.length ? `, ... +${normalized.length - visible.length} more` : '';
    return `[${visible.join(', ')}${suffix}]`;
}

export function readCurrentGitWorkspaceSnapshot(
    repoRoot: string,
    includeUntracked: boolean,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): (WorkspaceSnapshot & { cache_hit: boolean }) | null {
    const authenticatedWorkspaceSnapshotRequest = workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(repoRoot, workspaceSnapshotRequest)
        : undefined;
    try {
        return authenticatedWorkspaceSnapshotRequest
            ? authenticatedWorkspaceSnapshotRequest.read('git_auto', includeUntracked, [])
            : getWorkspaceSnapshotCached(repoRoot, 'git_auto', includeUntracked, [], {
                noCache: true,
                readOnly: true
            });
    } catch (error) {
        if (hasGitWorktreeMetadata(repoRoot)) throw error;
        return null;
    }
}

function isReviewScopeDetectionSourceSupportedForDocImpactExemption(detectionSource: string): boolean {
    const normalized = String(detectionSource || '').trim().toLowerCase();
    return normalized === 'git_auto'
        || normalized === 'explicit_changed_files'
        || normalized === 'git_staged_only'
        || normalized === 'git_staged_plus_untracked';
}

function isStagedReviewScopeDetectionSource(detectionSource: string): boolean {
    const normalized = String(detectionSource || '').trim().toLowerCase();
    return normalized === 'git_staged_only' || normalized === 'git_staged_plus_untracked';
}

function isOrdinaryDocumentationDeltaPath(
    filePath: string,
    classificationConfig: ResolvedClassificationConfig
): boolean {
    return isSafeOrdinaryDocumentationPath(filePath, classificationConfig);
}
