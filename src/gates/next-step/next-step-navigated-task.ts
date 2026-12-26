import { countNextStepWork } from '../../core/next-step-measurement';
import { readTaskQueueEntries, type TaskQueueEntry } from '../../core/task-queue-read';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import { readLostPreflightSnapshot } from '../preflight/preflight-restoration';
import { resolveRestartTaskIntent } from '../review-context/review-context-task-criteria-binding';
import { normalizePath } from '../shared/helpers';
import { readOptionalMarkdownWorkingPlan, type TaskModeMarkdownWorkingPlanMetadata } from '../task-mode/task-mode';
import type { NextStepProfileSummary } from './next-step';
import {
    readNextStepCloseoutTimelineSnapshot,
    type NextStepCloseoutTimelineSnapshot
} from './next-step-doc-closeout-readiness';
import { readRequiredReviewDeclaration, type RequiredReviewDeclarationState } from './next-step-required-review-declaration';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { buildNextStepProfileSummary } from './next-step-startup-entry';
import { findLatestTimelineEvent } from './next-step-timeline-readers';

/** The preflight this task's history classified, compared with the bytes that are current now. */
export interface ClassifiedPreflight {
    event: TimelineEventEntry | null;
    /** The digest the classification itself recorded. */
    eventSha256: unknown;
    /** The same digest, or the one a later compile recorded for this preflight. */
    sha256: unknown;
    bytesChanged: boolean;
    /** Authenticated classified bytes whenever the current preflight differs from them (replaced, edited or lost). */
    authenticatedReplaced: ReturnType<typeof readLostPreflightSnapshot>;
}

/** What the queue row of the navigated task declares, its timeline and the preflight that timeline classified. */
export interface NavigatedTask {
    taskEntries: Map<string, TaskQueueEntry>;
    taskEntry: TaskQueueEntry | null;
    /** The queue id that differs from the requested one only by case. */
    idCaseMismatch: string | null;
    timeline: NextStepCloseoutTimelineSnapshot;
    classified: ClassifiedPreflight;
    /** The classified intent every restart and refresh command names. */
    restartTaskIntent: string;
    requiredReviews: RequiredReviewDeclarationState;
    profile: NextStepProfileSummary | null;
    markdownWorkingPlan: TaskModeMarkdownWorkingPlanMetadata | null;
}

export function readNavigatedTask(context: NextStepResolutionContext): NavigatedTask {
    const { repoRoot, eventsRoot, taskId, taskMode, preflight } = context;
    const markdownWorkingPlan = readOptionalMarkdownWorkingPlan(repoRoot, taskId);
    const taskEntries = readTaskQueueEntries(repoRoot);
    const taskEntry = taskEntries.get(taskId) || null;
    const timeline = readNextStepCloseoutTimelineSnapshot(eventsRoot, taskId);
    const classified = readClassifiedPreflight(context, timeline.events);
    // Every restart and refresh command names the classified intent, so it keeps the task-criteria binding of the passed
    // reviews (resolveRestartTaskIntent). A replaced copy never lends its own wording.
    const restartTaskIntent = resolveRestartTaskIntent({
        repoRoot, taskId, preflight: classified.authenticatedReplaced?.payload
            ?? preflight as unknown as Record<string, unknown> | null, taskMode
    }) || taskId;
    return {
        taskEntries,
        taskEntry,
        idCaseMismatch: taskEntry ? null : resolveTaskQueueCaseMismatch(taskEntries, taskId),
        timeline,
        classified,
        restartTaskIntent,
        requiredReviews: readRequiredReviewDeclaration(context, taskEntry),
        profile: buildNextStepProfileSummary(repoRoot, taskEntry, taskMode, preflight),
        markdownWorkingPlan
    };
}

function readClassifiedPreflight(
    { repoRoot, taskId, preflightPath, preflightSha256 }: NextStepResolutionContext,
    events: readonly TimelineEventEntry[]
): ClassifiedPreflight {
    // A parseable preflight can still have been replaced, even if its scope fields remain current.
    // This is only a fast hint; readLostPreflightSnapshot authenticates the event and retained bytes.
    const event = findLatestTimelineEvent(events, 'PREFLIGHT_CLASSIFIED');
    const eventSha256 = event?.details?.output_sha256;
    const compileEvent = eventSha256 ? null : findLatestTimelineEvent(events, 'COMPILE_GATE_PASSED');
    const compileSha256 = compileEvent && event && compileEvent.sequence > event.sequence
        && normalizePath(compileEvent.details?.preflight_path) === normalizePath(preflightPath)
        ? compileEvent.details?.preflight_hash_sha256 : null;
    const sha256 = eventSha256 || compileSha256;
    const bytesChanged = typeof sha256 === 'string'
        && /^[a-f0-9]{64}$/u.test(sha256)
        && sha256 !== preflightSha256;
    return {
        event,
        eventSha256,
        sha256,
        bytesChanged,
        authenticatedReplaced: bytesChanged ? readLostPreflightSnapshot(repoRoot, taskId, preflightPath) : null
    };
}

function resolveTaskQueueCaseMismatch(taskEntries: Map<string, TaskQueueEntry>, taskId: string): string | null {
    const normalizedTaskId = taskId.toLowerCase();
    for (const entryTaskId of taskEntries.keys()) {
        countNextStepWork('visit:next-step:event:1325');
        if (entryTaskId !== taskId && entryTaskId.toLowerCase() === normalizedTaskId) {
            return entryTaskId;
        }
    }
    return null;
}
