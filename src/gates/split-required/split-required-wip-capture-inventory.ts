import * as path from 'node:path';

import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { readTaskQueueEntries } from '../../core/task-queue-read';
import { splitNulList } from '../../core/git-helpers';
import { isPlainRecord } from '../../core/records';
import { readReviewTaskCard } from '../review-context/review-context-task-card';
import { runWipGitBinary as runGitBinary } from '../shared/wip-git';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import { getTrackedWipScope } from '../workspace/workspace-git-authority';
import { getHeadCommit, normalizeGitPath, resolveRepoPath } from './split-required-wip-contracts';

const LEGACY_TASK_QUEUE_LOCK_OWNER_PATH = `${TASK_QUEUE_FILENAME}.garda-status-sync.lock/owner.json`;

export interface TrackedChangeFiles {
    staged: Set<string>;
    unstaged: Set<string>;
    all: string[];
}

interface PreflightChangedFileScope {
    allowed: Set<string>;
    violations: string[];
}

interface CaptureScope {
    allowed: Set<string>;
    baseCommit: string;
    trackedChanges: TrackedChangeFiles;
    visibleUntracked: string[];
    unrelatedVisibleUntrackedFiles: string[];
    outsideFiles: string[];
    violations: string[];
}

function collectTrackedChangeFiles(repoRoot: string): TrackedChangeFiles {
    // Path inventory must retain both rename endpoints independently of patch presentation.
    const staged = new Set(
        splitNulList(runGitBinary(repoRoot, ['diff', '--no-renames', '--name-only', '--cached', '-z']))
            .map(normalizeGitPath)
    );
    const unstaged = new Set(
        splitNulList(runGitBinary(repoRoot, ['diff', '--no-renames', '--name-only', '-z']))
            .map(normalizeGitPath)
    );
    return {
        staged,
        unstaged,
        all: [...new Set([...staged, ...unstaged])].sort()
    };
}

function excludeGateOwnedQueueFiles(changes: TrackedChangeFiles): TrackedChangeFiles {
    const isImplementationWip = (relativePath: string): boolean => (
        normalizeGitPath(relativePath) !== TASK_QUEUE_FILENAME
    );
    const staged = new Set([...changes.staged].filter(isImplementationWip));
    const unstaged = new Set([...changes.unstaged].filter(isImplementationWip));
    return {
        staged,
        unstaged,
        all: [...new Set([...staged, ...unstaged])].sort()
    };
}

/** Tracked WIP without the task queue, which gates own and update themselves. */
export function collectImplementationChanges(repoRoot: string): TrackedChangeFiles {
    return excludeGateOwnedQueueFiles(collectTrackedChangeFiles(repoRoot));
}

export function collectVisibleUntrackedFiles(repoRoot: string): string[] {
    return splitNulList(runGitBinary(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']))
        .map(normalizeGitPath)
        .filter((relativePath) => relativePath !== LEGACY_TASK_QUEUE_LOCK_OWNER_PATH)
        .sort();
}

function collectUntrackedFilesForPathspecs(
    repoRoot: string,
    pathspecs: string[],
    includeIgnored: boolean
): string[] {
    const normalizedPathspecs = [...new Set(pathspecs.map(normalizeGitPath).filter(Boolean))].sort();
    if (normalizedPathspecs.length === 0) {
        return [];
    }
    const visibleUntracked = splitNulList(runGitBinary(repoRoot, [
        '--literal-pathspecs', 'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        ...normalizedPathspecs
    ]));
    const ignoredUntracked = includeIgnored
        ? splitNulList(runGitBinary(repoRoot, [
            '--literal-pathspecs', 'ls-files',
            '--others',
            '--ignored',
            '--exclude-standard',
            '-z',
            '--',
            ...normalizedPathspecs
        ]))
        : [];
    return [...new Set([...visibleUntracked, ...ignoredUntracked].map(normalizeGitPath))].sort();
}

function isIgnoredRuntimeArtifactPath(relativePath: string): boolean {
    const lower = normalizeGitPath(relativePath).toLowerCase();
    return lower.startsWith('garda-agent-orchestrator/runtime/reviews/')
        || lower.startsWith('garda-agent-orchestrator/runtime/task-events/')
        || lower.startsWith('garda-agent-orchestrator/runtime/task-ledger/')
        || lower.startsWith('garda-agent-orchestrator/runtime/project-memory/')
        || lower.startsWith('garda-agent-orchestrator/runtime/wip/')
        || lower.startsWith('garda-agent-orchestrator/runtime/metrics');
}

function isTaskOwnedUntrackedPath(relativePath: string, taskId: string): boolean {
    const normalized = normalizeGitPath(relativePath);
    if (isIgnoredRuntimeArtifactPath(normalized)) {
        return false;
    }
    const taskToken = taskId.toLowerCase();
    const lower = normalized.toLowerCase();
    const hasTaskIdToken = lower.includes(`/${taskToken}/`)
        || lower.includes(`/${taskToken}-`)
        || lower.endsWith(`/${taskToken}.md`)
        || lower.endsWith(`/${taskToken}.json`)
        || lower.endsWith(`/${taskToken}.jsonl`);
    return hasTaskIdToken && lower.startsWith('garda-agent-orchestrator/runtime/tmp/');
}

function collectRuntimeTmpTaskOwnedUntrackedFiles(repoRoot: string, taskId: string): string[] {
    return collectUntrackedFilesForPathspecs(
        repoRoot,
        ['garda-agent-orchestrator/runtime/tmp'],
        true
    ).filter((relativePath) => isTaskOwnedUntrackedPath(relativePath, taskId));
}

function readPreflightChangedFileScope(
    repoRoot: string,
    artifact: Record<string, unknown> | null,
    expectedTaskId: string
): PreflightChangedFileScope {
    const violations: string[] = [];
    const allowed = new Set<string>();
    if (!isPlainRecord(artifact)) {
        return {
            allowed,
            violations: ['Preflight artifact is missing or invalid.']
        };
    }
    const artifactTaskId = typeof artifact.task_id === 'string' ? artifact.task_id.trim() : '';
    if (!artifactTaskId) {
        violations.push('Preflight task_id must be a non-empty string.');
    } else if (artifactTaskId !== expectedTaskId) {
        violations.push(`Preflight task_id mismatch: expected ${expectedTaskId}; found ${artifactTaskId}.`);
    }
    if (!Array.isArray(artifact.changed_files)) {
        violations.push('Preflight changed_files must be an array.');
        return { allowed, violations };
    }
    for (const entry of artifact.changed_files) {
        if (typeof entry !== 'string' || !entry.trim()) {
            violations.push('Preflight changed_files contains an invalid path.');
            continue;
        }
        try {
            const resolved = resolveRepoPath(repoRoot, entry.trim());
            const relativePath = normalizeGitPath(path.relative(path.resolve(repoRoot), resolved));
            if (!relativePath) {
                violations.push('Preflight changed_files contains an invalid empty path.');
                continue;
            }
            allowed.add(relativePath);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            violations.push(`Preflight changed_files path invalid: ${message}`);
        }
    }
    return { allowed, violations };
}

export function inspectCaptureScope(repoRoot: string, taskId: string, preflightPath: string): CaptureScope {
    const artifact = safeReadJson(preflightPath);
    const preflightScope = readPreflightChangedFileScope(repoRoot, artifact, taskId);
    const baseCommit = getHeadCommit(repoRoot);
    const trackedChanges = collectImplementationChanges(repoRoot);
    const trackedScope = getTrackedWipScope(repoRoot, preflightScope.allowed, artifact?.git_change_classification);
    const outOfScopeTrackedChanges = trackedChanges.all.filter(
        (relativePath) => !trackedScope.has(relativePath)
    );
    const visibleUntracked = collectVisibleUntrackedFiles(repoRoot);
    const unrelatedVisibleUntrackedFiles = visibleUntracked.filter((relativePath) => (
        !isTaskOwnedUntrackedPath(relativePath, taskId)
        && !preflightScope.allowed.has(relativePath)
    ));
    const violations = [...preflightScope.violations];
    if (outOfScopeTrackedChanges.length > 0) {
        violations.push(
            `tracked changes outside current preflight scope: ${outOfScopeTrackedChanges.join(', ')}`
        );
    }
    if (unrelatedVisibleUntrackedFiles.length > 0) {
        violations.push(
            `unrelated untracked files would keep split child scope dirty: ${unrelatedVisibleUntrackedFiles.join(', ')}`
        );
    }
    return {
        allowed: preflightScope.allowed,
        baseCommit,
        trackedChanges,
        visibleUntracked,
        unrelatedVisibleUntrackedFiles,
        outsideFiles: preflightScope.violations.length ? [] : [...outOfScopeTrackedChanges, ...unrelatedVisibleUntrackedFiles],
        violations
    };
}

export function selectCapturedUntrackedFiles(
    repoRoot: string,
    taskId: string,
    allowed: ReadonlySet<string>,
    visibleUntracked: readonly string[]
): { capturedUntrackedFiles: string[]; ignoredRuntimeArtifacts: string[] } {
    const scopedUntrackedFiles = collectUntrackedFilesForPathspecs(
        repoRoot,
        [...allowed],
        true
    );
    const ignoredRuntimeArtifacts = scopedUntrackedFiles.filter(isIgnoredRuntimeArtifactPath);
    // The linked task card is workflow input, not task output: suspending an ignored untracked card hides it from the
    // navigator. A visible untracked card is captured like other WIP, so the suspended checkout is clean and a rerun
    // recognizes the capture. The link text may spell the path differently (`./docs/x.md`), so it is normalized first.
    const linkedTaskCardPath = readReviewTaskCard(repoRoot, taskId)?.path ?? null;
    const taskCardPath = linkedTaskCardPath === null ? null : path.posix.normalize(normalizeGitPath(linkedTaskCardPath));
    const visibleUntrackedSet = new Set(visibleUntracked);
    const keptTaskCardPath = taskCardPath !== null && !visibleUntrackedSet.has(taskCardPath) ? taskCardPath : null;
    // A child's ID is a longer match than the parent prefix in a temporary filename.
    const childIds = [...readTaskQueueEntries(repoRoot).keys()]
        .filter(id => id.toLowerCase().startsWith(taskId.toLowerCase() + '-'));
    const capturedUntrackedFiles = [...new Set([
        ...collectRuntimeTmpTaskOwnedUntrackedFiles(repoRoot, taskId),
        ...scopedUntrackedFiles.filter((relativePath) => !isIgnoredRuntimeArtifactPath(relativePath))
    ])].filter((relativePath) => relativePath !== keptTaskCardPath
        && (allowed.has(relativePath) || !childIds.some(id => isTaskOwnedUntrackedPath(relativePath, id)))).sort();
    return { capturedUntrackedFiles, ignoredRuntimeArtifacts };
}
