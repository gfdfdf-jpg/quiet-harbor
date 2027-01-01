import { readGitIgnoredCandidates } from '../review-remediation/ignored-remediation-targets';
import { readTaskWorkspaceSnapshot } from '../workspace/task-workspace-scope';
import { countNextStepWork } from '../../core/next-step-measurement';
import { createInvocationReadMemoKey, memoizeInvocationRead } from '../../core/invocation-read-observation';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainRecord } from '../../core/records';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import { isCloseoutEvidencePath } from '../scope/closeout-evidence-paths';
import {
    buildDocsOnlyDeltaReadiness,
    getDocImpactDeclaredDocsUpdated,
    revertedDocsConflict,
    readCurrentGitWorkspaceSnapshot
} from '../scope/docs-only-delta-readiness';
import { joinOrchestratorPath, normalizePath, resolvePathInsideRepo } from '../shared/helpers';
import { getNoOpEvidence } from '../task-mode/no-op';
import { normalizeWorkspaceRelativePaths } from '../workspace/dirty-worktree-protection';
import {
    resolveWorkspaceSnapshotRequest,
    type WorkspaceSnapshotRequest
} from '../workspace/workspace-snapshot-cache';
import {
    getCurrentAuditTaskMode,
    hasAuditedCommandBesideProtectedBaseline,
    hasPreservedZeroDiffAuditWorkspace,
    readZeroDiffAuditConflicts,
    isCanonicalZeroDiffNoOpPreflight
} from './next-step-config-audit-scope';
import { compareExplicitGitScope, type TaskEntryFiles } from './next-step-explicit-git-scope';
import {
    filterSourceCheckoutGeneratedRuntimeArtifacts,
    getPreflightTriggers,
    getWorkflowConfigFileHashes
} from './next-step-preflight-file-evidence';
import { buildCurrentDomainScopeFingerprints, onlyNeutralCloseoutDomainChanged } from './next-step-readiness-domain-scope';
import { readRecordedPreflightScope, type RecordedPreflightScope } from './next-step-recorded-preflight-scope';
import { compareWorkspaceScope, type WorkspaceScopeComparison } from './next-step-workspace-scope-comparison';

export { findCoherentConfigAuditStart } from './next-step-config-audit-scope';
export {
    dirtyBaselineFileMatchesCurrent,
    filterSourceCheckoutGeneratedRuntimeArtifacts
} from './next-step-preflight-file-evidence';

export function hasAuthenticatedZeroDiffAuditScope(
    repoRoot: string,
    preflight: Record<string, unknown>,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): boolean {
    if (!hasPreservedZeroDiffAuditWorkspace(repoRoot, preflight, workspaceSnapshotRequest)) return false;
    try {
        const taskId = assertValidTaskId(String(preflight.task_id || ''));
        const canonicalPath = path.resolve(joinOrchestratorPath(repoRoot,
            path.join('runtime', 'reviews', `${taskId}-preflight.json`)));
        const noOp = getNoOpEvidence(repoRoot, taskId, '', canonicalPath);
        const boundPath = resolvePathInsideRepo(noOp.preflight_path || '', repoRoot, { enforceInside: true });
        if (noOp.classification !== 'ALREADY_DONE' || boundPath !== canonicalPath) return false;
        const taskMode = getCurrentAuditTaskMode(repoRoot, taskId);
        if (!readPreflightWorkspaceReadiness(repoRoot, preflight, {
            plannedChangedFiles: taskMode.planned_changed_files || [],
            dirtyWorkspaceBaselineChangedFiles: taskMode.dirty_workspace_baseline?.changed_files || [],
            dirtyWorkspaceBaselineFileHashes: Object.fromEntries(Object.entries(
                taskMode.dirty_workspace_baseline?.file_hashes || {}
            ).filter((entry): entry is [string, string] => (countNextStepWork('visit:next-step-preflight-workspace-readiness:event:299'), typeof entry[1] === 'string'))),
            allowDocsOnlyDelta: false, workspaceSnapshotRequest
        }).ready) return false;
        return hasAuditedCommandBesideProtectedBaseline(repoRoot, preflight,
            taskMode.dirty_workspace_baseline?.changed_files || [], []);
    } catch {
        return false;
    }
}

export interface PreflightWorkspaceReadiness {
    ready: boolean;
    reason: string;
    /**
     * True only when the current workspace was compared with the preflight's recorded scope fingerprints and matched
     * them exactly, with no accepted docs or closeout delta. Absent for any weaker readiness.
     */
    scopeFingerprintMatched?: boolean;
    currentChangedFiles?: string[];
    acceptedDocsOnlyDeltaFiles?: string[];
    acceptedCloseoutOnlyDeltaFiles?: string[];
    awaitingMaterializedPlannedScope?: boolean;
    pendingWorkspaceFiles?: string[];
}

export interface PreflightWorkspaceReadinessOptions {
    failedReviewType?: string | null;
    failedReviewVerdict?: string | null;
    docImpactPath?: string | null;
    allowDocsOnlyDelta?: boolean;
    plannedChangedFiles?: string[];
    dirtyWorkspaceBaselineChangedFiles?: string[];
    dirtyWorkspaceBaselineFileHashes?: Record<string, string>;
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest;
}

type PreflightWorkspaceReadinessPolicy = Pick<PreflightWorkspaceReadinessOptions,
    'failedReviewType' | 'failedReviewVerdict' | 'allowDocsOnlyDelta'>;
type PreflightWorkspaceReadinessInputs = Omit<PreflightWorkspaceReadinessOptions, keyof PreflightWorkspaceReadinessPolicy>;
type PreflightWorkspaceReadinessReader = (policy?: PreflightWorkspaceReadinessPolicy) => PreflightWorkspaceReadiness;

/** Compare only the document answer with the current task diff, including late files.
 * A stale answer needs doc-impact alone, even if completion is called directly. */
export function supportingDocsConflict(repoRoot: string, preflight: Record<string, unknown> | null,
    impact: Record<string, unknown> | null, currentDocs?: string[]): boolean {
    if (!preflight || impact?.outcome !== 'PASS') return false;
    if (revertedDocsConflict(repoRoot, preflight, impact)) return true;
    const declared = Array.isArray(impact.docs_updated) ? impact.docs_updated.map(normalizePath) : [];
    if (!declared.length && currentDocs?.length === 0) return false;
    if (!isPlainRecord(preflight.metrics) || !preflight.metrics.domain_scope_fingerprints) return false;
    if (!currentDocs) {
        // Anchor this task's visibility before the Git snapshot can encounter another task.
        const mode = getCurrentAuditTaskMode(repoRoot, String(preflight.task_id || ''));
        const scope = readPreflightWorkspaceReadiness(repoRoot, preflight, {
            plannedChangedFiles: mode.planned_changed_files,
            dirtyWorkspaceBaselineChangedFiles: mode.dirty_workspace_baseline?.changed_files
        });
        if (!scope.ready || !scope.currentChangedFiles) return false;
        currentDocs = scope.acceptedDocsOnlyDeltaFiles || [];
    }
    const original = new Set(Array.isArray(preflight.changed_files) ? preflight.changed_files.map(normalizePath) : []);
    if (currentDocs.some(file => !declared.includes(file))) return true;
    const missing = declared.filter(file => !original.has(file) && !currentDocs.includes(file) && !isCloseoutEvidencePath(file));
    if (!missing.length) return false;
    const ignored = readGitIgnoredCandidates(repoRoot, missing);
    return missing.some(file => {
        if (!ignored.get(file)?.ignored) return true;
        try {
            const target = resolvePathInsideRepo(file, repoRoot, { enforceInside: true });
            return !target || !fs.lstatSync(target).isFile();
        } catch { return true; }
    });
}

export function readPreflightWorkspaceReadiness(
    repoRoot: string,
    preflight: Record<string, unknown>,
    options: PreflightWorkspaceReadinessOptions = {}
): PreflightWorkspaceReadiness {
    return preparePreflightWorkspaceReadiness(repoRoot, preflight, options)(options);
}

/** Share policy-independent comparisons within the current authenticated read observation. */
export function createPreflightWorkspaceReadinessReader(
    repoRoot: string,
    preflight: Record<string, unknown>,
    options: PreflightWorkspaceReadinessInputs
): PreflightWorkspaceReadinessReader {
    const memo = createInvocationReadMemoKey<PreflightWorkspaceReadinessReader>('preflight-workspace-readiness');
    return (policy) => memoizeInvocationRead(memo, '',
        () => preparePreflightWorkspaceReadiness(repoRoot, preflight, options)).value(policy);
}

/**
 * A staged snapshot stays equal while its files are edited again, but tests and later gates read the edited files.
 * Closeout evidence never makes a preflight stale; ordinary docs do so only for a reader that accepts no docs delta.
 */
function readFilesEditedAfterStaging({ changedFiles, domainFingerprints }: RecordedPreflightScope,
    request: WorkspaceSnapshotRequest): { file: string; docs: boolean }[] {
    const candidates = changedFiles.filter((file) => !isCloseoutEvidencePath(file));
    if (candidates.length === 0 || !request.hasUnstagedChanges(candidates)) return [];
    const docs = new Set(domainFingerprints?.domains.docs.changed_files ?? []);
    return candidates.filter((file) => request.hasUnstagedChanges([file])).map((file) => ({ file, docs: docs.has(file) }));
}

function preparePreflightWorkspaceReadiness(
    repoRoot: string,
    preflight: Record<string, unknown>,
    options: PreflightWorkspaceReadinessInputs
): PreflightWorkspaceReadinessReader {
    const authenticatedWorkspaceSnapshotRequest = options.workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(repoRoot, options.workspaceSnapshotRequest)
        : undefined;
    const metrics = isPlainRecord(preflight.metrics) ? preflight.metrics : {};
    const expectedChangedLinesTotal = typeof metrics.changed_lines_total === 'number'
        ? metrics.changed_lines_total
        : Number(metrics.changed_lines_total);
    if (!Number.isFinite(expectedChangedLinesTotal) || expectedChangedLinesTotal < 0) {
        return () => ({
            ready: true,
            reason: 'Preflight workspace freshness cannot be checked because metrics.changed_lines_total is missing.'
        });
    }

    const detectionSource = String(preflight.detection_source || 'git_auto').trim() || 'git_auto';
    if (detectionSource.toLowerCase() === 'git_staged_only'
        && getPreflightTriggers(preflight).zero_diff_review_policy_refresh_allowed === true
        && isCanonicalZeroDiffNoOpPreflight(preflight)) {
        const extra = readZeroDiffAuditConflicts(repoRoot, preflight, options.workspaceSnapshotRequest);
        if (!extra || extra.length) return () => ({
            ready: false, ...(extra && { pendingWorkspaceFiles: extra }),
            reason: 'Staged zero-diff audit no longer matches the unchanged parent baseline, global workspace or authenticated frozen settings.'
        });
    }
    return compareWithCurrentWorkspace(repoRoot, preflight,
        readRecordedPreflightScope(preflight, detectionSource, expectedChangedLinesTotal), options, authenticatedWorkspaceSnapshotRequest);
}

/** Compares the recorded scope with the workspace once; each policy then decides which differences it accepts. */
function compareWithCurrentWorkspace(
    repoRoot: string,
    preflight: Record<string, unknown>,
    recorded: RecordedPreflightScope,
    options: PreflightWorkspaceReadinessInputs,
    authenticatedWorkspaceSnapshotRequest: WorkspaceSnapshotRequest | undefined
): PreflightWorkspaceReadinessReader {
    const { detectionSource, includeUntracked } = recorded;
    const entryFiles = readTaskEntryFiles(repoRoot, options);
    const currentScope = readTaskWorkspaceSnapshot(
        repoRoot, String(preflight.task_id || ''), detectionSource, includeUntracked, recorded.authorizedFiles,
        authenticatedWorkspaceSnapshotRequest
    );
    const workflowConfigFileHashes = getWorkflowConfigFileHashes(repoRoot, preflight);
    const comparison = compareWorkspaceScope(repoRoot, recorded, currentScope, workflowConfigFileHashes);
    const editedAfterStaging = detectionSource.toLowerCase().startsWith('git_staged_')
        ? readFilesEditedAfterStaging(recorded, resolveWorkspaceSnapshotRequest(repoRoot, options.workspaceSnapshotRequest))
        : [];
    const baseChangedFiles: string[] | undefined = Array.isArray(currentScope.changed_files)
        ? [...new Set([
            ...currentScope.changed_files.map((entry) => normalizePath(entry)).filter(Boolean),
            ...entryFiles.planned
        ])].sort()
        : undefined;
    return (policy = {}) => {
        const violations = [...comparison.violations];
        let currentChangedFiles = baseChangedFiles && [...baseChangedFiles];
        const readDocsOnlyDelta = (changedFiles: string[]) => policy.allowDocsOnlyDelta === false
            ? null : readDocsOnlyDeltaReadiness(repoRoot, recorded, comparison, changedFiles, options);
        const currentGitSnapshot = detectionSource.toLowerCase() === 'explicit_changed_files'
            ? readCurrentGitWorkspaceSnapshot(repoRoot, includeUntracked, options.workspaceSnapshotRequest)
            : null;
        if (currentGitSnapshot) {
            const gitScope = compareExplicitGitScope({
                repoRoot,
                preflight,
                recorded,
                entryFiles,
                scopeChangedFiles: currentScope.changed_files,
                scopeMatchesPreflight: violations.length === 0,
                workflowConfigFileHashes,
                includeFullRemediationScope: Boolean(readFailedReviewType(policy)),
                readDocsOnlyDelta
            }, currentGitSnapshot.changed_files, currentGitSnapshot.git_change_classification);
            if (gitScope.readiness) {
                return gitScope.readiness;
            }
            currentChangedFiles = gitScope.currentChangedFiles;
            violations.push(...gitScope.violations);
        }

        const staleStagedFiles = editedAfterStaging.filter(({ docs }) => !docs || policy.allowDocsOnlyDelta === false);
        if (staleStagedFiles.length > 0) {
            violations.push('the preflight classified staged files that were edited again without staging '
                + `[${staleStagedFiles.map(({ file }) => file).join(', ')}]`);
        }
        const docsOnlyDeltaReadiness = staleStagedFiles.length > 0 ? null : readDocsOnlyDelta(currentScope.changed_files);
        if (docsOnlyDeltaReadiness) {
            return docsOnlyDeltaReadiness;
        }

        if (violations.length === 0) {
            return {
                ready: true,
                reason: 'Preflight scope still matches the current workspace.',
                ...(recorded.contentSha256 && recorded.scopeSha256 && !comparison.ignoredWorkflowConfigOnlyDelta
                    ? { scopeFingerprintMatched: true } : {}),
                currentChangedFiles
            };
        }
        const acceptedCloseoutOnlyDeltaFiles = staleStagedFiles.length > 0
            ? null
            : readCloseoutOnlyDeltaFiles(repoRoot, recorded, currentScope.changed_files);
        return acceptedCloseoutOnlyDeltaFiles
            ? {
                ready: true,
                reason: 'Preflight scope is current for implementation, test, docs, and config; only neutral closeout evidence changed.',
                currentChangedFiles,
                acceptedCloseoutOnlyDeltaFiles
            }
            : { ready: false, reason: describeStaleScope(violations, policy), currentChangedFiles };
    };
}

function readTaskEntryFiles(repoRoot: string, options: PreflightWorkspaceReadinessInputs): TaskEntryFiles {
    return {
        planned: Array.isArray(options.plannedChangedFiles)
            ? filterSourceCheckoutGeneratedRuntimeArtifacts(repoRoot, options.plannedChangedFiles)
            : [],
        dirtyBaseline: normalizeWorkspaceRelativePaths(repoRoot, options.dirtyWorkspaceBaselineChangedFiles),
        dirtyBaselineHashes: options.dirtyWorkspaceBaselineFileHashes || {}
    };
}

function readDocsOnlyDeltaReadiness(
    repoRoot: string,
    recorded: RecordedPreflightScope,
    comparison: WorkspaceScopeComparison,
    changedFiles: string[],
    { docImpactPath, workspaceSnapshotRequest }: PreflightWorkspaceReadinessInputs
): PreflightWorkspaceReadiness | null {
    return buildDocsOnlyDeltaReadiness(
        repoRoot,
        changedFiles,
        recorded.changedFiles,
        comparison.comparableChangedLinesTotal,
        recorded.includeUntracked,
        recorded.detectionSource,
        comparison.comparableChangedFilesSha256,
        recorded.contentSha256,
        getDocImpactDeclaredDocsUpdated(docImpactPath),
        recorded.domainFingerprints,
        workspaceSnapshotRequest
    );
}

function readFailedReviewType(policy: PreflightWorkspaceReadinessPolicy): string {
    return String(policy.failedReviewType || '').trim();
}

function describeStaleScope(violations: readonly string[], policy: PreflightWorkspaceReadinessPolicy): string {
    const failedReviewType = readFailedReviewType(policy);
    const failedReviewNote = failedReviewType
        ? ` Stale failed review detected: '${failedReviewType}' previously recorded '${String(policy.failedReviewVerdict || 'FAILED').trim() || 'FAILED'}', but the workspace hash changed after that review.`
        : '';
    return `Preflight scope is stale before compile (${violations.join('; ')}).${failedReviewNote} Refresh classify-change for the current scope first.`;
}

/** The closeout files of both scopes when nothing else changed; null otherwise. */
function readCloseoutOnlyDeltaFiles(
    repoRoot: string,
    { detectionSource, includeUntracked, domainFingerprints }: RecordedPreflightScope,
    changedFiles: readonly string[]
): string[] | null {
    if (!domainFingerprints) {
        return null;
    }
    const current = buildCurrentDomainScopeFingerprints({ repoRoot, detectionSource, includeUntracked, changedFiles });
    return onlyNeutralCloseoutDomainChanged(domainFingerprints, current)
        ? [...new Set([
            ...domainFingerprints.domains.closeout.changed_files,
            ...current.domains.closeout.changed_files
        ])].sort()
        : null;
}
