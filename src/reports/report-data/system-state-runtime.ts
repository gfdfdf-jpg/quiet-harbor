import * as fs from 'node:fs';
import * as path from 'node:path';
import { scanTaskEventLocks } from '../../gate-runtime/task-events-locking-health';
import { collectTimelineSummaryForStatus } from '../../gate-runtime/timeline-summary';
import { joinOrchestratorPath } from '../../gates/shared/helpers';
import { normalizeStatusToken, signal } from './system-state-signal';
import type {
    ReportSystemState,
    ReportSystemStateHealth,
    ReportSystemStateSignal,
    ReportTaskListRow
} from './types';

const MAX_RUNTIME_SIGNAL_SCAN_ENTRIES = 512;
const MAX_TIMELINE_WARNING_DETAILS = 10;
const MAX_TIMELINE_WARNING_SUMMARY_TASKS = 5;

function countRuntimeArtifactFiles(repoRoot: string, fileNamePattern: RegExp): { count: number; truncated: boolean } {
    const runtimeRoot = joinOrchestratorPath(path.resolve(repoRoot), 'runtime');
    const searchRoots = [
        path.join(runtimeRoot, 'task-events'),
        path.join(runtimeRoot, 'full-suite'),
        path.join(runtimeRoot, 'locks')
    ];
    let count = 0;
    let visited = 0;
    let truncated = false;
    for (const root of searchRoots) {
        if (!fs.existsSync(root)) {
            continue;
        }
        const stack = [root];
        while (stack.length > 0 && visited < MAX_RUNTIME_SIGNAL_SCAN_ENTRIES) {
            const current = stack.pop() as string;
            for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
                visited += 1;
                if (visited > MAX_RUNTIME_SIGNAL_SCAN_ENTRIES) {
                    truncated = true;
                    break;
                }
                const entryPath = path.join(current, entry.name);
                if (entry.isDirectory()) {
                    stack.push(entryPath);
                } else if (fileNamePattern.test(entry.name)) {
                    count += 1;
                }
            }
        }
        if (stack.length > 0 || visited >= MAX_RUNTIME_SIGNAL_SCAN_ENTRIES) {
            truncated = true;
            break;
        }
    }
    return { count, truncated };
}

function summarizeTimelineWarningSubjects(warningDetails: Array<{ task_id: string | null; file_name: string }>): string {
    const subjects = Array.from(new Set(
        warningDetails.map((detail) => detail.task_id || detail.file_name).filter((value) => value.trim() !== '')
    ));
    if (subjects.length === 0) {
        return 'affected tasks are listed in details';
    }
    const sample = subjects.slice(0, MAX_TIMELINE_WARNING_SUMMARY_TASKS).join(', ');
    const suffix = subjects.length > MAX_TIMELINE_WARNING_SUMMARY_TASKS
        ? `, +${subjects.length - MAX_TIMELINE_WARNING_SUMMARY_TASKS} more`
        : '';
    return `affected: ${sample}${suffix}`;
}

function buildTimelineSignal(repoRoot: string, rows: ReportTaskListRow[], scanTimelines: boolean): ReportSystemStateSignal {
    const bundleRoot = joinOrchestratorPath(path.resolve(repoRoot), '.');
    const timelinePath = path.join(bundleRoot, 'runtime', 'task-events');
    if (!scanTimelines) {
        return signal('active-task-timelines', 'Task timeline health', 'unknown', '', null, null, null);
    }
    const taskStatuses = new Map(rows.map((row) => [row.task_id, normalizeStatusToken(row.status_token)]));
    const timelineSummary = collectTimelineSummaryForStatus(bundleRoot, { taskStatuses });
    const timelineStatus: ReportSystemStateHealth = timelineSummary.warnings.length === 0
        ? 'ok'
        : timelineSummary.warnings.some((warning) => /INVALID|INTEGRITY_FAILED|LEGACY/u.test(warning))
            ? 'error'
            : 'attention';
    const timelineWarningDetails = timelineSummary.warningDetails.slice(0, MAX_TIMELINE_WARNING_DETAILS);
    const timelineWarningsTruncated = timelineSummary.warnings.length > MAX_TIMELINE_WARNING_DETAILS;
    return signal(
        'active-task-timelines',
        'Task timeline health',
        timelineStatus,
        timelineSummary.warnings.length > 0
            ? `${timelineSummary.warnings.length} task timeline warning(s) detected; ${summarizeTimelineWarningSubjects(timelineSummary.warningDetails)}.`
            : `${timelineSummary.healthy}/${timelineSummary.taskCount} task timeline(s) are complete.`,
        timelineSummary.warnings.length > 0
            ? 'Review the listed canonical task timeline warnings. Rebuilding derived indexes can refresh summaries, but it does not repair missing or invalid task events.'
            : null,
        {
            task_count: timelineSummary.taskCount,
            healthy: timelineSummary.healthy,
            warnings: timelineSummary.warnings.slice(0, MAX_TIMELINE_WARNING_DETAILS),
            warning_tasks: timelineWarningDetails,
            warnings_truncated: timelineWarningsTruncated,
            warning_count: timelineSummary.warnings.length
        },
        timelinePath
    );
}

export function buildRuntimeSignals(repoRoot: string, rows: ReportTaskListRow[], scanTimelines: boolean): ReportSystemState['runtime'] {
    const bundleRoot = joinOrchestratorPath(path.resolve(repoRoot), '.');
    const lockHealth = scanTaskEventLocks(bundleRoot);
    const runtimeArtifactScan = countRuntimeArtifactFiles(repoRoot, /\.lock(?:\.json)?$/iu);
    const staleLocks = signal(
        'runtime-locks',
        'Task-event lock health',
        lockHealth.stale_count > 0 || runtimeArtifactScan.truncated ? 'attention' : 'ok',
        lockHealth.stale_count > 0
            ? `${lockHealth.stale_count} stale task-event lock(s) detected.`
            : lockHealth.active_count > 0
                ? `${lockHealth.active_count} active task-event lock(s) detected; none are classified as stale.`
                : 'No task-event locks are classified as stale.',
        lockHealth.stale_count > 0
            ? 'Review stale-lock diagnostics, then run `garda repair locks --target-root "." --cleanup-stale --confirm` or use the guarded UI repair action.'
            : runtimeArtifactScan.truncated
                ? 'Run doctor for a complete runtime lock classification; the broad artifact scan was truncated.'
                : null,
        {
            active_count: lockHealth.active_count,
            stale_count: lockHealth.stale_count,
            lock_root: lockHealth.lock_root,
            stale_locks: lockHealth.locks.filter((lock) => lock.status === 'STALE').map((lock) => ({
                lock_name: lock.lock_name,
                task_id: lock.task_id,
                stale_reason: lock.stale_reason,
                remediation: lock.remediation
            })),
            artifact_scan: {
                lock_count: runtimeArtifactScan.count,
                scan_truncated: runtimeArtifactScan.truncated,
                scan_limit: MAX_RUNTIME_SIGNAL_SCAN_ENTRIES
            }
        },
        lockHealth.lock_root
    );
    const incompleteTimeline = buildTimelineSignal(repoRoot, rows, scanTimelines);
    const artifactScan = signal(
        'runtime-artifact-scan',
        'Runtime artifact scan',
        runtimeArtifactScan.truncated ? 'attention' : 'ok',
        runtimeArtifactScan.truncated
            ? `Runtime artifact scan reached the ${MAX_RUNTIME_SIGNAL_SCAN_ENTRIES} entry limit.`
            : `${runtimeArtifactScan.count} broad runtime lock artifact(s) were found in the bounded scan.`,
        runtimeArtifactScan.truncated ? 'Run doctor for complete runtime diagnostics. After reviewing the output, use `garda repair rebuild-indexes --target-root "." --confirm` or the guarded UI repair action if derived indexes need rebuilding.' : null,
        {
            lock_count: runtimeArtifactScan.count,
            scan_truncated: runtimeArtifactScan.truncated,
            scan_limit: MAX_RUNTIME_SIGNAL_SCAN_ENTRIES
        },
        joinOrchestratorPath(path.resolve(repoRoot), 'runtime')
    );
    return {
        stale_locks: staleLocks,
        incomplete_timeline: incompleteTimeline,
        artifact_scan: artifactScan,
        artifact_signals: [staleLocks, incompleteTimeline, artifactScan]
    };
}
