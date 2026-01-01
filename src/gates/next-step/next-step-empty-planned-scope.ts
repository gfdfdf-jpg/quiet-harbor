import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import { workspacePlannedFilesDigest } from '../../core/workspace-planned-files';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { selectVerifiedEvents, verifiedEventPosition } from '../../gate-runtime/timeline/task-verified-event-index';
import { joinOrchestratorPath } from '../shared/helpers';
import type { NextStepResolutionContext } from './next-step-resolution-context';

/** The verified timeline of a completed entry proves by itself that the task planned no files. */
export function hasCompletedEntryWithEmptyPlannedScope({
    repoRoot, taskId, taskEventsPath, taskMode, taskModePath
}: NextStepResolutionContext): boolean {
    if (taskMode?.task_id !== taskId || taskMode.status !== 'PASSED' || taskMode.outcome !== 'PASS'
        || taskMode.plan !== null || !Array.isArray(taskMode.planned_changed_files) || taskMode.planned_changed_files.length !== 0) return false;
    const canonicalTimeline = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
    if (path.relative(canonicalTimeline, taskEventsPath) !== '') return false;
    const index = readInvocationVerifiedEventIndex(taskEventsPath, taskId);
    if (!index) return false;
    const entry = selectVerifiedEvents(index, ['TASK_MODE_ENTERED'], { normalized: true }).at(-1);
    if (entry?.actor !== 'gate' || entry.outcome !== 'PASS' || !entry.integrity || !isPlainRecord(entry.details)
        || typeof entry.details.artifact_path !== 'string'
        || path.relative(taskModePath, path.resolve(repoRoot, entry.details.artifact_path)) !== ''
        || entry.details.plan_guided !== false || entry.details.plan_path !== null || entry.details.plan_sha256 !== null
        || entry.details.planned_source_visibility_sha256 !== workspacePlannedFilesDigest(taskId, [])) return false;
    // Compare each type's last event; single-type views are shared, so no merged list is built per call.
    const last = (type: string) => selectVerifiedEvents(index, [type], { normalized: true }).at(-1);
    const completion = last('COMPLETION_GATE_PASSED');
    if (completion?.event_type !== 'COMPLETION_GATE_PASSED' || completion.actor !== 'gate'
        || completion.outcome !== 'PASS' || !completion.integrity) return false;
    const completionPosition = verifiedEventPosition(completion)!;
    return completionPosition > verifiedEventPosition(entry)! && ['COMPLETION_GATE_FAILED',
        'TASK_RESET', 'TASK_DISCARDED', 'PREFLIGHT_STARTED', 'PREFLIGHT_CLASSIFIED', 'COMPILE_GATE_PASSED', 'COMPILE_GATE_FAILED',
        'REVIEW_CYCLE_RESTARTED', 'COHERENT_CYCLE_RESTARTED'].every(type => {
        const later = last(type);
        return !later || verifiedEventPosition(later)! < completionPosition;
    });
}
