import { normalizeGitChangeClassificationEvidence } from '../../core/git-change-classification';
import { buildScopeContentFingerprint } from '../compile/compile-gate';
import { isWorkflowConfigControlPlanePath } from '../protected-control-plane/protected-control-plane';
import { describePathList, stringSha256 } from '../scope/docs-only-delta-readiness';
import type { DomainScopeFingerprintEntry, DomainScopeFingerprints } from '../scope/domain-scope-fingerprints';
import { normalizePath } from '../shared/helpers';
import type { getWorkspaceSnapshotCached } from '../workspace/workspace-snapshot-cache';
import { getWorkflowConfigHashViolations, type WorkflowConfigFileHashes } from './next-step-preflight-file-evidence';
import { buildCurrentDomainScopeFingerprints } from './next-step-readiness-domain-scope';
import type { RecordedPreflightScope } from './next-step-recorded-preflight-scope';

type WorkspaceScope = ReturnType<typeof getWorkspaceSnapshotCached>;

/** What the workspace snapshot of the recorded scope proves about the preflight. */
export interface WorkspaceScopeComparison {
    violations: string[];
    /** The only difference is workflow-config files that Git no longer reports; their recorded hashes stand in. */
    ignoredWorkflowConfigOnlyDelta: boolean;
    /** The recorded file set and line count without those ignored files. */
    comparableChangedFilesSha256: string;
    comparableChangedLinesTotal: number;
}

export function compareWorkspaceScope(
    repoRoot: string,
    recorded: RecordedPreflightScope,
    currentScope: WorkspaceScope,
    workflowConfigFileHashes: WorkflowConfigFileHashes
): WorkspaceScopeComparison {
    const currentGitClassification = normalizeGitChangeClassificationEvidence(
        currentScope.git_change_classification
    );
    const snapshotChangedFiles = Array.isArray(currentScope.changed_files)
        ? currentScope.changed_files.map((entry) => normalizePath(entry)).filter(Boolean)
        : [];
    const currentFiles = currentGitClassification
        ? currentGitClassification.effective_changed_files
        : snapshotChangedFiles;
    const currentFileSet = new Set(currentFiles);
    const ignoredWorkflowConfigFiles = recorded.changedFiles.filter((entry) => (
        isWorkflowConfigControlPlanePath(entry) && !currentFileSet.has(entry)
    ));
    const comparableChangedFiles = recorded.changedFiles.filter((entry) => (
        !ignoredWorkflowConfigFiles.includes(entry)
    ));
    const ignoredWorkflowConfigOnlyDelta = ignoredWorkflowConfigFiles.length > 0
        && sameSortedStringList(comparableChangedFiles, currentFiles);
    const comparableChangedFilesSha256 = ignoredWorkflowConfigOnlyDelta
        ? stringSha256(comparableChangedFiles.join('\n'))
        : recorded.actualChangedFilesSha256;
    const comparableChangedLinesTotal = ignoredWorkflowConfigOnlyDelta
        ? currentScope.changed_lines_total
        : recorded.changedLinesTotal;

    const violations = getGitClassificationViolations(
        recorded,
        currentGitClassification,
        currentScope.git_change_classification != null && !currentGitClassification,
        snapshotChangedFiles
    );
    if (currentScope.changed_files_sha256 !== comparableChangedFilesSha256) {
        violations.push(describeFileSetDifference(
            recorded.actualChangedFiles,
            currentFiles,
            ignoredWorkflowConfigOnlyDelta ? ignoredWorkflowConfigFiles : []
        ));
    }
    if (currentScope.changed_lines_total !== comparableChangedLinesTotal) {
        violations.push(
            `preflight changed_lines_total=${recorded.changedLinesTotal} differs from current changed_lines_total=${currentScope.changed_lines_total}`
        );
    }
    if (ignoredWorkflowConfigOnlyDelta) {
        violations.push(...getIgnoredConfigDeltaViolations(
            repoRoot, recorded, currentScope.changed_files, ignoredWorkflowConfigFiles, workflowConfigFileHashes
        ));
    } else {
        if (recorded.contentSha256 && currentScope.scope_content_sha256 !== recorded.contentSha256) {
            violations.push(
                `preflight scope_content_sha256=${recorded.contentSha256} differs from current scope_content_sha256=${currentScope.scope_content_sha256}`
            );
        }
        if (recorded.scopeSha256 && currentScope.scope_sha256 !== recorded.scopeSha256) {
            violations.push(
                `preflight scope_sha256=${recorded.scopeSha256} differs from current scope_sha256=${currentScope.scope_sha256}`
            );
        }
    }
    return { violations, ignoredWorkflowConfigOnlyDelta, comparableChangedFilesSha256, comparableChangedLinesTotal };
}

function getGitClassificationViolations(
    recorded: RecordedPreflightScope,
    currentGitClassification: ReturnType<typeof normalizeGitChangeClassificationEvidence>,
    currentGitClassificationInvalid: boolean,
    snapshotChangedFiles: readonly string[]
): string[] {
    const violations: string[] = [];
    if (recorded.gitClassificationInvalid) {
        violations.push('preflight canonical Git/EOL classification evidence is invalid');
    }
    if (currentGitClassificationInvalid) {
        violations.push('current workspace snapshot canonical Git/EOL classification evidence is invalid');
    }
    if (
        recorded.gitClassification
        && (
            !sameSortedStringList(recorded.gitClassification.effective_changed_files, recorded.changedFiles)
            || !sameSortedStringList(recorded.gitClassification.effective_changed_files, recorded.metricsChangedFiles)
        )
    ) {
        violations.push(
            'preflight canonical Git/EOL classification does not match its changed_files and metrics.actual_changed_files scope'
        );
    }
    if (
        currentGitClassification
        && !sameSortedStringList(currentGitClassification.effective_changed_files, snapshotChangedFiles)
    ) {
        violations.push(
            'current workspace snapshot canonical Git/EOL classification does not match its changed_files scope'
        );
    }
    return violations;
}

function describeFileSetDifference(
    expectedFiles: readonly string[],
    currentFiles: readonly string[],
    ignoredWorkflowConfigFiles: readonly string[]
): string {
    const expectedSet = new Set(expectedFiles);
    const currentSet = new Set(currentFiles);
    const missingFromPreflight = currentFiles.filter((entry) => !expectedSet.has(entry));
    const noLongerCurrent = expectedFiles.filter((entry) => !currentSet.has(entry));
    return `stale preflight actual-diff file set ${describePathList(expectedFiles)} differs from current workspace snapshot ${describePathList(currentFiles)}` +
        `; missing from preflight: ${describePathList(missingFromPreflight)}` +
        `; no longer current: ${describePathList(noLongerCurrent)}${describeIgnoredWorkflowConfigFiles(ignoredWorkflowConfigFiles)}`;
}

/** The note a file-set difference adds when the workflow-config files Git does not report were left out of it. */
export function describeIgnoredWorkflowConfigFiles(files: readonly string[]): string {
    return files.length > 0
        ? `; ignored workflow-config-only local baseline files: ${describePathList(files)}`
        : '';
}

function getIgnoredConfigDeltaViolations(
    repoRoot: string,
    recorded: RecordedPreflightScope,
    currentChangedFiles: readonly string[],
    ignoredWorkflowConfigFiles: readonly string[],
    workflowConfigFileHashes: WorkflowConfigFileHashes
): string[] {
    const violations: string[] = [];
    if (recorded.domainFingerprints) {
        violations.push(...getIgnoredConfigDomainViolations(repoRoot, recorded, recorded.domainFingerprints, currentChangedFiles));
    } else if (recorded.contentSha256) {
        const currentFullScopeContentSha256 = buildScopeContentFingerprint(repoRoot, recorded.detectionSource, recorded.changedFiles);
        if (currentFullScopeContentSha256 !== recorded.contentSha256) {
            violations.push(
                `preflight scope_content_sha256=${recorded.contentSha256} differs from current full scope_content_sha256=${currentFullScopeContentSha256}` +
                ' while ignored workflow-config local baseline is absent from git snapshot'
            );
        }
    }
    violations.push(...getIgnoredConfigHashViolations(repoRoot, ignoredWorkflowConfigFiles, workflowConfigFileHashes));
    return violations;
}

/** Without the ignored workflow-config files, every other domain must still match its recorded fingerprints. */
export function getIgnoredConfigDomainViolations(
    repoRoot: string,
    { detectionSource, includeUntracked }: Pick<RecordedPreflightScope, 'detectionSource' | 'includeUntracked'>,
    expected: DomainScopeFingerprints,
    changedFiles: readonly string[]
): string[] {
    const current = buildCurrentDomainScopeFingerprints({ repoRoot, detectionSource, includeUntracked, changedFiles });
    return getComparableNonConfigDomainViolations(expected, current).map((violation) => (
        `preflight non-config domain scope differs: ${violation} ` +
        'while ignored workflow-config local baseline is absent from git snapshot'
    ));
}

export function getIgnoredConfigHashViolations(
    repoRoot: string,
    ignoredWorkflowConfigFiles: readonly string[],
    workflowConfigFileHashes: WorkflowConfigFileHashes
): string[] {
    return getWorkflowConfigHashViolations(repoRoot, ignoredWorkflowConfigFiles, workflowConfigFileHashes).map((violation) => (
        `preflight workflow-config hash baseline differs: ${violation} ` +
        'while ignored workflow-config local baseline is absent from git snapshot'
    ));
}

function formatDomainValue(value: string | null): string {
    return value || 'null';
}

function getDomainScopeEntryViolations(
    domainName: 'implementation' | 'test' | 'docs',
    expected: DomainScopeFingerprintEntry,
    current: DomainScopeFingerprintEntry
): string[] {
    const violations: string[] = [];
    for (const fieldName of ['changed_files_sha256', 'scope_content_sha256', 'scope_sha256'] as const) {
        if (expected[fieldName] !== current[fieldName]) {
            violations.push(
                `${domainName} domain ${fieldName} expected=${formatDomainValue(expected[fieldName])}` +
                ` current=${formatDomainValue(current[fieldName])}` +
                ` expected_files=${describePathList(expected.changed_files)}` +
                ` current_files=${describePathList(current.changed_files)}`
            );
        }
    }
    return violations;
}

function getComparableNonConfigDomainViolations(
    expected: DomainScopeFingerprints,
    current: DomainScopeFingerprints
): string[] {
    const violations: string[] = [];
    for (const domainName of ['implementation', 'test', 'docs'] as const) {
        const expectedDomain = expected.domains[domainName];
        const currentDomain = current.domains[domainName];
        violations.push(...getDomainScopeEntryViolations(domainName, expectedDomain, currentDomain));
    }
    return violations;
}

export function sameSortedStringList(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const sortedLeft = [...left].sort();
    const sortedRight = [...right].sort();
    return sortedLeft.every((entry, index) => entry === sortedRight[index]);
}
