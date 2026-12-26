import * as path from 'node:path';
import { pathExists } from '../../core/filesystem';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import {
    collectTimelineSummaryForDoctor,
    type DoctorTimelineSummary
} from '../../gate-runtime/timeline-summary';
import { readTaskQueueStatusMap } from '../task-status-map';

/** Checks the recorded task timelines against the statuses the task queue names now. */
export function collectTimelineEvidence(targetRoot: string, bundlePath: string): DoctorTimelineSummary {
    const taskPath = path.join(targetRoot, TASK_QUEUE_FILENAME);
    const taskStatuses = readTaskQueueStatusMap(taskPath, pathExists(taskPath));
    return collectTimelineSummaryForDoctor(bundlePath, { taskStatuses });
}
