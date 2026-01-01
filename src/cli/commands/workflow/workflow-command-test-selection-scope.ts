import { readTaskWorkspaceSnapshot } from '../../../gates/workspace/task-workspace-scope';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { normalizePath } from '../../../core/orchestrator-paths';
import { readValidationFile } from '../../../core/project-validation-identity';
import { isPlainRecord } from '../../../core/records';
import { parseCanonicalActiveTaskQueue } from '../../../core/task-md-table';
import { isTaskQueueActiveStatus, isTaskQueueTerminalStatus, resolveActiveTaskIds } from '../../../core/task-queue/active-task-state';
import { stringSha256 } from '../../../gate-runtime/hash';
import {
    inspectTaskEventFile, isAuthenticatedTaskHistoryStatus, readTaskTimelineJsonlEntries, signedTaskHistoryEntries,
    withTaskTimelineReadSnapshot, type TaskTimelineJsonlEntry
} from '../../../gate-runtime/task-events';
import { buildScopeContentFingerprint } from '../../../gates/compile/compile-gate';
import { readPreflightRecordedFailureRecheck } from '../../../gates/full-suite/recorded-out-of-scope-follow-ups';
import { getClassificationConfig } from '../../../gates/preflight/classify-change-config';
import { isSafeOrdinaryDocumentationPath } from '../../../gates/preflight/classify-change-doc-safety';
import { isCloseoutEvidencePath } from '../../../gates/scope/closeout-evidence-paths';
import { pathListSha256 } from '../../../gates/shared/canonical-path-list';
import { parseSplitCheckpointDetectionSource, resolveAuthenticatedSplitCheckpointPreflightScope } from '../../../gates/split-required/split-checkpoint-scope';
import { getTaskModeEvidence } from '../../../gates/task-mode/task-mode';
import { findOtherActiveImplementationOwners, findUnapprovedActiveImplementationOwners } from '../../../gates/workspace/active-implementation-ownership';
import { resolveWorkspaceSnapshotRequest, type WorkspaceSnapshot, type WorkspaceSnapshotRequest } from '../../../gates/workspace/workspace-snapshot-cache';
import type { WorkflowCommandRoots } from './workflow-command-types';
import { fail } from './workflow-command-test-selection-targets';

type ClassificationConfig = ReturnType<typeof getClassificationConfig>;

/** Scope hashes that a stored selection keeps from its preflight. */
export interface PreflightScope { scope_sha256: string; scope_content_sha256: string }

export function latestEntry(entries: readonly TaskTimelineJsonlEntry[], matches: (entry: TaskTimelineJsonlEntry) => boolean,
    afterIndex = -1): TaskTimelineJsonlEntry | undefined {
    for (let index = entries.length - 1; index > afterIndex; index -= 1) {
        if (matches(entries[index])) return entries[index];
    }
    return undefined;
}

export function readCurrentTask(roots: WorkflowCommandRoots, taskId: string): {
    entryHash: string; artifactHash: string; plannedFiles: string[];
} {
    const queue = parseCanonicalActiveTaskQueue(fs.readFileSync(path.join(roots.targetRoot, 'TASK.md'), 'utf8'));
    const rows = queue.rows.filter(row => row.taskId === taskId);
    const activeIds = resolveActiveTaskIds(roots.targetRoot, roots.bundleRoot, [], {
        includeAmbiguousRuntimeTasks: false, includeStaleRuntimeActiveTasks: false
    });
    // Another task the operator closed in TASK.md is not active, as in update discovery.
    for (const row of queue.rows) {
        if (row.taskId !== taskId && isTaskQueueTerminalStatus(row.status)) activeIds.delete(row.taskId);
    }
    const owners = findOtherActiveImplementationOwners(roots.targetRoot, taskId);
    if (!queue.found || rows.length !== 1 || !isTaskQueueActiveStatus(rows[0].status)
        || !activeIds.has(taskId) || activeIds.size !== owners.length + 1
        || owners.some(owner => !activeIds.has(owner))) {
        fail('one current active task must match the canonical task queue and native runtime.');
    }
    if (findUnapprovedActiveImplementationOwners(roots.targetRoot, taskId).length) {
        fail('the files of another unfinished task meet the scope of this one: run next-step for the way on.');
    }
    const eventsRoot = path.join(roots.bundleRoot, 'runtime/task-events');
    const timeline = path.join(eventsRoot, `${taskId}.jsonl`);
    return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
        if (!isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timeline, taskId).status)) {
            fail('current native task timeline is missing or invalid.');
        }
        const entries = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(timeline));
        const entry = latestEntry(entries, item => item.record?.event_type === 'TASK_MODE_ENTERED');
        const evidence = getTaskModeEvidence(roots.targetRoot, taskId);
        if (entry?.record?.outcome !== 'PASS' || evidence.evidence_status !== 'PASS'
            || !evidence.evidence_hash || !evidence.evidence_path) {
            fail('current resolved task-mode evidence is required.');
        }
        const artifactPath = path.join(roots.bundleRoot, 'runtime/reviews', `${taskId}-task-mode.json`);
        if (fs.realpathSync.native(evidence.evidence_path) !== fs.realpathSync.native(artifactPath)) {
            fail('task-mode evidence must belong to this worktree.');
        }
        const entryHash = stringSha256(entry.rawLine.trim());
        if (!entryHash) fail('current task entry hash is unavailable.');
        return { entryHash, artifactHash: evidence.evidence_hash,
            plannedFiles: evidence.planned_changed_files };
    });
}

interface ClassifiedPreflight {
    hash: string;
    preflight: Record<string, unknown>;
    changedFiles: string[];
    metrics: Record<string, unknown>;
    /** Details of the signed event that recorded this preflight. */
    details: Record<string, unknown>;
}

/** The latest classified preflight bytes in this task entry, authenticated by its signed timeline. */
function readClassifiedPreflight(targetRoot: string, taskId: string, entryHash: string, timeline: string): ClassifiedPreflight {
    if (!isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timeline, taskId).status)) {
        fail('current native task timeline is missing or invalid.');
    }
    const entries = signedTaskHistoryEntries(readTaskTimelineJsonlEntries(timeline));
    let modeIndex = -1, classifiedIndex = -1;
    for (let index = entries.length - 1; index >= 0 && (modeIndex < 0 || classifiedIndex < 0); index -= 1) {
        if (modeIndex < 0 && entries[index].record?.event_type === 'TASK_MODE_ENTERED') modeIndex = index;
        if (classifiedIndex < 0 && entries[index].record?.event_type === 'PREFLIGHT_CLASSIFIED') classifiedIndex = index;
    }
    if (modeIndex < 0 || classifiedIndex <= modeIndex || stringSha256(entries[modeIndex].rawLine.trim()) !== entryHash) {
        fail('a current authenticated preflight for this task-mode cycle is required.');
    }
    const latestAttempt = latestEntry(entries, item =>
        ['PREFLIGHT_STARTED', 'PREFLIGHT_FAILED', 'PREFLIGHT_EVIDENCE_RESTORED'].includes(String(item.record?.event_type)), classifiedIndex);
    if (latestAttempt && latestAttempt.record?.event_type !== 'PREFLIGHT_EVIDENCE_RESTORED') {
        fail('the latest preflight attempt is not classified; refresh preflight.');
    }
    const details = entries[classifiedIndex].record?.details;
    if (!isPlainRecord(details) || typeof details.output_path !== 'string'
        || typeof details.output_sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(details.output_sha256)) {
        fail('the current preflight lacks an authenticated path and hash; refresh preflight.');
    }
    const relative = normalizePath(path.relative(targetRoot, path.resolve(targetRoot, details.output_path)));
    let file: ReturnType<typeof readValidationFile>;
    try { file = readValidationFile(targetRoot, relative, 8 * 1024 * 1024); }
    catch { return fail('the current preflight is not a safe contained file.'); }
    if (file.identity.sha256 !== details.output_sha256
        || (latestAttempt && (!isPlainRecord(latestAttempt.record?.details)
            || latestAttempt.record.details.output_sha256 !== file.identity.sha256))) {
        fail('the current preflight hash does not match its authenticated timeline event.');
    }
    let preflight: unknown;
    try { preflight = JSON.parse(file.bytes.toString('utf8')); }
    catch { return fail('the current preflight is not valid JSON.'); }
    if (!isPlainRecord(preflight) || preflight.task_id !== taskId || !Array.isArray(preflight.changed_files)
        || !preflight.changed_files.every(filePath => typeof filePath === 'string') || !isPlainRecord(preflight.metrics)) {
        fail('the current preflight has invalid task or changed-file evidence.');
    }
    return { hash: file.identity.sha256, preflight, changedFiles: preflight.changed_files as string[], metrics: preflight.metrics, details };
}

/** The first live snapshot, over the allowed untracked-file modes, that still has the classified scope. */
function matchLiveSnapshot(targetRoot: string, source: string, { preflight, changedFiles, metrics }: ClassifiedPreflight,
    request: WorkspaceSnapshotRequest, untrackedModes: readonly boolean[], allowAddedDocs: boolean): {
    current?: WorkspaceSnapshot; classification?: ClassificationConfig;
} {
    const authorized = Array.isArray(preflight.authorized_files) && preflight.authorized_files.every(item => typeof item === 'string')
        ? preflight.authorized_files as string[] : changedFiles;
    let classification: ClassificationConfig | undefined;
    for (const includeUntracked of untrackedModes) {
        const snapshot = readTaskWorkspaceSnapshot(targetRoot, String(preflight.task_id || ''), source,
            includeUntracked, authorized, request);
        if (snapshot.scope_sha256 === metrics.scope_sha256
            && snapshot.scope_content_sha256 === metrics.scope_content_sha256
            && snapshot.changed_files_sha256 === metrics.changed_files_sha256
            && snapshot.changed_lines_total === metrics.changed_lines_total
            && isDeepStrictEqual(snapshot.changed_files, changedFiles)) return { current: snapshot, classification };
        // Existing decisions survive the same ordinary-docs extension that compile/review reuse
        // accepts. Reuse the snapshot's captured content observations; never admit executable,
        // test, config or removed scope, or use this exception to authorize a new selection.
        const added = allowAddedDocs
            ? snapshot.changed_files.filter(file => !changedFiles.includes(file)) : [];
        if (added.length && changedFiles.every(file => snapshot.changed_files.includes(file))) {
            const docsClassification = classification ??= getClassificationConfig(targetRoot);
            if (added.every(file => isSafeOrdinaryDocumentationPath(file, docsClassification))
                && buildScopeContentFingerprint(targetRoot, source, changedFiles) === metrics.scope_content_sha256) {
                return { current: snapshot, classification };
            }
        }
    }
    return { classification };
}

/** Trust only the latest classified bytes in this task entry and an unchanged native scope. */
export function readCurrentPreflight(roots: WorkflowCommandRoots, taskId: string, entryHash: string, allowDocsOnlyExtension = false,
    selected?: { preflight_sha256: string; preflight_scope: PreflightScope }, workspaceSnapshotRequest?: WorkspaceSnapshotRequest): {
    hash: string; changedFiles: string[]; scope: PreflightScope;
    classification?: ClassificationConfig;
    recordedFailureRecheck?: ReturnType<typeof readPreflightRecordedFailureRecheck>;
} {
    const eventsRoot = path.join(roots.bundleRoot, 'runtime/task-events');
    const timeline = path.join(eventsRoot, `${taskId}.jsonl`);
    return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
        const classified = readClassifiedPreflight(roots.targetRoot, taskId, entryHash, timeline);
        const { hash, preflight, changedFiles, metrics, details } = classified;
        // A different authenticated scope already disproves the old selection. Reject before
        // asking Git for live scope; successful admission still performs every freshness check.
        if (selected && hash !== selected.preflight_sha256
            && !isDeepStrictEqual({ scope_sha256: metrics.scope_sha256, scope_content_sha256: metrics.scope_content_sha256 },
                selected.preflight_scope)) fail('the authenticated preflight differs from the selected task scope.');
        const source = typeof preflight.detection_source === 'string' ? preflight.detection_source : '';
        const split = parseSplitCheckpointDetectionSource(source);
        if (!['git_auto', 'explicit_changed_files', 'git_staged_only', 'git_staged_plus_untracked'].includes(source) && !split) {
            fail('the current preflight has an unsupported change detection source.');
        }
        if (split) resolveAuthenticatedSplitCheckpointPreflightScope(roots.targetRoot, taskId, source, changedFiles);
        const untrackedModes = source === 'git_staged_only' || split ? [false]
            : typeof preflight.include_untracked === 'boolean' ? [preflight.include_untracked] : [true, false];
        const request = resolveWorkspaceSnapshotRequest(roots.targetRoot, workspaceSnapshotRequest);
        const { current, classification } = matchLiveSnapshot(roots.targetRoot, source, classified, request, untrackedModes,
            allowDocsOnlyExtension && !split);
        if (!current || metrics.changed_files_sha256 !== pathListSha256(changedFiles)
            || details.scope_sha256 !== metrics.scope_sha256 || details.scope_content_sha256 !== metrics.scope_content_sha256) {
            fail('the authenticated preflight is stale for the current worktree; refresh preflight.');
        }
        // Closeout evidence such as TASK.md does not take part in any test; the navigator ignores its later edits too.
        const testedFiles = changedFiles.filter(file => !isCloseoutEvidencePath(file));
        if (!split && source.startsWith('git_staged_') && testedFiles.length > 0 && request.hasUnstagedChanges(testedFiles)) {
            fail('preflight files differ from the current worktree; refresh preflight.');
        }
        if (split && request.hasHeadChanges(changedFiles)) {
            fail('preflight files differ from the current worktree; refresh preflight.');
        }
        const isRecordedFailureRecheck = isPlainRecord(preflight.triggers) && preflight.triggers.recorded_failure_recheck === true;
        const recordedFailureRecheck = isRecordedFailureRecheck ? readPreflightRecordedFailureRecheck(preflight) : null;
        if (isRecordedFailureRecheck && (!recordedFailureRecheck || current.changed_files.length > 0
            || ((source !== 'git_auto' || !current.include_untracked) && request.read('git_auto', true, []).changed_files.length > 0))) {
            fail('the recorded failure recheck requires a native command binding and a clean workspace; refresh preflight.');
        }
        return { hash, changedFiles, ...(classification ? { classification } : {}),
            ...(recordedFailureRecheck ? { recordedFailureRecheck } : {}),
            scope: { scope_sha256: String(metrics.scope_sha256), scope_content_sha256: String(metrics.scope_content_sha256) } };
    });
}
