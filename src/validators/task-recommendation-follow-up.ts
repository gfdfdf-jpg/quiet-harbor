import * as path from 'node:path';

import { joinOrchestratorPath, toPosix } from '../core/orchestrator-paths';
import type { TaskQueueEntry } from '../core/task-queue-read';
import { extractParentFollowUpArtifactPaths } from '../gates/next-step/next-step-review-artifact-readers';
import { readGroupedFollowUpEntryRefusal } from '../gates/review/review-follow-up-lineage';
import { buildTaskQueueFollowUpFingerprintIndex } from '../gates/review/review-follow-up-queue';
import type { ReportTaskQueueRow } from '../reports/report-data/types';

const FOLLOW_UP_SUFFIX = /-F[1-9][0-9]*$/iu;

function parentIdOf(taskId: string): string {
    return taskId.replace(FOLLOW_UP_SUFFIX, '');
}

function asTaskEntry(row: ReportTaskQueueRow): TaskQueueEntry {
    return {
        taskId: row.task_id, status: row.status, area: row.area, title: row.title,
        profile: row.profile, notes: row.notes
    };
}

function recoverableLaneTargets(
    repoRoot: string,
    taskEntry: TaskQueueEntry,
    parentNotes: string
): string[] {
    const parentTaskId = parentIdOf(taskEntry.taskId);
    const lanes = buildTaskQueueFollowUpFingerprintIndex(
        new Map([[taskEntry.taskId, taskEntry]]), parentTaskId
    )?.groupedByTask.get(taskEntry.taskId);
    const archive = (file: string): string => toPosix(path.relative(
        repoRoot, joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', file))
    ));
    const target = (lane: string): string => lane + ': '
        + archive(parentTaskId + '-' + lane + '-findings-follow-ups.json');
    if (lanes?.size) return [...lanes.keys()].sort().map(target);

    const laneFilePattern = /^([a-z0-9_-]+)-findings-follow-ups\.json$/u;
    const prefix = parentTaskId + '-';
    const parentLanes = extractParentFollowUpArtifactPaths(parentNotes, taskEntry.taskId)
        .map((artifact) => path.posix.basename(toPosix(artifact)))
        .filter((name) => name.startsWith(prefix))
        .map((name) => laneFilePattern.exec(name.slice(prefix.length))?.[1])
        .filter((lane): lane is string => Boolean(lane));
    return parentLanes.length ? [...new Set(parentLanes)].sort().map(target) : [
        'parent review evidence: ' + archive('')
    ];
}

export function readReviewFollowUpRecommendationProblem(
    repoRoot: string,
    row: ReportTaskQueueRow,
    canonicalTaskId: string,
    queueNotesById: ReadonlyMap<string, string>
): string | null {
    const parentId = parentIdOf(canonicalTaskId);
    if (parentId === canonicalTaskId) return null;
    let refusal: string | null;
    try {
        // Recommendations use the same read-only admission decision as the actual start.
        refusal = readGroupedFollowUpEntryRefusal(repoRoot, canonicalTaskId, row.notes);
        if (!refusal) return null;
    } catch {
        refusal = 'Authenticated follow-up evidence could not be read.';
    }
    const reason = refusal.replace(/\s+/gu, ' ').trim();
    const targets = recoverableLaneTargets(repoRoot, { ...asTaskEntry(row), taskId: canonicalTaskId },
        queueNotesById.get(parentId) ?? '').join(', ');
    return 'Follow-up ' + canonicalTaskId + ' not recommended: '
        + (reason || 'Authenticated follow-up evidence is unavailable.') + ' Check ' + targets
        + '. Restore the original verified evidence and retry; TASK.md was not changed.';
}
