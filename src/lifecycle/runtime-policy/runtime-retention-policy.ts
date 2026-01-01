import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBundleName } from '../../core/constants';

import type { TaskHistoryLedgerScanStatus } from '../../gate-runtime/timeline/task-history-ledger-reader';
import {
    collectRuntimeTaskState,
    readTaskQueueStatusToken
} from '../../core/active-task-state';
import { parseCanonicalActiveTaskQueue, type CanonicalActiveTaskQueueRow } from '../../core/task-md-table';
import { assertCanonicalTaskId } from '../../core/task-ids';
import {
    queryPerformanceQualifiedTaskActivitySummaries,
    SQLITE_BULK_QUERY_MIN_TASK_EVENT_FILES
} from '../../runtime/sqlite-catalog';
import { inspectCompletedTaskEvidenceBatch } from '../cleanup/completed-task-evidence';
import { groupRetentionCandidatesByTask, type CandidateGroup } from './runtime-retention-candidates';
import {
    classifyTaskPreview,
    resolveHealthyDonePreview,
    type RuntimeRetentionHealthState,
    type RuntimeRetentionTaskPreview,
    type RuntimeRetentionTier
} from './runtime-retention-classification';
import { loadRuntimeRetentionPolicy, resolveRuntimeRetentionPolicyConfigPath } from './runtime-retention-config';

export { contributesToRetentionAge, newestArtifactMtime } from './runtime-retention-candidates';
export type { RuntimeRetentionHealthState, RuntimeRetentionTaskPreview, RuntimeRetentionTier } from './runtime-retention-classification';
export {
    loadRuntimeRetentionPolicy,
    readRuntimeRetentionPolicyDocument,
    resolveRuntimeRetentionPolicyConfigPath,
    type RuntimeRetentionPolicy,
    type RuntimeRetentionPolicyDocument
} from './runtime-retention-config';

export interface RuntimeRetentionPreviewSummary {
    policy_path: string;
    config_version: number;
    task_count: number;
    eligible_now_count: number;
    tiers: Record<RuntimeRetentionTier, number>;
    health_states: Record<RuntimeRetentionHealthState, number>;
    ledger_statuses: Record<TaskHistoryLedgerScanStatus, number>;
    tasks: RuntimeRetentionTaskPreview[];
}

export interface RuntimeRetentionPreviewOptions {
    now?: Date;
    queryTaskActivitySummaries?: typeof queryPerformanceQualifiedTaskActivitySummaries;
}

const FOLLOW_UP_TASK_ID = /^(.+)-F[0-9]+$/iu;

function collectQueueStatuses(rows: readonly CanonicalActiveTaskQueueRow[], statuses = new Map<string, string>()): Map<string, string> {
    for (const row of rows) {
        const status = readTaskQueueStatusToken(row.status);
        if (status && (!statuses.has(row.taskId) || FOLLOW_UP_TASK_ID.test(row.taskId))) statuses.set(row.taskId, status);
    }
    return statuses;
}

function readRetentionQueueStatuses(
    targetRoot: string,
    candidateTaskCount: number,
    queryTaskActivitySummaries: typeof queryPerformanceQualifiedTaskActivitySummaries
): Map<string, string> {
    const statuses = new Map<string, string>();
    if (candidateTaskCount >= SQLITE_BULK_QUERY_MIN_TASK_EVENT_FILES) {
        const activityQuery = queryTaskActivitySummaries(targetRoot);
        if (activityQuery.source === 'sqlite') {
            for (const summary of activityQuery.value) {
                const status = readTaskQueueStatusToken(summary.status || '');
                if (status) statuses.set(summary.taskId, status);
            }
            // Follow-ups can be TODO with no runtime activity. Include the canonical queue too.
        }
    }

    const taskPath = path.join(targetRoot, TASK_QUEUE_FILENAME);
    if (!fs.existsSync(taskPath)) return statuses;
    try {
        const content = fs.readFileSync(taskPath, 'utf8');
        collectQueueStatuses(parseCanonicalActiveTaskQueue(content).rows, statuses);
    } catch {
        // Best-effort queue hints only; deletion safety still comes from canonical runtime evidence.
    }
    return statuses;
}

function resolveRetentionEvidenceWorkspace(targetRoot: string, bundleRoot: string): string | null {
    try {
        const workspaceRoot = fs.realpathSync.native(path.resolve(targetRoot));
        const runtimeBundleRoot = fs.realpathSync.native(path.resolve(bundleRoot));
        return path.relative(path.join(workspaceRoot, resolveBundleName()), runtimeBundleRoot) === ''
            ? workspaceRoot : null;
    } catch {
        // An unreadable or unrelated bundle cannot use this workspace's successful closeout.
        return null;
    }
}

export function buildRuntimeRetentionPreview(
    targetRoot: string,
    bundleRoot: string,
    candidates: ReadonlyArray<{ path: string; category: string; taskId?: string }>,
    options: RuntimeRetentionPreviewOptions = {}
): RuntimeRetentionPreviewSummary {
    return summarizeRetentionGroups(targetRoot, bundleRoot, groupRetentionCandidatesByTask(candidates), options);
}

// Batch purge has already selected tasks by age. Only their health and open follow-ups matter here.
export function readBatchTaskHealth(
    targetRoot: string,
    bundleRoot: string,
    taskIds: readonly string[]
): ReadonlyMap<string, Pick<RuntimeRetentionTaskPreview, 'health_state' | 'has_open_follow_up'>> {
    if (!taskIds.length) return new Map();
    const groups = new Map<string, CandidateGroup>();
    for (const id of taskIds) groups.set(assertCanonicalTaskId(id), { categories: new Set(), count: 0, newestMtimeMs: 0 });
    const tasks = summarizeRetentionGroups(targetRoot, bundleRoot, groups, {}).tasks;
    return new Map(tasks.map(task => [task.task_id, task]));
}

/** A parent stays protected while the runtime or the queue still shows one of its follow-ups as open. */
function collectOpenFollowUpsByParent(
    activeTaskIds: ReadonlySet<string>,
    queueStatuses: ReadonlyMap<string, string>
): ReadonlyMap<string, string[]> {
    const openTasks = new Set(activeTaskIds);
    for (const [id, status] of queueStatuses) {
        if (status !== 'DONE') openTasks.add(id);
    }
    const byParent = new Map<string, string[]>();
    for (const id of openTasks) {
        const parent = FOLLOW_UP_TASK_ID.exec(id)?.[1].toLowerCase();
        if (!parent) continue;
        const ids = byParent.get(parent) ?? [];
        ids.push(id);
        byParent.set(parent, ids);
    }
    return byParent;
}

export function readOpenFollowUpTaskIds(
    taskId: string, activeTaskIds: ReadonlySet<string>, queueRows: readonly CanonicalActiveTaskQueueRow[]
): readonly string[] {
    return collectOpenFollowUpsByParent(activeTaskIds, collectQueueStatuses(queueRows)).get(taskId.toLowerCase()) ?? [];
}

function summarizeRetentionGroups(
    targetRoot: string,
    bundleRoot: string,
    candidateGroups: ReadonlyMap<string, CandidateGroup>,
    options: RuntimeRetentionPreviewOptions
): RuntimeRetentionPreviewSummary {
    const evidenceWorkspace = resolveRetentionEvidenceWorkspace(targetRoot, bundleRoot);
    const runtimeBundleRoot = evidenceWorkspace === null ? bundleRoot : path.join(evidenceWorkspace, resolveBundleName());
    const policy = loadRuntimeRetentionPolicy(runtimeBundleRoot);
    const runtimeState = collectRuntimeTaskState(runtimeBundleRoot);
    const queueStatuses = readRetentionQueueStatuses(
        evidenceWorkspace ?? targetRoot,
        candidateGroups.size,
        options.queryTaskActivitySummaries ?? queryPerformanceQualifiedTaskActivitySummaries
    );
    const openParents = collectOpenFollowUpsByParent(runtimeState.activeTaskIds, queueStatuses);
    const nowMs = options.now?.getTime() ?? Date.now();
    const classified = Array.from(candidateGroups.entries())
        .map(([taskId, group]) => classifyTaskPreview(
            runtimeBundleRoot,
            taskId,
            group,
            policy,
            runtimeState,
            queueStatuses,
            nowMs
        ));
    const completedEvidence = inspectCompletedTaskEvidenceBatch({
        repoRoot: evidenceWorkspace ?? targetRoot, requireCommittedScope: false,
        taskIds: evidenceWorkspace === null ? []
            : classified.filter(task => task.resolveEarlierFailure).map(task => task.preview.task_id)
    });
    const tasks = classified.map(task => task.resolveEarlierFailure && completedEvidence.get(task.preview.task_id)?.eligible
        ? resolveHealthyDonePreview(task.preview, policy) : task.preview)
        .map((task): RuntimeRetentionTaskPreview => openParents.has(task.task_id.toLowerCase())
            ? { ...task, has_open_follow_up: true, eligible_now: false, health_state: 'active', retention_tier: 'active_evidence',
                reasons: ['An open follow-up still needs the parent history.'] }
            : task)
        .sort((left, right) => left.task_id.localeCompare(right.task_id));

    const tiers: Record<RuntimeRetentionTier, number> = {
        active_evidence: 0,
        compact_ledger_candidate: 0,
        compressed_forensic_candidate: 0
    };
    const healthStates: Record<RuntimeRetentionHealthState, number> = {
        active: 0,
        healthy_done: 0,
        blocked: 0,
        failed: 0,
        incomplete: 0,
        tampered: 0,
        ambiguous: 0
    };
    const ledgerStatuses: Record<TaskHistoryLedgerScanStatus, number> = {
        MISSING: 0,
        VERIFIED: 0,
        INCOMPLETE: 0,
        CONTRADICTORY: 0,
        INVALID: 0
    };

    for (const task of tasks) {
        tiers[task.retention_tier] += 1;
        healthStates[task.health_state] += 1;
        ledgerStatuses[task.ledger_status] += 1;
    }

    return {
        policy_path: resolveRuntimeRetentionPolicyConfigPath(runtimeBundleRoot),
        config_version: policy.version,
        task_count: tasks.length,
        eligible_now_count: tasks.filter((task) => task.eligible_now).length,
        tiers,
        health_states: healthStates,
        ledger_statuses: ledgerStatuses,
        tasks
    };
}

export function formatRuntimeRetentionPreviewLines(preview: RuntimeRetentionPreviewSummary): string[] {
    const lines: string[] = [];
    lines.push(`RuntimeRetentionPolicyPath: ${preview.policy_path.replace(/\\/g, '/')}`);
    lines.push(`RuntimeRetentionPreviewTasks: ${preview.task_count}`);
    lines.push(`RuntimeRetentionEligibleNow: ${preview.eligible_now_count}`);
    lines.push(
        'RuntimeRetentionTiers: '
        + `active=${preview.tiers.active_evidence}, `
        + `ledger=${preview.tiers.compact_ledger_candidate}, `
        + `forensic=${preview.tiers.compressed_forensic_candidate}`
    );
    lines.push(
        'RuntimeRetentionLedgerStatus: '
        + `verified=${preview.ledger_statuses.VERIFIED}, `
        + `missing=${preview.ledger_statuses.MISSING}, `
        + `incomplete=${preview.ledger_statuses.INCOMPLETE}, `
        + `contradictory=${preview.ledger_statuses.CONTRADICTORY}, `
        + `invalid=${preview.ledger_statuses.INVALID}`
    );
    lines.push('RuntimeRetentionTiersLegend: active_evidence=preserve, compact_ledger_candidate=ledger-history-after-verified-ledger, compressed_forensic_candidate=compress-heavy-problem-evidence, purge=confirm-only');
    if (preview.tasks.length > 0) {
        const sampleTasks = preview.tasks
            .slice(0, 5)
            .map((task) => `${task.task_id}:${task.health_state}->${task.retention_tier}:${task.ledger_status}${task.eligible_now ? ':eligible' : ''}`);
        lines.push(`RuntimeRetentionSample: ${sampleTasks.join(', ')}`);
    }
    return lines;
}
