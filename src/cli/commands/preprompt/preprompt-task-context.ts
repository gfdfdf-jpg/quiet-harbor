import { TASK_QUEUE_FILENAME } from '../../../core/orchestration-constants';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { parseCanonicalActiveTaskQueue, parseTaskMdTableRow } from '../../../core/task-md-table';
import {
    assertCanonicalTaskId,
    buildKnownReviewArtifactSuffixes,
    isCanonicalTaskId,
    parseKnownReviewArtifactTaskId
} from '../../../core/task-ids';
import { REVIEW_CAPABILITY_KEYS } from '../../../core/review-capabilities';
import {
    buildTargetBundleRelativePath,
    resolveBundleRootForTarget
} from '../../../core/constants';
import { getWorkspaceSnapshot } from '../../../gates/compile/compile-gate';
import { resolvePathInsideRepo } from '../../../gates/shared/helpers';
import { formatStatusSnapshotCompact, getStatusSnapshot } from '../../../validators/status';
import { getWhyBlocked } from '../../../validators/why-blocked';
import { buildTaskContextSelection } from './preprompt-task-context-selection';
import { buildTaskContinuation, buildStartupScopeBlocker } from './preprompt-task-commands';
import { readPlannedChangedFiles } from './preprompt-optional-skill-phase';
import { buildOptionalSkillsDiagnostics } from './preprompt-optional-skills';
import { toPortableRepoPath } from './preprompt-paths';
import { buildProjectMemoryBrief } from './preprompt-project-memory';

export { readPlannedChangedFiles } from './preprompt-optional-skill-phase';
export { buildOptionalSkillsDiagnostics, readOptionalSkillPolicyModeSafe } from './preprompt-optional-skills';
export { fileExists, toPortableRepoPath } from './preprompt-paths';
export {
    addUnique,
    buildProjectMemoryBrief,
    inferProjectMemorySuggestedFileNames,
    matchesAnySignal,
    type ProjectMemoryBrief
} from './preprompt-project-memory';

const MAX_PREPROMPT_CHANGED_FILES = 12;
const MAX_PREPROMPT_REVIEW_ARTIFACTS = 12;
const MAX_PREPROMPT_ARTIFACT_BYTES = 1024 * 1024;

export interface TaskQueueRow {
    id: string;
    status: string;
    priority: string;
    area: string;
    title: string;
    owner: string;
    updated: string;
    profile: string;
    notes: string;
}

export interface ExistingTaskArtifacts {
    review_artifacts: string[];
    review_artifacts_total_count: number;
    review_artifacts_truncated: boolean;
    review_artifacts_omitted_count: number;
    timeline_exists: boolean;
    timeline_path: string;
}

export interface BoundedListResult<T> {
    items: T[];
    total_count: number;
    truncated: boolean;
    omitted_count: number;
}

export interface JsonArtifactReadResult<T extends Record<string, unknown>> {
    payload: T;
    sha256: string;
}

export function computeSha256FromText(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

function resolveBriefPath(repoRoot: string, filePath: string): string {
    const confinedPath = resolvePathInsideRepo(filePath, repoRoot, { allowMissing: true, enforceInside: true });
    if (!confinedPath) {
        throw new Error('A nonempty repository-confined brief path is required.');
    }
    return confinedPath;
}

export function readJsonArtifactIfExists<T extends Record<string, unknown>>(
    filePath: string,
    options: { includeSha?: boolean; repoRoot?: string; taskId?: string } = {}
): JsonArtifactReadResult<T> | null {
    try {
        if (options.repoRoot) {
            filePath = resolveBriefPath(options.repoRoot, filePath);
        }
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()
            || fs.statSync(filePath).size > MAX_PREPROMPT_ARTIFACT_BYTES) {
            return null;
        }
        const fileText = fs.readFileSync(filePath, 'utf8');
        const payload = JSON.parse(fileText) as T;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)
            || (options.taskId && payload.task_id !== options.taskId)) {
            return null;
        }
        return {
            payload,
            sha256: options.includeSha === true ? computeSha256FromText(fileText) : ''
        };
    } catch {
        return null;
    }
}

export function boundList<T>(items: T[], limit: number): BoundedListResult<T> {
    const normalizedLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : items.length;
    const boundedItems = items.slice(0, normalizedLimit);
    return {
        items: boundedItems,
        total_count: items.length,
        truncated: items.length > boundedItems.length,
        omitted_count: Math.max(items.length - boundedItems.length, 0)
    };
}

function readTaskTable(taskPath: string): string {
    return fs.existsSync(taskPath) && fs.statSync(taskPath).isFile() ? fs.readFileSync(taskPath, 'utf8') : '';
}

function findTaskRow(taskTable: string, taskId: string): TaskQueueRow | null {
    const lines = taskTable.split(/\r?\n/);
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed.startsWith('|')) {
            continue;
        }
        const cells = parseTaskMdTableRow(rawLine);
        if (cells.length < 9) {
            continue;
        }
        if (cells[0].trimmed.toLowerCase() === 'id' || cells[0].trimmed.startsWith('-') || cells[0].trimmed.startsWith('=')) {
            continue;
        }
        if (cells[0].trimmed !== taskId) {
            continue;
        }
        return {
            id: cells[0].trimmed,
            status: cells[1].trimmed,
            priority: cells[2].trimmed,
            area: cells[3].trimmed,
            title: cells[4].trimmed,
            owner: cells[5].trimmed,
            updated: cells[6].trimmed,
            profile: cells[7].trimmed,
            notes: cells.slice(8).map((cell) => cell.trimmed).join(' | ').trim()
        };
    }
    return null;
}

function retainedDescendantIds(targetRoot: string, prefix: string, taskTable: string): Set<string> {
    const ids = new Set<string>();
    for (const row of parseCanonicalActiveTaskQueue(taskTable).rows) {
        if (row.taskId.startsWith(prefix)) ids.add(row.taskId);
    }
    // A row can disappear from a local queue while its timeline or ledger remains.
    // Only the filenames are needed for this advisory listing.
    const runtime = path.join(resolveBundleRootForTarget(targetRoot), 'runtime');
    for (const [directory, extension] of [['task-events', '.jsonl'], ['task-ledger', '.json']]) {
        const root = resolveBriefPath(targetRoot, path.join(runtime, directory));
        if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) continue;
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith(extension)) continue;
            const id = entry.name.slice(0, -extension.length);
            if (isCanonicalTaskId(id)) ids.add(id);
        }
    }
    return ids;
}

function taskReviewNames(targetRoot: string, reviewsRoot: string, taskId: string, taskTable: string): string[] {
    const prefix = `${taskId}-`;
    const suffixes = buildKnownReviewArtifactSuffixes(REVIEW_CAPABILITY_KEYS);
    const owned: string[] = [];
    const nonstandard: string[] = [];
    const descendants = new Set<string>();
    for (const name of fs.readdirSync(reviewsRoot)) {
        if (!name.startsWith(prefix)) continue;
        // Exact ownership wins even when a child ID ends in a review type such as "code".
        const owner = parseKnownReviewArtifactTaskId(name, suffixes);
        if (owner === taskId) owned.push(name);
        else if (owner === null) nonstandard.push(name);
        else if (owner.startsWith(prefix)) descendants.add(owner);
    }
    if (!nonstandard.length) return owned;
    for (const id of retainedDescendantIds(targetRoot, prefix, taskTable)) descendants.add(id);
    // Require evidence for every descendant. Numeric segments can also be local
    // suffixes such as 2026-12-12.log, just as a word can be a local label.
    return owned.concat(nonstandard.filter(name => {
        for (let end = name.indexOf('-', prefix.length); end !== -1; end = name.indexOf('-', end + 1)) {
            if (descendants.has(name.slice(0, end))) return false;
        }
        return true;
    }));
}

export function listTaskArtifacts(
    targetRoot: string,
    taskId: string,
    taskTable = readTaskTable(resolveBriefPath(targetRoot, path.join(targetRoot, TASK_QUEUE_FILENAME)))
): ExistingTaskArtifacts {
    const bundleRoot = resolveBundleRootForTarget(targetRoot);
    const reviewsRoot = resolveBriefPath(targetRoot, path.join(bundleRoot, 'runtime', 'reviews'));
    const timelinePath = resolveBriefPath(targetRoot, path.join(bundleRoot, 'runtime', 'task-events', `${taskId}.jsonl`));
    const reviewArtifacts = fs.existsSync(reviewsRoot) && fs.statSync(reviewsRoot).isDirectory()
        ? taskReviewNames(targetRoot, reviewsRoot, taskId, taskTable)
            .map((entry) => {
                const absolutePath = path.join(reviewsRoot, entry);
                let modifiedTimeMs = 0;
                try {
                    modifiedTimeMs = fs.statSync(resolveBriefPath(targetRoot, absolutePath)).mtimeMs;
                } catch {
                    modifiedTimeMs = 0;
                }
                return {
                    path: buildTargetBundleRelativePath(targetRoot, `runtime/reviews/${entry}`),
                    modified_time_ms: modifiedTimeMs
                };
            })
            .sort((left, right) => (
                right.modified_time_ms - left.modified_time_ms
                || left.path.localeCompare(right.path)
            ))
            .map((entry) => entry.path)
        : [];
    const boundedArtifacts = boundList(reviewArtifacts, MAX_PREPROMPT_REVIEW_ARTIFACTS);
    return {
        review_artifacts: boundedArtifacts.items,
        review_artifacts_total_count: boundedArtifacts.total_count,
        review_artifacts_truncated: boundedArtifacts.truncated,
        review_artifacts_omitted_count: boundedArtifacts.omitted_count,
        timeline_exists: fs.existsSync(timelinePath) && fs.statSync(timelinePath).isFile(),
        timeline_path: buildTargetBundleRelativePath(targetRoot, `runtime/task-events/${taskId}.jsonl`)
    };
}

export function readTaskTimelineEvents(targetRoot: string, taskId: string): string[] {
    const timelinePath = resolveBriefPath(targetRoot, path.join(resolveBundleRootForTarget(targetRoot), 'runtime', 'task-events', `${taskId}.jsonl`));
    if (!fs.existsSync(timelinePath) || !fs.statSync(timelinePath).isFile()) {
        return [];
    }
    const eventTypes: string[] = [];
    for (const line of fs.readFileSync(timelinePath, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) {
            continue;
        }
        try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            const eventType = String(parsed.event_type || '').trim().toUpperCase();
            if (eventType) {
                eventTypes.push(eventType);
            }
        } catch {
            // Ignore malformed lines in this read-only bootstrap view.
        }
    }
    return eventTypes;
}

export function summarizeWorkspaceSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
    const changedFiles = Array.isArray(snapshot.changed_files)
        ? snapshot.changed_files.map((entry) => String(entry)).filter(Boolean)
        : [];
    const boundedChangedFiles = boundList(changedFiles, MAX_PREPROMPT_CHANGED_FILES);
    return {
        ...snapshot,
        changed_files: boundedChangedFiles.items,
        changed_files_total_count: Number(snapshot.changed_files_count || changedFiles.length) || 0,
        changed_files_truncated: boundedChangedFiles.truncated,
        changed_files_omitted_count: boundedChangedFiles.omitted_count
    };
}

function readWorkspaceSnapshotSummary(
    targetRoot: string,
    detectionSource: 'git_auto' | 'git_staged_plus_untracked'
): Record<string, unknown> {
    try {
        return summarizeWorkspaceSnapshot(getWorkspaceSnapshot(targetRoot, detectionSource, true, []));
    } catch {
        return summarizeWorkspaceSnapshot({
            detection_source: detectionSource,
            use_staged: detectionSource === 'git_staged_plus_untracked',
            include_untracked: true,
            changed_files: [],
            changed_files_count: 0,
            additions_total: 0,
            deletions_total: 0,
            changed_lines_total: 0,
            changed_files_sha256: null,
            scope_sha256: null
        });
    }
}

export function getRequiredReviewTypes(preflightPayload: Record<string, unknown> | null): string[] {
    const requiredReviews = preflightPayload?.required_reviews;
    if (!requiredReviews || typeof requiredReviews !== 'object' || Array.isArray(requiredReviews)) {
        return [];
    }
    return Object.entries(requiredReviews)
        .filter(([, value]) => value === true)
        .map(([reviewType]) => reviewType)
        .sort();
}

export function buildTaskBrief(targetRoot: string, taskId: string, initAnswersPath?: string): Record<string, unknown> {
    assertCanonicalTaskId(taskId);
    const bundleRoot = resolveBundleRootForTarget(targetRoot);
    resolveBriefPath(targetRoot, path.join(bundleRoot, 'runtime', 'reviews'));
    resolveBriefPath(targetRoot, path.join(bundleRoot, 'runtime', 'task-events', `${taskId}.jsonl`));
    const continuation = buildTaskContinuation(targetRoot, taskId);
    const taskPath = resolveBriefPath(targetRoot, path.join(targetRoot, TASK_QUEUE_FILENAME));
    const taskTable = readTaskTable(taskPath);
    const taskRow = findTaskRow(taskTable, taskId);
    if (!taskRow) {
        throw new Error(`Task '${taskId}' was not found in TASK.md.`);
    }

    const statusSnapshot = getStatusSnapshot(targetRoot, initAnswersPath, undefined, { readOnly: true });
    const workspaceSnapshot = readWorkspaceSnapshotSummary(targetRoot, 'git_auto');
    const stagedWorkspaceSnapshot = readWorkspaceSnapshotSummary(targetRoot, 'git_staged_plus_untracked');
    const whyBlocked = getWhyBlocked(targetRoot);
    const taskArtifacts = listTaskArtifacts(targetRoot, taskId, taskTable);
    const eventTypes = readTaskTimelineEvents(targetRoot, taskId);
    const taskModePath = path.join(bundleRoot, 'runtime', 'reviews', `${taskId}-task-mode.json`);
    const preflightPath = path.join(bundleRoot, 'runtime', 'reviews', `${taskId}-preflight.json`);
    const taskModeArtifact = readJsonArtifactIfExists<Record<string, unknown>>(taskModePath, { repoRoot: targetRoot, taskId });
    const preflightArtifact = readJsonArtifactIfExists<Record<string, unknown>>(preflightPath, { includeSha: true, repoRoot: targetRoot, taskId });
    const taskModePayload = taskModeArtifact?.payload || null;
    const preflightPayload = preflightArtifact?.payload || null;
    const optionalSkillsDiagnostics = buildOptionalSkillsDiagnostics(
        targetRoot,
        targetRoot,
        bundleRoot,
        taskId,
        String(taskRow.title || taskModePayload?.task_summary || ''),
        preflightPath,
        preflightPayload,
        preflightArtifact?.sha256 || null,
        taskModePayload
    );
    const requiredReviewTypes = getRequiredReviewTypes(preflightPayload);
    const existingChangedFiles = Array.isArray(preflightPayload?.changed_files)
        ? preflightPayload?.changed_files.map((entry) => String(entry)).filter(Boolean)
        : readPlannedChangedFiles(taskModePayload);
    const projectMemory = buildProjectMemoryBrief(targetRoot, bundleRoot, taskRow, existingChangedFiles);
    const contextSelection = buildTaskContextSelection({
        continuation,
        canonicalEntrypoint: statusSnapshot.canonicalEntrypoint,
        bundlePath: toPortableRepoPath(targetRoot, bundleRoot),
        optionalSkillPaths: Array.isArray(optionalSkillsDiagnostics?.selected_installed_skill_paths)
            && !optionalSkillsDiagnostics?.blocker
            ? optionalSkillsDiagnostics.selected_installed_skill_paths.map(String)
            : [],
        projectMemoryReadFirst: projectMemory.read_first
    });
    const boundedPreflightChangedFiles = boundList(existingChangedFiles, MAX_PREPROMPT_CHANGED_FILES);
    const startupScopeBlocker = buildStartupScopeBlocker(
        existingChangedFiles,
        Number(workspaceSnapshot.changed_files_count || 0),
        Number(stagedWorkspaceSnapshot.changed_files_count || 0)
    );
    const startupPending = continuation.next_gate === 'enter-task-mode';
    const startupCommands = startupPending && continuation.action?.command
        ? [continuation.action.command]
        : [];
    const currentTaskBlockers = [
        ...whyBlocked.blocked_tasks,
        ...whyBlocked.in_progress_tasks
    ].filter((entry) => entry.task.id === taskId);

    return {
        schema_version: 3,
        command: 'preprompt task',
        rule_search_required: false,
        project_memory: projectMemory,
        continuation,
        context_selection: contextSelection,
        task: {
            ...taskRow,
            timeline_event_count: eventTypes.length,
            current_stage: continuation.next_gate || continuation.status.toLowerCase()
        },
        workspace: {
            target_root: targetRoot.replace(/\\/g, '/'),
            bundle_root: bundleRoot.replace(/\\/g, '/'),
            status_compact: formatStatusSnapshotCompact(statusSnapshot),
            ready_for_tasks: statusSnapshot.readyForTasks,
            active_profile: statusSnapshot.activeProfile,
            current_dirty_workspace: workspaceSnapshot
        },
        artifacts: {
            ...taskArtifacts,
            has_task_mode: taskModePayload !== null,
            has_preflight: preflightPayload !== null,
            task_mode_path: buildTargetBundleRelativePath(targetRoot, `runtime/reviews/${taskId}-task-mode.json`),
            preflight_path: buildTargetBundleRelativePath(targetRoot, `runtime/reviews/${taskId}-preflight.json`)
        },
        diagnostics: {
            artifact_presence_is_advisory: true,
            why_blocked: currentTaskBlockers,
            required_review_types: requiredReviewTypes,
            latest_preflight: preflightPayload ? {
                mode: preflightPayload.mode || null,
                detection_source: preflightPayload.detection_source || null,
                changed_files: boundedPreflightChangedFiles.items,
                changed_files_total_count: boundedPreflightChangedFiles.total_count,
                changed_files_truncated: boundedPreflightChangedFiles.truncated,
                changed_files_omitted_count: boundedPreflightChangedFiles.omitted_count,
                required_reviews: preflightPayload.required_reviews || {}
            } : null,
            task_mode: taskModePayload ? {
                provider: taskModePayload.provider || null,
                effective_depth: taskModePayload.effective_depth || null,
                orchestrator_work: taskModePayload.orchestrator_work === true,
                dirty_workspace_baseline: taskModePayload.dirty_workspace_baseline || null
            } : null,
            ...(optionalSkillsDiagnostics ? { optional_skills: optionalSkillsDiagnostics } : {})
        },
        commands: {
            startup_pending: startupPending,
            startup_scope_blocker: startupPending ? startupScopeBlocker : null,
            startup_commands: startupCommands,
            post_implementation_sequence_available: false,
            post_implementation_sequence_blocker: 'Schema 3 replaces command batches with continuation.action; rerun continuation.navigator_command before acting.',
            post_implementation_commands: []
        }
    };
}
