import { normalizeGitChangeClassificationEvidence } from '../../core/git-change-classification';
import { splitNulRecords } from '../../core/git-path-output';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readStagedBlobFingerprints } from '../../core/staged-index-fingerprints';
import { DEFAULT_GIT_TIMEOUT_MS, spawnSyncWithTimeout } from '../../core/subprocess';
import { buildScopeContentFingerprint } from '../compile/compile-gate';
import { canonicalPathList } from '../shared/canonical-path-list';
import { toPosix } from '../shared/helpers';
import {
    getWorkspaceSnapshotCached,
    resolveWorkspaceSnapshotRequest,
    type WorkspaceSnapshot,
    type WorkspaceSnapshotRequest
} from '../workspace/workspace-snapshot-cache';
import {
    changedFilesSha256,
    normalizeChangedFiles,
    normalizeOptionalHash,
    readAuditedScopeFingerprint,
    readFinalCloseoutImplementationSummary,
    type AuditedScopeFingerprint
} from './task-audit-summary-audited-scope';

export interface StagedScopeDecision {
    blocked: boolean;
    reason: string;
}

function readFinalCloseoutAuditedScopeProvenance(finalCloseoutJsonPath: string, repoRoot: string): Record<string, unknown> | null {
    const implementationSummary = readFinalCloseoutImplementationSummary(finalCloseoutJsonPath, repoRoot);
    const provenance = implementationSummary?.audited_scope_provenance;
    return provenance && typeof provenance === 'object' && !Array.isArray(provenance)
        ? provenance as Record<string, unknown>
        : null;
}

function isStagedScopeProvenance(provenance: Record<string, unknown> | null): provenance is Record<string, unknown> {
    if (!provenance) {
        return false;
    }
    if (provenance.use_staged === true) {
        return true;
    }
    const detectionSource = String(provenance.detection_source || '').trim().toLowerCase();
    return detectionSource === 'git_staged_only' || detectionSource === 'git_staged_plus_untracked';
}

function readUnstagedChangedFiles(repoRoot: string, auditedFiles: string[]): string[] {
    if (auditedFiles.length === 0) {
        return [];
    }
    const result = spawnSyncWithTimeout('git', [
        '-C',
        String(repoRoot),
        '--literal-pathspecs',
        'diff',
        '--name-only',
        '-z',
        '--diff-filter=ACDMRTUXB',
        '--',
        ...auditedFiles
    ], {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024
    });
    if (result.status !== 0 || result.timedOut || result.error) {
        const reason = result.timedOut
            ? `git diff timed out after ${DEFAULT_GIT_TIMEOUT_MS}ms`
            : result.error
                ? String(result.error)
                : String(result.stderr || result.stdout || `exit status ${result.status}`).trim();
        throw new Error(reason);
    }
    return canonicalPathList(splitNulRecords(String(result.stdout || ''))
        .map((entry) => (countNextStepWork('visit:task-audit-summary-drift:event:159'), toPosix(entry.trim())))
        .filter(Boolean));
}

function evaluateCloseoutExtraScope(options: {
    repoRoot: string;
    provenance: Record<string, unknown> | null;
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest;
}): StagedScopeDecision | null {
    const authenticatedWorkspaceSnapshotRequest = options.workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(options.repoRoot, options.workspaceSnapshotRequest)
        : undefined;
    const extraScope = options.provenance?.closeout_extra_scope;
    if (!extraScope || typeof extraScope !== 'object' || Array.isArray(extraScope)) {
        return null;
    }
    const extraRecord = extraScope as Record<string, unknown>;
    const extraFiles = normalizeChangedFiles(extraRecord.changed_files);
    if (extraFiles.length === 0) {
        return null;
    }
    const expectedChangedFilesSha256 = normalizeOptionalHash(extraRecord.changed_files_sha256);
    const expectedScopeContentSha256 = normalizeOptionalHash(extraRecord.scope_content_sha256);
    if (!expectedChangedFilesSha256 || !expectedScopeContentSha256) {
        return { blocked: true, reason: 'Audited closeout extra scope is missing valid list or content hashes.' };
    }

    let currentExtraSnapshot: AuditedScopeFingerprint;
    try {
        currentExtraSnapshot = readAuditedScopeFingerprint(
            options.repoRoot, extraFiles, extraRecord, authenticatedWorkspaceSnapshotRequest
        );
    } catch (error) {
        return {
            blocked: true,
            reason:
                'Unable to inspect audited closeout extra scope: ' +
                `${error instanceof Error ? error.message : String(error)}.`
        };
    }

    const violations = [
        expectedChangedFilesSha256 && currentExtraSnapshot.changed_files_sha256 !== expectedChangedFilesSha256
            ? 'closeout extra changed_files_sha256 differs from materialized final closeout'
            : '',
        expectedScopeContentSha256 && currentExtraSnapshot.scope_content_sha256 !== expectedScopeContentSha256
            ? 'closeout extra scope_content_sha256 differs from materialized final closeout'
            : ''
    ].filter(Boolean);
    if (violations.length === 0) {
        return { blocked: false, reason: 'Audited closeout extra scope still matches after DONE.' };
    }
    return {
        blocked: true,
        reason:
            'Work after completion changed audited closeout extra scope: ' +
            `${extraFiles.join(', ')} (${violations.join('; ')}).`
    };
}

function isAuthenticatedHistoricalStagedHeader(options: {
    implementationSummary: Record<string, unknown> | null;
    implementationFiles: string[];
    auditedFiles: string[];
    preflight?: Record<string, unknown> | null;
}): boolean {
    const metrics = options.preflight?.metrics;
    if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return false;
    const preflightMetrics = metrics as Record<string, unknown>;
    const preflightFiles = normalizeChangedFiles(options.preflight?.changed_files);
    const recordedFiles = normalizeChangedFiles(options.implementationSummary?.changed_files);
    const implementationHash = changedFilesSha256(options.implementationFiles);
    // Earlier staged headers bind the reviewed index subset; extras have their own full hashes.
    return Array.isArray(options.implementationSummary?.changed_files)
        && recordedFiles.length === options.auditedFiles.length
        && recordedFiles.every((entry, index) => entry === options.auditedFiles[index])
        && preflightFiles.length === options.implementationFiles.length
        && preflightFiles.every((entry, index) => entry === options.implementationFiles[index])
        && normalizeOptionalHash(options.implementationSummary?.changed_files_sha256) === implementationHash
        && normalizeOptionalHash(preflightMetrics.changed_files_sha256) === implementationHash
        && normalizeOptionalHash(options.implementationSummary?.scope_content_sha256)
            === normalizeOptionalHash(preflightMetrics.scope_content_sha256);
}

function readHistoricalStagedContentFingerprint(options: {
    repoRoot: string;
    detectionSource: string;
    implementationFiles: string[];
    expectedContentSha256: string;
    verifyNewlyStaged?: boolean;
    preflight?: Record<string, unknown> | null;
}): string | null {
    if (options.detectionSource !== 'git_staged_plus_untracked') {
        return buildScopeContentFingerprint(options.repoRoot, options.detectionSource, options.implementationFiles);
    }
    const classification = normalizeGitChangeClassificationEvidence(options.preflight?.git_change_classification);
    const metrics = options.preflight?.metrics as Record<string, unknown> | undefined;
    if (!classification || options.preflight?.detection_source !== options.detectionSource
        || normalizeOptionalHash(metrics?.changed_files_sha256) !== changedFilesSha256(options.implementationFiles)
        || normalizeOptionalHash(metrics?.scope_content_sha256) !== options.expectedContentSha256) return null;
    const untrackedFiles = normalizeChangedFiles(classification.untracked_files);
    const stagedFiles = normalizeChangedFiles(classification.staged_files);
    const originalFiles = canonicalPathList([...stagedFiles, ...untrackedFiles]);
    if (stagedFiles.length + untrackedFiles.length !== originalFiles.length
        || changedFilesSha256(originalFiles) !== changedFilesSha256(options.implementationFiles)
        || changedFilesSha256(normalizeChangedFiles(classification.effective_changed_files))
            !== changedFilesSha256(options.implementationFiles)) return null;
    // Untracked regular files were reviewed as 100644. Git diff already checked their worktree content.
    const index = readStagedBlobFingerprints(options.repoRoot, options.verifyNewlyStaged ? originalFiles : stagedFiles);
    for (const file of untrackedFiles) {
        const entry = index.get(file);
        if (entry && !entry.startsWith('staged:100644:')) return null;
        index.delete(file);
    }
    return buildScopeContentFingerprint(options.repoRoot, options.detectionSource, options.implementationFiles, index);
}

/** A missing report must not let a commit replace a recorded preflight hash with today's content. */
export function checkUnpublishedCommitScope(
    repoRoot: string, implementationFiles: string[], preflight: Record<string, unknown> | null
): string | null {
    const metrics = preflight?.metrics;
    const expected = isPlainRecord(metrics) ? normalizeOptionalHash(metrics.scope_content_sha256) : null;
    if (!expected || !implementationFiles.length) return null;
    const detectionSource = String(preflight?.detection_source || 'explicit_changed_files');
    try {
        if (detectionSource === 'git_staged_only' || detectionSource === 'git_staged_plus_untracked') {
            const unstaged = evaluateUnstagedImplementation(repoRoot, implementationFiles);
            if (unstaged) return unstaged.reason;
        }
        if (buildScopeContentFingerprint(repoRoot, detectionSource, implementationFiles) === expected) return null;
        if (detectionSource === 'git_staged_plus_untracked' && readHistoricalStagedContentFingerprint({
            repoRoot, detectionSource, implementationFiles, expectedContentSha256: expected, preflight, verifyNewlyStaged: true
        }) === expected) return null;
        return 'Work after completion changed audited implementation content: scope_content_sha256 differs from completed preflight.';
    } catch (error) {
        return `Unable to inspect the completed preflight scope: ${error instanceof Error ? error.message : String(error)}.`;
    }
}

interface StagedImplementation {
    files: string[];
    changedFilesSha256: string;
    contentSha256: string;
    detectionSource: string;
    includeUntracked: boolean;
}

/** The staged files as the closeout recorded them; null when its hashes or the audited list disagree with them. */
function authenticateStagedImplementation(
    files: string[],
    auditedFiles: string[],
    provenance: Record<string, unknown>,
    implementationSummary: Record<string, unknown> | null
): StagedImplementation | null {
    const expectedChangedFilesSha256 = normalizeOptionalHash(provenance.changed_files_sha256);
    const expectedScopeContentSha256 = normalizeOptionalHash(provenance.scope_content_sha256);
    const extraScope = provenance.closeout_extra_scope;
    const extraFiles = isPlainRecord(extraScope) ? normalizeChangedFiles(extraScope.changed_files) : [];
    const combinedFiles = canonicalPathList([...files, ...extraFiles]);
    if (!expectedChangedFilesSha256 || !expectedScopeContentSha256
        || normalizeOptionalHash(implementationSummary?.scope_content_sha256) !== expectedScopeContentSha256
        || changedFilesSha256(files) !== expectedChangedFilesSha256
        || combinedFiles.length !== auditedFiles.length
        || !combinedFiles.every((entry, index) => entry === auditedFiles[index])) {
        return null;
    }
    const detectionSource = String(provenance.detection_source || 'git_staged_only').trim().toLowerCase() || 'git_staged_only';
    return {
        files,
        changedFilesSha256: expectedChangedFilesSha256,
        contentSha256: expectedScopeContentSha256,
        detectionSource,
        includeUntracked: typeof provenance.include_untracked === 'boolean'
            ? provenance.include_untracked
            : detectionSource !== 'git_staged_only'
    };
}

function evaluateUnstagedImplementation(repoRoot: string, implementationFiles: string[]): StagedScopeDecision | null {
    let unstagedChangedFiles: string[];
    try {
        unstagedChangedFiles = readUnstagedChangedFiles(repoRoot, implementationFiles);
    } catch (error) {
        return {
            blocked: true,
            reason:
                'Unable to inspect the audited staged scope for the completed task closeout: ' +
                `${error instanceof Error ? error.message : String(error)}.`
        };
    }
    return unstagedChangedFiles.length > 0
        ? {
            blocked: true,
            reason:
                'Work after completion changed audited staged implementation content: ' +
                `${unstagedChangedFiles.join(', ')}.`
        }
        : null;
}

/** All audited files in the worktree. A historical closeout has no worktree binding, so its index content is read as well. */
function evaluateCompleteStagedScope(options: {
    repoRoot: string;
    auditedFiles: string[];
    implementation: StagedImplementation;
    implementationSummary: Record<string, unknown> | null;
    preflight?: Record<string, unknown> | null;
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest;
}): { blocked: true; reason: string } | { blocked: false; historicalIndexChanged: boolean } {
    const { repoRoot, auditedFiles, implementation, implementationSummary, preflight } = options;
    const hasWorktreeBinding = implementationSummary?.worktree_scope_content_sha256 !== undefined;
    const historicalHeaderIsAuthenticated = !hasWorktreeBinding && isAuthenticatedHistoricalStagedHeader({
        implementationSummary, implementationFiles: implementation.files, auditedFiles, preflight
    });
    const expectedWorktreeContentSha256 = normalizeOptionalHash(implementationSummary?.worktree_scope_content_sha256);
    let currentAuditedScope: AuditedScopeFingerprint;
    let historicalIndexContentSha256: string | null;
    try {
        currentAuditedScope = readAuditedScopeFingerprint(
            repoRoot, auditedFiles, implementationSummary, options.workspaceSnapshotRequest
        );
        historicalIndexContentSha256 = hasWorktreeBinding ? null : readHistoricalStagedContentFingerprint({
            repoRoot, detectionSource: implementation.detectionSource, implementationFiles: implementation.files,
            expectedContentSha256: implementation.contentSha256, preflight
        });
    } catch (error) {
        return {
            blocked: true,
            reason: 'Unable to authenticate complete audited staged scope: ' +
                `${error instanceof Error ? error.message : String(error)}.`
        };
    }
    if ((!currentAuditedScope.changed_files_sha256
        || currentAuditedScope.changed_files_sha256 !== normalizeOptionalHash(implementationSummary?.changed_files_sha256))
            && !historicalHeaderIsAuthenticated
        || (hasWorktreeBinding && (!expectedWorktreeContentSha256
            || currentAuditedScope.scope_content_sha256 !== expectedWorktreeContentSha256))) {
        return {
            blocked: true,
            reason: 'Work after completion changed complete audited staged scope list or content hashes: ' +
                `${auditedFiles.join(', ')}.`
        };
    }
    return {
        blocked: false,
        historicalIndexChanged: !hasWorktreeBinding && historicalIndexContentSha256 !== implementation.contentSha256
    };
}

/** The staged files after DONE: still in the index as recorded, or committed unchanged once the index is empty. */
function evaluateStagedIndex(options: {
    repoRoot: string;
    implementation: StagedImplementation;
    preflight?: Record<string, unknown> | null;
    hasUncommittedFiles: boolean;
    historicalIndexChanged: boolean;
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest;
}): StagedScopeDecision {
    const { implementation, historicalIndexChanged, workspaceSnapshotRequest } = options;
    const { detectionSource, includeUntracked } = implementation;
    let stagedSnapshot: WorkspaceSnapshot;
    let contentSha256: string | null;
    try {
        stagedSnapshot = workspaceSnapshotRequest
            ? workspaceSnapshotRequest.read(detectionSource, includeUntracked, [])
            : getWorkspaceSnapshotCached(options.repoRoot, detectionSource, includeUntracked, [], {
                noCache: true,
                readOnly: true
            });
        contentSha256 = normalizeOptionalHash(stagedSnapshot.scope_content_sha256);
        if (detectionSource === 'git_staged_plus_untracked' && contentSha256 !== implementation.contentSha256
            && normalizeOptionalHash(stagedSnapshot.changed_files_sha256) === implementation.changedFilesSha256) {
            contentSha256 = readHistoricalStagedContentFingerprint({
                repoRoot: options.repoRoot, detectionSource, implementationFiles: implementation.files,
                expectedContentSha256: implementation.contentSha256, preflight: options.preflight, verifyNewlyStaged: true
            });
        }
    } catch (error) {
        return {
            blocked: true,
            reason:
                'Unable to inspect audited staged scope for the completed task closeout: ' +
                `${error instanceof Error ? error.message : String(error)}.`
        };
    }

    if (stagedSnapshot.changed_files.length === 0) {
        if (!options.hasUncommittedFiles) {
            return {
                blocked: historicalIndexChanged,
                reason: historicalIndexChanged
                    ? 'Work after completion changed historical audited staged index content.'
                    : 'Audited staged scope has been committed unchanged after DONE.'
            };
        }
        return {
            blocked: true,
            reason:
                'Work after completion changed audited staged implementation content: ' +
                `${implementation.files.join(', ')}.`
        };
    }

    const stagedViolations = [
        normalizeOptionalHash(stagedSnapshot.changed_files_sha256) !== implementation.changedFilesSha256
            ? 'staged changed_files_sha256 differs from completed preflight'
            : '',
        contentSha256 !== implementation.contentSha256
            ? 'staged scope_content_sha256 differs from completed preflight'
            : ''
    ].filter(Boolean);
    return stagedViolations.length > 0
        ? {
            blocked: true,
            reason:
                'Work after completion changed audited staged implementation content: ' +
                `${implementation.files.join(', ')} (${stagedViolations.join('; ')}).`
        }
        : { blocked: false, reason: 'Audited staged scope still matches the completed preflight after DONE.' };
}

export function evaluateStagedAuditedScope(options: {
    repoRoot: string;
    auditedFiles: string[];
    currentChangedFiles: string[];
    finalCloseoutJsonPath: string;
    preflight?: Record<string, unknown> | null;
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest;
}): StagedScopeDecision | null {
    const { repoRoot, finalCloseoutJsonPath, preflight } = options;
    const workspaceSnapshotRequest = options.workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(repoRoot, options.workspaceSnapshotRequest)
        : undefined;
    const provenance = readFinalCloseoutAuditedScopeProvenance(finalCloseoutJsonPath, repoRoot);
    if (!isStagedScopeProvenance(provenance)) {
        return null;
    }

    const implementationFiles = normalizeChangedFiles(provenance.changed_files);
    const auditedFiles = normalizeChangedFiles(options.auditedFiles);
    const implementationSummary = readFinalCloseoutImplementationSummary(finalCloseoutJsonPath, repoRoot);
    const implementation = authenticateStagedImplementation(
        implementationFiles, auditedFiles, provenance, implementationSummary
    );
    if (!implementation) {
        return {
            blocked: true,
            reason:
                'Work after completion changed audited staged scope file identity: ' +
                `${implementationFiles.join(', ')}.`
        };
    }

    const unstagedDecision = evaluateUnstagedImplementation(repoRoot, implementationFiles);
    if (unstagedDecision) {
        return unstagedDecision;
    }
    const extraScopeDecision = evaluateCloseoutExtraScope({ repoRoot, provenance, workspaceSnapshotRequest });
    if (extraScopeDecision?.blocked) {
        return extraScopeDecision;
    }
    const completeScope = evaluateCompleteStagedScope({
        repoRoot, auditedFiles, implementation, implementationSummary, preflight, workspaceSnapshotRequest
    });
    if (completeScope.blocked) {
        return completeScope;
    }
    const implementationSet = new Set(implementationFiles);
    const indexDecision = evaluateStagedIndex({
        repoRoot,
        implementation,
        preflight,
        hasUncommittedFiles: options.currentChangedFiles.some((entry) => implementationSet.has(toPosix(entry))),
        historicalIndexChanged: completeScope.historicalIndexChanged,
        workspaceSnapshotRequest
    });
    return indexDecision.blocked ? indexDecision : extraScopeDecision ?? indexDecision;
}
