import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    normalizeGitChangeClassificationEvidence,
    type GitChangeClassificationEvidence
} from '../../core/git-change-classification';
import { isPlainRecord } from '../../core/records';
import {
    buildCompileEvidenceDocsOnlyExtensionReadiness,
    buildDocsOnlyDeltaReadiness,
    getDocImpactDeclaredDocsUpdated,
    readCurrentGitWorkspaceSnapshot
} from '../scope/docs-only-delta-readiness';
import { normalizeDomainScopeFingerprints } from '../scope/domain-scope-fingerprints';
import {
    fileSha256,
    normalizePath,
    stringSha256
} from '../shared/helpers';
import {
    safeReadJson
} from '../task-audit/task-audit-summary-collectors';
import {
    resolveWorkspaceSnapshotRequest,
    type WorkspaceSnapshotRequest
} from '../workspace/workspace-snapshot-cache';
import { foreignTaskFiles, readTaskWorkspaceSnapshot } from '../workspace/task-workspace-scope';
import { readExplicitGitFiles } from './next-step-explicit-git-scope';
import { readFailedCompileReadiness } from './next-step-failed-compile-readiness';
import {
    buildCurrentDomainScopeFingerprints,
    onlyNeutralCloseoutDomainChanged
} from './next-step-readiness-domain-scope';
import { sameSortedStringList } from './next-step-workspace-scope-comparison';

export interface CompileReadiness {
    ready: boolean;
    reason: string;
    recoveryGate?: 'classify-change' | 'enter-task-mode';
    retryStoredCompileCommand?: boolean;
    environmentFailure?: boolean;
}

/** The scope the compile gate ran for, with the fingerprints the workspace must still match. */
interface CompiledScope {
    detectionSource: string;
    includeUntracked: boolean;
    changedFiles: string[];
    authorizedFiles: string[];
    changedLinesTotal: number;
    sha256: string;
    contentSha256: string;
    changedFilesSha256: string;
    gitClassification: GitChangeClassificationEvidence | null;
}

export function readCompileReadiness(
    repoRoot: string,
    reviewsRoot: string,
    eventsRoot: string,
    taskId: string,
    preflightPath: string,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): CompileReadiness {
    const authenticatedWorkspaceSnapshotRequest = workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(repoRoot, workspaceSnapshotRequest)
        : undefined;
    const compilePath = path.join(reviewsRoot, `${taskId}-compile-gate.json`);
    if (!fileExists(compilePath)) {
        return {
            ready: false,
            reason: `Compile gate evidence missing: ${normalizePath(compilePath)}.`
        };
    }
    const evidence = safeReadJson(compilePath);
    if (!evidence) {
        return {
            ready: false,
            reason: 'Compile gate evidence is invalid JSON; rerun compile-gate.'
        };
    }
    const expectedPreflightHash = fileSha256(preflightPath);
    const evidenceStatus = String(evidence.status || '').trim().toUpperCase();
    const evidenceOutcome = String(evidence.outcome || '').trim().toUpperCase();
    if (evidence.task_id !== taskId) {
        return {
            ready: false,
            reason: `Compile gate evidence belongs to task '${String(evidence.task_id || '')}'.`
        };
    }
    if (String(evidence.event_source || '').trim() !== 'compile-gate') {
        return {
            ready: false,
            reason: 'Compile gate evidence source is invalid; rerun compile-gate.'
        };
    }
    if (evidenceStatus !== 'PASSED' || evidenceOutcome !== 'PASS') {
        return readFailedCompileReadiness(
            { repoRoot, eventsRoot, taskId, evidence, preflightPath, expectedPreflightHash },
            evidenceStatus,
            evidenceOutcome
        );
    }
    const evidencePreflightHash = String(evidence.preflight_hash_sha256 || '').trim().toLowerCase();
    if (!expectedPreflightHash || evidencePreflightHash !== expectedPreflightHash) {
        return readOlderPreflightCompileReadiness(repoRoot, reviewsRoot, taskId, preflightPath);
    }
    const compiled = readCompiledScope(evidence);
    const compiledScopeViolation = getCompiledScopeViolation(evidence, compiled);
    if (compiledScopeViolation) {
        return {
            ready: false,
            reason: compiledScopeViolation
        };
    }
    const preflightEvidence = safeReadJson(preflightPath);
    if (!compiled.detectionSource || !compiled.sha256 || !compiled.changedFilesSha256) {
        return {
            ready: false,
            reason: 'Compile gate evidence is missing scope snapshot fields; rerun compile-gate.'
        };
    }
    const currentScope = readTaskWorkspaceSnapshot(
        repoRoot, taskId, compiled.detectionSource, compiled.includeUntracked, compiled.authorizedFiles,
        authenticatedWorkspaceSnapshotRequest
    );
    const currentGitClassification = normalizeGitChangeClassificationEvidence(
        currentScope.git_change_classification
    );
    if (currentScope.git_change_classification != null && !currentGitClassification) {
        return {
            ready: false,
            reason: 'Current workspace canonical Git/EOL classification evidence is invalid; rerun compile-gate.'
        };
    }
    if (
        (compiled.gitClassification
            && !sameSortedStringList(compiled.gitClassification.effective_changed_files, compiled.changedFiles))
        || (currentGitClassification
            && !sameSortedStringList(currentGitClassification.effective_changed_files, currentScope.changed_files))
    ) {
        return {
            ready: false,
            reason: 'Compile scope canonical Git/EOL classification does not match its scope snapshot; rerun compile-gate.'
        };
    }
    if (
        currentScope.scope_sha256 !== compiled.sha256
        || currentScope.changed_files_sha256 !== compiled.changedFilesSha256
        || currentScope.changed_lines_total !== compiled.changedLinesTotal
    ) {
        return readChangedWorkspaceCompileReadiness(
            repoRoot, reviewsRoot, taskId, preflightEvidence,
            compiled,
            readCompiledDomainFingerprints(evidence, preflightEvidence),
            currentGitClassification ? currentGitClassification.effective_changed_files : currentScope.changed_files,
            workspaceSnapshotRequest
        );
    }
    return {
        ready: true,
        reason: 'Compile gate evidence is current.'
    };
}

/** The preflight was refreshed after the compile: the pass still holds when only docs were added. */
function readOlderPreflightCompileReadiness(
    repoRoot: string,
    reviewsRoot: string,
    taskId: string,
    preflightPath: string
): CompileReadiness {
    const preflightEvidence = safeReadJson(preflightPath);
    const docsOnlyExtensionReadiness = isPlainRecord(preflightEvidence)
        ? buildCompileEvidenceDocsOnlyExtensionReadiness(repoRoot, reviewsRoot, taskId, preflightEvidence)
        : null;
    if (docsOnlyExtensionReadiness) {
        return {
            ready: true,
            reason:
                'Compile gate evidence is current for the implementation/test/config scope after a refreshed docs-only extension preflight. ' +
                docsOnlyExtensionReadiness.reason
        };
    }
    return {
        ready: false,
        reason: 'Compile gate evidence preflight hash does not match the current preflight; rerun compile-gate.'
    };
}

function readCompiledScope(evidence: Record<string, unknown>): CompiledScope {
    const changedFiles = Array.isArray(evidence.scope_changed_files)
        ? evidence.scope_changed_files.map((entry) => String(entry || '').trim()).filter(Boolean)
        : [];
    const authorizedFiles = Array.isArray(evidence.scope_authorized_files)
        ? [...new Set(evidence.scope_authorized_files
            .map((entry) => normalizePath(String(entry || '').trim()))
            .filter(Boolean))].sort()
        : changedFiles;
    return {
        detectionSource: String(evidence.scope_detection_source || '').trim(),
        includeUntracked: evidence.scope_include_untracked == null
            ? true
            : !!evidence.scope_include_untracked,
        changedFiles,
        authorizedFiles,
        changedLinesTotal: Number.parseInt(String(evidence.scope_changed_lines_total || 0), 10) || 0,
        sha256: String(evidence.scope_sha256 || '').trim(),
        contentSha256: String(evidence.scope_content_sha256 || '').trim().toLowerCase(),
        changedFilesSha256: String(evidence.scope_changed_files_sha256 || '').trim(),
        gitClassification: normalizeGitChangeClassificationEvidence(evidence.scope_git_change_classification)
    };
}

/** Why the recorded scope contradicts itself; evidence without an authorized scope predates those fields. */
function getCompiledScopeViolation(evidence: Record<string, unknown>, compiled: CompiledScope): string | null {
    const hasAuthorizedScopeEvidence = evidence.scope_authorized_files != null
        || evidence.scope_authorized_files_count != null
        || evidence.scope_authorized_files_sha256 != null;
    if (hasAuthorizedScopeEvidence) {
        const authorizedFilesCount = typeof evidence.scope_authorized_files_count === 'number'
            ? evidence.scope_authorized_files_count
            : Number.NaN;
        const authorizedFilesSha256 = String(evidence.scope_authorized_files_sha256 || '').trim().toLowerCase();
        if (
            !Array.isArray(evidence.scope_authorized_files)
            || !Number.isSafeInteger(authorizedFilesCount)
            || authorizedFilesCount !== compiled.authorizedFiles.length
            || !authorizedFilesSha256
            || authorizedFilesSha256 !== stringSha256(compiled.authorizedFiles.join('\n'))
        ) {
            return 'Compile gate authorized scope evidence is invalid; rerun compile-gate.';
        }
    }
    return evidence.scope_git_change_classification != null && !compiled.gitClassification
        ? 'Compile scope canonical Git/EOL classification evidence is invalid; rerun compile-gate.'
        : null;
}

/** Older compile evidence has no domain fingerprints of its own and uses those of its preflight. */
function readCompiledDomainFingerprints(
    evidence: Record<string, unknown>,
    preflightEvidence: Record<string, unknown> | null
): ReturnType<typeof normalizeDomainScopeFingerprints> {
    const preflightMetrics = isPlainRecord(preflightEvidence?.metrics) ? preflightEvidence.metrics : {};
    return normalizeDomainScopeFingerprints(
        isPlainRecord(evidence.domain_scope_fingerprints)
            ? evidence.domain_scope_fingerprints
            : (isPlainRecord(preflightMetrics.domain_scope_fingerprints) ? preflightMetrics.domain_scope_fingerprints : null)
    );
}

/** The workspace moved on since the compile: the pass still holds for closeout evidence and accepted docs. */
function readChangedWorkspaceCompileReadiness(
    repoRoot: string,
    reviewsRoot: string,
    taskId: string,
    preflight: Record<string, unknown> | null,
    compiled: CompiledScope,
    expectedDomainScopeFingerprints: ReturnType<typeof normalizeDomainScopeFingerprints>,
    currentChangedFiles: readonly string[],
    workspaceSnapshotRequest: WorkspaceSnapshotRequest | undefined
): CompileReadiness {
    const { detectionSource, includeUntracked } = compiled;
    const currentDomainScopeFingerprints = expectedDomainScopeFingerprints
        ? buildCurrentDomainScopeFingerprints({
            repoRoot,
            detectionSource,
            includeUntracked,
            changedFiles: currentChangedFiles
        })
        : null;
    if (onlyNeutralCloseoutDomainChanged(expectedDomainScopeFingerprints, currentDomainScopeFingerprints)) {
        return {
            ready: true,
            reason: 'Compile gate evidence is current for implementation, test, docs, and config scope; only neutral closeout evidence changed.'
        };
    }
    const currentGitSnapshot = detectionSource === 'git_auto' ? null
        : readCurrentGitWorkspaceSnapshot(repoRoot, includeUntracked, workspaceSnapshotRequest);
    let files = detectionSource === 'git_auto' ? [...currentChangedFiles] : currentGitSnapshot?.changed_files;
    if (files && detectionSource === 'explicit_changed_files') {
        const { gitFiles, unchangedProtectedFiles } = readExplicitGitFiles(
            repoRoot, taskId, preflight ?? {}, compiled.authorizedFiles, files, currentGitSnapshot?.git_change_classification ?? null
        );
        files = gitFiles.filter(file => compiled.authorizedFiles.includes(file) || !unchangedProtectedFiles.has(file));
    } else if (files && currentGitSnapshot) {
        const foreign = foreignTaskFiles(repoRoot, taskId, compiled.authorizedFiles, files, currentGitSnapshot.git_change_classification);
        files = files.filter(file => !foreign.has(file));
    }
    const docsOnlyDeltaReadiness = files
        ? buildDocsOnlyDeltaReadiness(
            repoRoot,
            files,
            compiled.changedFiles,
            compiled.changedLinesTotal,
            includeUntracked,
            detectionSource,
            compiled.changedFilesSha256,
            compiled.contentSha256,
            getDocImpactDeclaredDocsUpdated(path.join(reviewsRoot, `${taskId}-doc-impact.json`)),
            expectedDomainScopeFingerprints,
            workspaceSnapshotRequest
        )
        : null;
    if (docsOnlyDeltaReadiness) {
        return {
            ready: true,
            reason: `Compile gate evidence is current after accepting ordinary docs-only updates for doc-impact. ${docsOnlyDeltaReadiness.reason}`
        };
    }
    return {
        ready: false,
        reason: 'Workspace changed after compile gate; rerun compile-gate before review preparation.'
    };
}

function fileExists(filePath: string): boolean {
    try {
        return fs.existsSync(filePath);
    } catch {
        return false;
    }
}
