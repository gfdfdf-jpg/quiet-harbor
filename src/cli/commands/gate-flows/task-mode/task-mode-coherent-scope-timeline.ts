import { isPlainRecord } from '../../../../core/records';
import { joinOrchestratorPath } from '../../../../core/orchestrator-paths';
import { workspacePlannedFilesDigest } from '../../../../core/workspace-planned-files';
import type { TaskModeEvidenceResult } from '../../../../gates/task-mode/task-mode-contracts';
import { inspectTaskEventFile, readTaskTimelineJsonlEntries, signedTaskHistoryEntries } from '../../../../gate-runtime/task-events';

export function readCoherentScopeTimeline(repoRoot: string, taskId: string, allowLegacyOnly = false): Readonly<Record<string, unknown>>[] {
    const events: Readonly<Record<string, unknown>>[] = [];
    const result = inspectTaskEventFile(joinOrchestratorPath(repoRoot, 'runtime/task-events/' + taskId + '.jsonl'), taskId,
        { onIntegrityEvent: event => { events.push(event); } });
    if (result.status === 'PASS' || result.status === 'PASS_WITH_LEGACY_PREFIX') return events;
    if (allowLegacyOnly && result.status === 'LEGACY_ONLY') return [];
    throw new Error('Coherent scope expansion requires an authenticated task timeline.');
}

export function coherentEventHash(event?: Readonly<Record<string, unknown>>): string | null {
    return isPlainRecord(event?.integrity) && typeof event.integrity.event_sha256 === 'string' ? event.integrity.event_sha256 : null;
}

/** Follow the signed scope across restarts of the same plan. A plain restart grants no new paths. */
export function coversApprovedPlanDrift(repoRoot: string, taskId: string, mode: TaskModeEvidenceResult,
    extraFiles: readonly string[], events = readCoherentScopeTimeline(repoRoot, taskId)): boolean {
    const plan = mode.plan;
    if (!plan?.plan_sha256 || !extraFiles.every(file => mode.planned_changed_files.includes(file))) return false;
    const planned = new Set(mode.planned_changed_files);
    const remaining = new Set(extraFiles);
    for (const event of events.slice().reverse()) {
        if (['TASK_DONE', 'TASK_RESET', 'TASK_DISCARDED'].includes(String(event.event_type))) break;
        if (event.event_type !== 'TASK_MODE_ENTERED') continue;
        const details = event.details;
        if (event.actor !== 'gate' || event.outcome !== 'PASS' || !isPlainRecord(details)
            || details.plan_sha256 !== plan.plan_sha256 || details.planned_source_visibility_sha256 !==
                workspacePlannedFilesDigest(taskId, [...planned, ...(plan.scope_files ?? [])], plan.plan_sha256)) break;
        const approval = details.coherent_scope_approval;
        if (!approval) continue;
        if (!isPlainRecord(approval) || !Array.isArray(approval.added_files)) break;
        for (const file of approval.added_files) {
            planned.delete(file);
            remaining.delete(file);
        }
        if (!remaining.size) return true;
    }
    return false;
}

export function currentCoherentClassification(events: readonly Readonly<Record<string, unknown>>[]) {
    const classify = [...events].reverse().find(event => ['TASK_MODE_ENTERED', 'PREFLIGHT_STARTED', 'PREFLIGHT_CLASSIFIED', 'PREFLIGHT_FAILED',
        'TASK_RESET', 'TASK_DISCARDED'].includes(String(event.event_type)));
    return classify?.event_type === 'PREFLIGHT_CLASSIFIED' && classify.actor === 'gate'
        && isPlainRecord(classify.details) ? { event: classify, details: classify.details } : null;
}

export function readLatestCoherentTaskEntry(repoRoot: string, taskId: string) {
    return signedTaskHistoryEntries(readTaskTimelineJsonlEntries(
        joinOrchestratorPath(repoRoot, 'runtime/task-events/' + taskId + '.jsonl')))
        .filter(item => item.record?.event_type === 'TASK_MODE_ENTERED').at(-1);
}
