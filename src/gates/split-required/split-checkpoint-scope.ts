import { isTaskQueueDecomposedStatus } from '../../core/active-task-state';
import { readTaskQueueEntries, type TaskQueueEntry } from '../../core/task-queue-read';
import { extractExplicitLinkedChildTaskIds } from '../next-step/next-step-task-queue';
import { stringSha256 } from '../shared/helpers';
import {
    assertCheckpointRange,
    findFilesOutsideCheckpoint,
    getCheckpointNumstat,
    getCheckpointRawDiff,
    getCheckpointWorktreeRawDiff,
    getCommitParents,
    getCommitSubject,
    normalizeCheckpointPaths,
    resolveCanonicalCommitObjectId,
    type SplitCheckpointRange
} from './split-checkpoint-git';

export type { SplitCheckpointRange } from './split-checkpoint-git';

const CHECKPOINT_DETECTION_SOURCE_PREFIX = 'git_split_checkpoint:';
const CHECKPOINT_SHA_PATTERN = '(?:[0-9a-f]{40}|[0-9a-f]{64})';
const CHECKPOINT_METADATA_SHA_PATTERN = CHECKPOINT_SHA_PATTERN
    + '(?=$|[\\s\\x60.,;:!?\\]\\)])';
const CHECKPOINT_DETECTION_SOURCE_PATTERN = new RegExp(
    `^${CHECKPOINT_DETECTION_SOURCE_PREFIX}(${CHECKPOINT_SHA_PATTERN}):(${CHECKPOINT_SHA_PATTERN})$`,
    'i'
);
const CHECKPOINT_COMMIT_PATTERN = new RegExp(
    '\\bcheckpoint(?:\\s*:\\s*|\\s+slice\\s+)\\x60?(' + CHECKPOINT_METADATA_SHA_PATTERN + ')\\x60?',
    'i'
);
const PARENT_CHECKPOINT_COMMIT_PATTERN = new RegExp(
    '\\bsplit checkpoint\\s+`?(' + CHECKPOINT_METADATA_SHA_PATTERN + ')`?',
    'i'
);
const CHECKPOINT_FILES_PATTERN = /\bcheckpoint files:\s*((?:`[^`]+`\s*,?\s*)+)/iu;

export interface SplitCheckpointTaskScope extends SplitCheckpointRange {
    task_id: string;
    parent_task_id: string;
    changed_files: string[];
    detection_source: string;
}

export interface SplitCheckpointScopeResolution {
    scope: SplitCheckpointTaskScope | null;
    violation: string | null;
}

interface DeclaredSplitCheckpoint {
    parentTaskId: string;
    checkpointCommit: string;
    parentCheckpointCommit: string;
    changedFiles: string[];
}

export interface SplitCheckpointWorkspaceSnapshot {
    [key: string]: unknown;
    detection_source: string;
    use_staged: false;
    include_untracked: false;
    changed_files: string[];
    changed_files_count: number;
    ignored_generated_runtime_files: string[];
    ignored_generated_runtime_files_count: number;
    additions_total: number;
    deletions_total: number;
    changed_lines_total: number;
    changed_file_stats: Record<string, { additions: number; deletions: number; changed_lines: number }>;
    changed_files_sha256: string | null;
    scope_content_sha256: string | null;
    scope_sha256: string | null;
    split_checkpoint: {
        base_commit: string;
        checkpoint_commit: string;
        worktree_drift: boolean;
    };
}

function parseCheckpointFiles(notes: string): string[] | null {
    const match = CHECKPOINT_FILES_PATTERN.exec(notes);
    if (!match) {
        return null;
    }
    const values = [...String(match[1] || '').matchAll(/`([^`]+)`/gu)]
        .map((entry) => String(entry[1] || '').trim())
        .filter(Boolean);
    return values.length > 0 ? values : [];
}

function deriveParentTaskId(taskId: string): string | null {
    const parts = String(taskId || '').trim().split('-');
    if (parts.length < 3 || !/^\d+$/u.test(parts.at(-1) || '')) {
        return null;
    }
    return parts.slice(0, -1).join('-');
}

function explicitlyLinksChild(notes: string, childTaskId: string): boolean {
    return extractExplicitLinkedChildTaskIds(notes, [childTaskId]).includes(childTaskId);
}

function parseCommitHash(notes: string, pattern: RegExp): string | null {
    const match = pattern.exec(notes);
    return match ? String(match[1] || '').trim().toLowerCase() || null : null;
}

function buildScopeFingerprint(
    detectionSource: string,
    changedFiles: string[],
    changedLinesTotal: number,
    contentFingerprint: string | null
): string | null {
    const changedFilesFingerprint = stringSha256(changedFiles.join('\n'));
    return stringSha256(
        `${detectionSource}|false|false|${changedFiles.length}|${changedLinesTotal}|${changedFilesFingerprint || ''}|${contentFingerprint || ''}`
    );
}

export function buildSplitCheckpointDetectionSource(range: SplitCheckpointRange): string {
    return `${CHECKPOINT_DETECTION_SOURCE_PREFIX}${range.base_commit.toLowerCase()}:${range.checkpoint_commit.toLowerCase()}`;
}

export function parseSplitCheckpointDetectionSource(value: unknown): SplitCheckpointRange | null {
    const match = CHECKPOINT_DETECTION_SOURCE_PATTERN.exec(String(value || '').trim());
    if (!match) {
        return null;
    }
    return {
        base_commit: String(match[1] || '').toLowerCase(),
        checkpoint_commit: String(match[2] || '').toLowerCase()
    };
}

export function isSplitCheckpointDetectionSource(value: unknown): boolean {
    return parseSplitCheckpointDetectionSource(value) !== null;
}

export function getSplitCheckpointWorkspaceSnapshot(
    repoRoot: string,
    detectionSource: unknown,
    changedFiles: readonly unknown[]
): SplitCheckpointWorkspaceSnapshot {
    const range = parseSplitCheckpointDetectionSource(detectionSource);
    if (!range) {
        throw new Error(`Invalid split checkpoint detection source '${String(detectionSource || '')}'.`);
    }
    const normalizedChangedFiles = normalizeCheckpointPaths(repoRoot, changedFiles);
    if (normalizedChangedFiles.length === 0) {
        throw new Error('Split checkpoint scope must name at least one safe repository-relative file.');
    }
    assertCheckpointRange(repoRoot, range);
    const outsideCheckpoint = findFilesOutsideCheckpoint(repoRoot, range, normalizedChangedFiles);
    if (outsideCheckpoint.length > 0) {
        throw new Error(
            `Split checkpoint scope names files outside checkpoint '${range.checkpoint_commit}': ${outsideCheckpoint.join(', ')}.`
        );
    }
    const changedFileStats = getCheckpointNumstat(repoRoot, range, normalizedChangedFiles);
    const additionsTotal = Object.values(changedFileStats).reduce((total, entry) => total + entry.additions, 0);
    const deletionsTotal = Object.values(changedFileStats).reduce((total, entry) => total + entry.deletions, 0);
    const changedLinesTotal = additionsTotal + deletionsTotal;
    const checkpointRawDiff = getCheckpointRawDiff(repoRoot, range, normalizedChangedFiles);
    const worktreeRawDiff = getCheckpointWorktreeRawDiff(repoRoot, range, normalizedChangedFiles);
    const worktreeDrift = worktreeRawDiff.trim().length > 0;
    const contentFingerprint = stringSha256(
        worktreeDrift
            ? `${checkpointRawDiff}\n--worktree-drift--\n${worktreeRawDiff}`
            : checkpointRawDiff
    );
    const changedFilesFingerprint = stringSha256(normalizedChangedFiles.join('\n'));
    return {
        detection_source: buildSplitCheckpointDetectionSource(range),
        use_staged: false,
        include_untracked: false,
        changed_files: normalizedChangedFiles,
        changed_files_count: normalizedChangedFiles.length,
        ignored_generated_runtime_files: [],
        ignored_generated_runtime_files_count: 0,
        additions_total: additionsTotal,
        deletions_total: deletionsTotal,
        changed_lines_total: changedLinesTotal,
        changed_file_stats: changedFileStats,
        changed_files_sha256: changedFilesFingerprint,
        scope_content_sha256: contentFingerprint,
        scope_sha256: buildScopeFingerprint(
            buildSplitCheckpointDetectionSource(range),
            normalizedChangedFiles,
            changedLinesTotal,
            contentFingerprint
        ),
        split_checkpoint: {
            base_commit: range.base_commit,
            checkpoint_commit: range.checkpoint_commit,
            worktree_drift: worktreeDrift
        }
    };
}

function readDeclaredSplitCheckpoint(
    repoRoot: string,
    taskId: string,
    taskEntries: ReadonlyMap<string, TaskQueueEntry>
): { checkpoint: DeclaredSplitCheckpoint | null; violation: string | null } {
    const childTask = taskEntries.get(taskId);
    const notes = String(childTask?.notes || '');
    const checkpointCommit = parseCommitHash(notes, CHECKPOINT_COMMIT_PATTERN);
    const checkpointFiles = parseCheckpointFiles(notes);
    const hasCheckpointCommitMetadata = /\bcheckpoint(?:\s*:|\s+slice\b)/iu.test(notes);
    const hasCheckpointFilesMetadata = /\bcheckpoint files\s*:/iu.test(notes);
    if (!hasCheckpointCommitMetadata && !hasCheckpointFilesMetadata) {
        return { checkpoint: null, violation: null };
    }
    if (!checkpointCommit || checkpointFiles === null) {
        return {
            checkpoint: null,
            violation: `Task '${taskId}' must declare both \`Checkpoint: <sha>\` and \`Checkpoint files: \`path\`\` metadata before it can review a split checkpoint.`
        };
    }
    const parentTaskId = deriveParentTaskId(taskId);
    const parentTask = parentTaskId ? taskEntries.get(parentTaskId) : null;
    if (!parentTaskId || !parentTask || !isTaskQueueDecomposedStatus(parentTask.status)) {
        return {
            checkpoint: null,
            violation: `Task '${taskId}' can use split checkpoint evidence only as a linked child of a DECOMPOSED parent task.`
        };
    }
    if (!explicitlyLinksChild(String(parentTask.notes || ''), taskId)) {
        return {
            checkpoint: null,
            violation: `Parent task '${parentTaskId}' does not explicitly link split-checkpoint child '${taskId}'.`
        };
    }
    const parentCheckpointCommit = parseCommitHash(String(parentTask.notes || ''), PARENT_CHECKPOINT_COMMIT_PATTERN);
    if (!parentCheckpointCommit) {
        return {
            checkpoint: null,
            violation: `Split checkpoint '${checkpointCommit}' for task '${taskId}' is not bound to parent task '${parentTaskId}'.`
        };
    }
    const changedFiles = normalizeCheckpointPaths(repoRoot, checkpointFiles);
    if (changedFiles.length !== checkpointFiles.length) {
        return {
            checkpoint: null,
            violation: `Task '${taskId}' contains unsafe split-checkpoint file metadata.`
        };
    }
    return { checkpoint: { parentTaskId, checkpointCommit, parentCheckpointCommit, changedFiles }, violation: null };
}

function formatCheckpointSubject(ownerTaskId: string): string {
    return `checkpoint(split): preserve ${ownerTaskId} dirty diff before decomposition`;
}

/** Walks up from the parent while each ancestor is linked and bound to the same checkpoint. */
function resolveExpectedCheckpointSubject(
    repoRoot: string,
    parentTaskId: string,
    checkpoint: { commit: string; subject: string },
    taskEntries: ReadonlyMap<string, TaskQueueEntry>
): string {
    let checkpointOwnerTaskId = parentTaskId;
    while (checkpoint.subject !== formatCheckpointSubject(checkpointOwnerTaskId)) {
        const ancestorTaskId = deriveParentTaskId(checkpointOwnerTaskId);
        const ancestorTask = ancestorTaskId ? taskEntries.get(ancestorTaskId) : null;
        if (
            !ancestorTaskId
            || !ancestorTask
            || !isTaskQueueDecomposedStatus(ancestorTask.status)
            || !explicitlyLinksChild(String(ancestorTask.notes || ''), checkpointOwnerTaskId)
        ) {
            break;
        }
        const ancestorCheckpointCommit = parseCommitHash(
            String(ancestorTask.notes || ''),
            PARENT_CHECKPOINT_COMMIT_PATTERN
        );
        if (!ancestorCheckpointCommit || resolveCanonicalCommitObjectId(
            repoRoot,
            ancestorCheckpointCommit,
            'Split checkpoint validation'
        ) !== checkpoint.commit) {
            break;
        }
        checkpointOwnerTaskId = ancestorTaskId;
    }
    return formatCheckpointSubject(checkpointOwnerTaskId);
}

function authenticateDeclaredSplitCheckpoint(
    repoRoot: string,
    taskId: string,
    { parentTaskId, checkpointCommit, parentCheckpointCommit, changedFiles }: DeclaredSplitCheckpoint,
    taskEntries: ReadonlyMap<string, TaskQueueEntry>
): SplitCheckpointScopeResolution {
    const canonicalCheckpointCommit = resolveCanonicalCommitObjectId(
        repoRoot,
        checkpointCommit,
        'Split checkpoint validation'
    );
    const canonicalParentCheckpointCommit = resolveCanonicalCommitObjectId(
        repoRoot,
        parentCheckpointCommit,
        'Split checkpoint validation'
    );
    if (canonicalParentCheckpointCommit !== canonicalCheckpointCommit) {
        return {
            scope: null,
            violation: 'Split checkpoint ' + canonicalCheckpointCommit + ' for task ' + taskId
                + ' is not bound to parent task ' + parentTaskId + '.'
        };
    }
    const parents = getCommitParents(repoRoot, canonicalCheckpointCommit);
    if (parents.length !== 1) {
        return {
            scope: null,
            violation: `Split checkpoint '${checkpointCommit}' must have exactly one parent.`
        };
    }
    const subject = getCommitSubject(repoRoot, canonicalCheckpointCommit);
    const expectedSubject = resolveExpectedCheckpointSubject(
        repoRoot,
        parentTaskId,
        { commit: canonicalCheckpointCommit, subject },
        taskEntries
    );
    if (subject !== expectedSubject) {
        return {
            scope: null,
            violation: `Split checkpoint '${checkpointCommit}' subject must be '${expectedSubject}'.`
        };
    }
    const range = {
        base_commit: parents[0],
        checkpoint_commit: canonicalCheckpointCommit
    };
    assertCheckpointRange(repoRoot, range);
    const outsideCheckpoint = findFilesOutsideCheckpoint(repoRoot, range, changedFiles);
    if (outsideCheckpoint.length > 0) {
        return {
            scope: null,
            violation: `Task '${taskId}' assigns files outside split checkpoint '${checkpointCommit}': ${outsideCheckpoint.join(', ')}.`
        };
    }
    if (getCheckpointWorktreeRawDiff(repoRoot, range, changedFiles).trim()) {
        return {
            scope: null,
            violation: `Split checkpoint files for task '${taskId}' differ from checkpoint '${checkpointCommit}'. Reclassify the current remediation diff instead of reusing checkpoint scope.`
        };
    }
    return {
        scope: {
            task_id: taskId,
            parent_task_id: parentTaskId,
            base_commit: range.base_commit,
            checkpoint_commit: canonicalCheckpointCommit,
            changed_files: changedFiles,
            detection_source: buildSplitCheckpointDetectionSource(range)
        },
        violation: null
    };
}

export function resolveSplitCheckpointTaskScope(
    repoRoot: string,
    taskId: string,
    taskQueueEntries?: ReadonlyMap<string, TaskQueueEntry>
): SplitCheckpointScopeResolution {
    const taskEntries = taskQueueEntries || readTaskQueueEntries(repoRoot);
    const { checkpoint, violation } = readDeclaredSplitCheckpoint(repoRoot, taskId, taskEntries);
    if (!checkpoint) {
        return { scope: null, violation };
    }
    try {
        return authenticateDeclaredSplitCheckpoint(repoRoot, taskId, checkpoint, taskEntries);
    } catch (error: unknown) {
        return {
            scope: null,
            violation: error instanceof Error ? error.message : String(error)
        };
    }
}

export function resolveAuthenticatedSplitCheckpointPreflightScope(
    repoRoot: string,
    taskId: unknown,
    detectionSource: unknown,
    changedFiles: readonly unknown[]
): SplitCheckpointTaskScope {
    const requestedRange = parseSplitCheckpointDetectionSource(detectionSource);
    if (!requestedRange) {
        throw new Error('Split checkpoint preflight detection source is invalid.');
    }
    const normalizedTaskId = String(taskId || '').trim();
    if (!normalizedTaskId) {
        throw new Error('Split checkpoint preflight task_id is required.');
    }
    const resolution = resolveSplitCheckpointTaskScope(repoRoot, normalizedTaskId);
    if (resolution.violation) {
        throw new Error('Split checkpoint preflight authentication failed: ' + resolution.violation);
    }
    if (!resolution.scope) {
        throw new Error(
            'Split checkpoint preflight authentication failed: task '
            + normalizedTaskId + ' has no authenticated split checkpoint scope.'
        );
    }
    const requestedDetectionSource = buildSplitCheckpointDetectionSource(requestedRange);
    if (resolution.scope.detection_source !== requestedDetectionSource) {
        throw new Error(
            'Split checkpoint preflight range does not match the authenticated task checkpoint scope.'
        );
    }
    const normalizedChangedFiles = normalizeCheckpointPaths(repoRoot, changedFiles);
    if (
        normalizedChangedFiles.length !== changedFiles.length
        || normalizedChangedFiles.length !== resolution.scope.changed_files.length
        || normalizedChangedFiles.some((changedFile, index) => changedFile !== resolution.scope?.changed_files[index])
    ) {
        throw new Error(
            'Split checkpoint preflight changed_files do not match the authenticated task checkpoint scope.'
        );
    }
    return resolution.scope;
}
