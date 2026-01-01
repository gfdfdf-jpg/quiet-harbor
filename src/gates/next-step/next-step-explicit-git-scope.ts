import type { GitChangeClassificationEvidence } from '../../core/git-change-classification';
import { isDependencyManifestLockfileRelatedToAny } from '../scope/dependency-manifest-lockfile-scope';
import { describePathList, stringSha256 } from '../scope/docs-only-delta-readiness';
import {
    isOrchestratorSourceCheckout,
    isWorkflowConfigControlPlanePath
} from '../protected-control-plane/protected-control-plane';
import { isSourceCheckoutGeneratedRuntimeArtifactPath } from '../shared/generated-runtime-artifacts';
import { normalizePath } from '../shared/helpers';
import { foreignTaskFiles } from '../workspace/task-workspace-scope';
import { excludeControlPlaneFiles } from '../workspace/task-baseline-drift';
import { hasAuditedCommandBesideProtectedBaseline } from './next-step-config-audit-scope';
import {
    dirtyBaselineFileMatchesCurrent,
    getTriggerPathList,
    getUnchangedProtectedDirtyWorkspaceFiles,
    type WorkflowConfigFileHashes
} from './next-step-preflight-file-evidence';
import type { PreflightWorkspaceReadiness } from './next-step-preflight-workspace-readiness';
import { readGitIgnoredPathSet } from './next-step-protected-scope';
import type { RecordedPreflightScope } from './next-step-recorded-preflight-scope';
import { mergeTaskOwnedMetadataRefreshFiles } from './next-step-task-owned-metadata';
import {
    describeIgnoredWorkflowConfigFiles,
    getIgnoredConfigDomainViolations,
    getIgnoredConfigHashViolations,
    sameSortedStringList
} from './next-step-workspace-scope-comparison';

/** The files of the task-mode entry that the comparison with the Git workspace needs. */
export interface TaskEntryFiles {
    planned: string[];
    dirtyBaseline: string[];
    dirtyBaselineHashes: Record<string, string>;
}

export interface ExplicitGitScopeInputs {
    repoRoot: string;
    preflight: Record<string, unknown>;
    recorded: RecordedPreflightScope;
    entryFiles: TaskEntryFiles;
    /** The files of the recorded scope that differ in the workspace now. */
    scopeChangedFiles: readonly string[];
    scopeMatchesPreflight: boolean;
    workflowConfigFileHashes: WorkflowConfigFileHashes;
    /** A failed review's fix is compared with every file it changed, not only with the planned ones. */
    includeFullRemediationScope: boolean;
    readDocsOnlyDelta: (changedFiles: string[]) => PreflightWorkspaceReadiness | null;
}

/** Either a finished readiness, or the task's files in the Git workspace and how they contradict the preflight. */
type ExplicitGitScopeResult =
    | { readiness: PreflightWorkspaceReadiness }
    | { readiness: null; currentChangedFiles: string[]; violations: string[] };

/** An explicit file list can miss task files, so it is also compared with the whole Git workspace. */
export function compareExplicitGitScope(
    inputs: ExplicitGitScopeInputs,
    gitChangedFiles: readonly string[], classification: GitChangeClassificationEvidence | null
): ExplicitGitScopeResult {
    const { repoRoot, preflight, recorded } = inputs;
    const { gitFiles, unchangedProtectedFiles } = readExplicitGitFiles(
        repoRoot, String(preflight.task_id || ''), preflight, [...recorded.authorizedFiles, ...inputs.entryFiles.planned],
        gitChangedFiles, classification
    );
    const underscoped = readUnderscopedConfigReadiness(inputs, gitFiles, unchangedProtectedFiles);
    if (underscoped) {
        return { readiness: underscoped };
    }
    const taskFiles = selectTaskGitFiles(inputs, gitFiles, unchangedProtectedFiles);
    const { currentChangedFiles, comparableFiles } = taskFiles;
    if (taskFiles.awaitingMaterializedPlannedScope) {
        return {
            readiness: {
                ready: false,
                reason:
                    `Preflight was classified from planned --changed-file hints ${describePathList(recorded.authorizedFiles)}, ` +
                    'but the current git workspace has no materialized diff for that planned scope. ' +
                    'Implement the task within the current scope or expand it for related files. Rerun next-step to refresh classify-change for the real workspace diff before compile/review.',
                currentChangedFiles,
                awaitingMaterializedPlannedScope: true
            }
        };
    }
    const docsOnlyDeltaReadiness = inputs.readDocsOnlyDelta(comparableFiles);
    if (docsOnlyDeltaReadiness) {
        return { readiness: docsOnlyDeltaReadiness };
    }
    return {
        readiness: null,
        currentChangedFiles,
        violations: getGitScopeViolations(inputs, comparableFiles, unchangedProtectedFiles)
    };
}

/** Preflight and compile must compare documentation against the same task's files. */
export function readExplicitGitFiles(
    repoRoot: string, taskId: string, preflight: Record<string, unknown>, declared: readonly string[], changed: readonly string[],
    classification: GitChangeClassificationEvidence | null
): { gitFiles: string[]; unchangedProtectedFiles: Set<string> } {
    const known = new Set(declared);
    const unchangedProtectedFiles = getUnchangedProtectedDirtyWorkspaceFiles(repoRoot, preflight);
    const outside = getTriggerPathList(repoRoot, preflight, 'dirty_workspace_protected_files')
        .filter(file => !known.has(file) && !unchangedProtectedFiles.has(file));
    const foreign = new Set(excludeControlPlaneFiles(repoRoot, outside));
    const files = changed.map(file => normalizePath(file)).filter(Boolean);
    for (const file of foreignTaskFiles(repoRoot, taskId, declared, files, classification)) foreign.add(file);
    const gitFiles = files.filter(file => !foreign.has(file)
        && !isSourceCheckoutGeneratedRuntimeArtifactPath(file, isOrchestratorSourceCheckout(repoRoot)));
    return { gitFiles, unchangedProtectedFiles };
}

/** A workflow-config preflight must cover the dirty baseline, unless an audited command change explains the config. */
function readUnderscopedConfigReadiness(
    { repoRoot, preflight, recorded, scopeMatchesPreflight }: ExplicitGitScopeInputs,
    gitFiles: string[],
    unchangedProtectedFiles: ReadonlySet<string>
): PreflightWorkspaceReadiness | null {
    const preflightSet = new Set(recorded.authorizedFiles);
    const changedWorkflowConfigFiles = getTriggerPathList(repoRoot, preflight, 'changed_workflow_config_files');
    const uncoveredDirtyBaselineFiles = gitFiles.filter((entry) => (
        unchangedProtectedFiles.has(entry) && !preflightSet.has(entry)
    ));
    if (changedWorkflowConfigFiles.length === 0 || uncoveredDirtyBaselineFiles.length === 0
        || (scopeMatchesPreflight && hasAuditedCommandBesideProtectedBaseline(
            repoRoot, preflight, uncoveredDirtyBaselineFiles, changedWorkflowConfigFiles
        ))) {
        return null;
    }
    return {
        ready: false,
        reason:
            'Protected workflow-config preflight is underscoped: current workspace still contains dirty-baseline files outside the preflight file set ' +
            `${describePathList(uncoveredDirtyBaselineFiles)} while workflow-config files ${describePathList(changedWorkflowConfigFiles)} are in scope. ` +
            'Refresh classify-change with the full current workspace diff before compile/review so source, test, docs, and workflow-config changes share one audited preflight.',
        currentChangedFiles: gitFiles
    };
}

/** Leaves out of the Git workspace what was dirty before the task and has not changed since. */
function selectTaskGitFiles(
    { repoRoot, preflight, recorded, entryFiles, scopeChangedFiles, includeFullRemediationScope }: ExplicitGitScopeInputs,
    gitFiles: readonly string[],
    unchangedProtectedFiles: ReadonlySet<string>
): { currentChangedFiles: string[]; comparableFiles: string[]; awaitingMaterializedPlannedScope: boolean } {
    const plannedSet = new Set(entryFiles.planned);
    const preflightUsesOnlyPlannedScope = plannedSet.size > 0
        && recorded.authorizedFiles.length > 0
        && recorded.authorizedFiles.every((entry) => (
            plannedSet.has(entry) || isRelatedToPlannedScope(entry, entryFiles.planned)
        ));
    const dirtyBaselineSet = new Set([
        ...entryFiles.dirtyBaseline,
        ...getTriggerPathList(repoRoot, preflight, 'dirty_workspace_baseline_changed_files')
    ]);
    const unchangedDirtyBaselineSet = new Set(
        [...dirtyBaselineSet].filter((entry) => (
            dirtyBaselineFileMatchesCurrent(repoRoot, entry, entryFiles.dirtyBaselineHashes)
        ))
    );
    const unprotectedFiles = mergeTaskOwnedMetadataRefreshFiles(
        gitFiles,
        [
            ...scopeChangedFiles,
            ...[...dirtyBaselineSet].filter((entry) => !unchangedDirtyBaselineSet.has(entry))
        ]
    ).filter((entry) => !unchangedProtectedFiles.has(entry));
    const hasPlannedScopeDiff = unprotectedFiles.some((entry) => (
        plannedSet.has(entry)
            || (!dirtyBaselineSet.has(entry) && isRelatedToPlannedScope(entry, entryFiles.planned))
    ));
    const compareOnlyPlannedScope = !includeFullRemediationScope && preflightUsesOnlyPlannedScope && hasPlannedScopeDiff;
    const taskFiles = unprotectedFiles.filter((entry) => (
        (!includeFullRemediationScope && !compareOnlyPlannedScope)
            || plannedSet.has(entry)
            || !unchangedDirtyBaselineSet.has(entry)
    ));
    const taskFileSet = new Set(taskFiles);
    const comparablePlannedChangedFiles = entryFiles.planned.filter((entry) => (
        !dirtyBaselineSet.has(entry)
            || taskFileSet.has(entry)
            || isWorkflowConfigControlPlanePath(entry)
    ));
    const currentChangedFiles = [...new Set([
        ...taskFiles,
        ...(recorded.hasActualChangedFiles ? [] : comparablePlannedChangedFiles)
    ])].sort();
    return {
        currentChangedFiles,
        comparableFiles: preflightUsesOnlyPlannedScope ? currentChangedFiles : taskFiles,
        awaitingMaterializedPlannedScope: !recorded.hasActualChangedFiles
            && preflightUsesOnlyPlannedScope
            && !hasPlannedScopeDiff
            && dirtyBaselineSet.size === 0
    };
}

function getGitScopeViolations(
    { repoRoot, recorded, workflowConfigFileHashes }: ExplicitGitScopeInputs,
    currentFiles: string[],
    unchangedProtectedFiles: ReadonlySet<string>
): string[] {
    const currentFileSet = new Set(currentFiles);
    const expectedFiles = recorded.hasActualChangedFiles ? recorded.actualChangedFiles : recorded.authorizedFiles;
    const expectedFileSet = new Set(expectedFiles);
    // Explicit classification can authenticate intentionally generated files that Git ignores
    // (for example source-checkout dist/src launcher output). Their content freshness was already
    // checked against the recorded scope, so their absence from the ordinary Git snapshot is expected.
    // Ignore evidence is consumed only for expected paths missing from the fresh Git snapshot.
    // When all expected paths are present, every possible result would be discarded below.
    const hasMissingExpectedFiles = expectedFiles.some((entry) => !currentFileSet.has(entry));
    const ignoredExplicitFiles = hasMissingExpectedFiles
        ? [...readGitIgnoredPathSet(repoRoot, expectedFiles)]
            .filter((entry) => !currentFileSet.has(entry))
        : [];
    const ignoredWorkflowConfigFiles = expectedFiles.filter((entry) => (
        isWorkflowConfigControlPlanePath(entry) && !currentFileSet.has(entry)
    ));
    const ignoredExpectedFileSet = new Set([
        ...ignoredExplicitFiles,
        ...ignoredWorkflowConfigFiles
    ]);
    const filesExpectedInGit = expectedFiles.filter((entry) => !ignoredExpectedFileSet.has(entry));
    const ignoredExpectedOnlyDelta = ignoredExpectedFileSet.size > 0
        && sameSortedStringList(filesExpectedInGit, currentFiles);
    const ignoredWorkflowConfigOnlyDelta = ignoredWorkflowConfigFiles.length > 0
        && ignoredExpectedOnlyDelta;
    const comparableExpectedFiles = ignoredExpectedOnlyDelta ? filesExpectedInGit : expectedFiles;

    const violations: string[] = [];
    if (ignoredWorkflowConfigOnlyDelta && recorded.domainFingerprints) {
        violations.push(...getIgnoredConfigDomainViolations(repoRoot, recorded, recorded.domainFingerprints, currentFiles));
    }
    if (ignoredWorkflowConfigOnlyDelta) {
        violations.push(...getIgnoredConfigHashViolations(repoRoot, ignoredWorkflowConfigFiles, workflowConfigFileHashes));
    }
    if (stringSha256(currentFiles.join('\n')) !== stringSha256(comparableExpectedFiles.join('\n'))) {
        const missingFromPreflight = currentFiles.filter((entry) => !expectedFileSet.has(entry));
        const noLongerCurrent = comparableExpectedFiles.filter((entry) => !currentFileSet.has(entry));
        const ignoredProtectedNote = unchangedProtectedFiles.size > 0
            ? `; ignored unchanged dirty-baseline files: ${describePathList([...unchangedProtectedFiles])}`
            : '';
        const ignoredWorkflowConfigNote = describeIgnoredWorkflowConfigFiles(
            ignoredWorkflowConfigOnlyDelta ? ignoredWorkflowConfigFiles : []
        );
        const ignoredExplicitNote = ignoredExplicitFiles.length > 0
            ? `; ignored explicitly authorized Git-ignored files: ${describePathList(ignoredExplicitFiles)}`
            : '';
        violations.push(
            `stale preflight ${recorded.hasActualChangedFiles ? 'actual-diff' : 'authorized'} file set ${describePathList(expectedFiles)} differs from current git snapshot ${describePathList(currentFiles)}` +
            `; missing from preflight: ${describePathList(missingFromPreflight)}` +
            `; no longer current: ${describePathList(noLongerCurrent)}${ignoredProtectedNote}${ignoredWorkflowConfigNote}${ignoredExplicitNote}`
        );
    }
    return violations;
}

function isDistRuntimeOutputRelatedToPlannedSource(changedFile: string, plannedChangedFiles: readonly string[]): boolean {
    const normalizedChangedFile = normalizePath(changedFile);
    if (!normalizedChangedFile.startsWith('dist/src/') || !normalizedChangedFile.endsWith('.js')) {
        return false;
    }
    const sourceCandidate = `src/${normalizedChangedFile.slice('dist/src/'.length).replace(/\.js$/u, '.ts')}`;
    return plannedChangedFiles.some((plannedFile) => normalizePath(plannedFile) === sourceCandidate);
}

function isRelatedToPlannedScope(changedFile: string, plannedChangedFiles: readonly string[]): boolean {
    if (isDependencyManifestLockfileRelatedToAny(changedFile, plannedChangedFiles)) {
        return true;
    }
    if (isDistRuntimeOutputRelatedToPlannedSource(changedFile, plannedChangedFiles)) {
        return true;
    }
    const normalizedChangedFile = normalizePath(changedFile);
    const [changedTopLevel] = normalizedChangedFile.split('/');
    if (!changedTopLevel || normalizedChangedFile === changedTopLevel) {
        return false;
    }
    return plannedChangedFiles.some((plannedFile) => {
        const normalizedPlannedFile = normalizePath(plannedFile);
        const [plannedTopLevel] = normalizedPlannedFile.split('/');
        const plannedDirectory = normalizedPlannedFile.split('/').slice(1, -1).join('/');
        if (
            changedTopLevel === 'tests'
            && plannedTopLevel === 'src'
            && plannedDirectory
            && normalizedChangedFile.includes(`/${plannedDirectory}/`)
        ) {
            return true;
        }
        return Boolean(plannedTopLevel)
            && normalizedPlannedFile !== plannedTopLevel
            && plannedTopLevel === changedTopLevel;
    });
}
