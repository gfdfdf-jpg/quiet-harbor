import * as path from 'node:path';
import { emitMandatoryPreflightStartedEvent } from '../../../../gate-runtime/lifecycle-events';
import { assertValidTaskId } from '../../../../gate-runtime/task-events';
import type { LockHandle } from '../../../../gate-runtime/task-events-locking';
import type { ClassifyChangeResult } from '../../../../gates/preflight/classify-change';
import type { LostPreflightSnapshot } from '../../../../gates/preflight/preflight-restoration';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { normalizeOptionalPath, resolvePathForWrite } from '../../../gate-cli/gates-artifacts';
import { parseBooleanOption } from '../../../gate-cli/gates-parser';
import type { ClassifyChangeCommandOptions } from './compile-flow-classify';
import { emitPreflightFailure, type PreflightFailures } from './compile-flow-classify-failure';
import { findLostPreflight } from './compile-flow-classify-restoration';
import { appendMetricsIfEnabled, getErrorMessage, resolveOrchestratorRoot } from './gate-flow-helpers';

/** One run of classify-change, from its start event to its result or failure. */
export interface ClassifyAttempt {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string | null;
    taskModePath: string;
    lostPreflight: LostPreflightSnapshot | null;
    /** Records PREFLIGHT_STARTED unless this run already did. */
    emitStarted: () => void;
    /** Taken once the scope of a task is classified. The command releases it when the attempt ends. */
    sequenceLock: LockHandle | null;
}

/** With a lost preflight the start stays unrecorded until it is clear that the old preflight cannot return. */
export function startClassifyAttempt(options: ClassifyChangeCommandOptions): ClassifyAttempt {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const taskId = gateHelpers.resolveTaskId(options.taskId || '', options.outputPath || '');
    const taskModePath = String(options.taskModePath || '');
    if (taskId) assertValidTaskId(taskId);
    const lostPreflight = findLostPreflight(repoRoot, taskId, options.outputPath);
    let started = false;
    const emitStarted = (): void => {
        if (!taskId || started) return;
        const includeUntrackedForStart = parseBooleanOption(options.includeUntracked, options.useStaged ? false : true);
        emitMandatoryPreflightStartedEvent(orchestratorRoot, taskId, {
            task_intent: String(options.taskIntent || ''),
            include_untracked: includeUntrackedForStart,
            use_staged: options.useStaged === true
        });
        started = true;
    };
    if (!lostPreflight) emitStarted();
    return { repoRoot, orchestratorRoot, taskId, taskModePath, lostPreflight, emitStarted, sequenceLock: null };
}

export function appendClassificationMetrics(
    { repoRoot, taskId }: ClassifyAttempt, metricsPath: string, emitMetrics: unknown, outputPath: string | null, result: ClassifyChangeResult
): void {
    appendMetricsIfEnabled(repoRoot, resolvePathForWrite(metricsPath, repoRoot), {
        timestamp_utc: new Date().toISOString(),
        event_type: 'preflight_classification',
        repo_root: gateHelpers.normalizePath(repoRoot),
        task_id: taskId || null,
        output_path: normalizeOptionalPath(outputPath),
        result
    }, parseBooleanOption(emitMetrics, true));
}

/** Records PREFLIGHT_FAILED for the task. Throws with both errors when the event cannot be appended. */
export function recordClassifyFailure(
    { repoRoot, orchestratorRoot, taskId, emitStarted }: ClassifyAttempt,
    taskIntent: unknown, error: unknown, diagnostics: PreflightFailures['diagnostics']
): void {
    if (!taskId) return;
    try {
        emitStarted();
        emitPreflightFailure(repoRoot, orchestratorRoot, taskId, taskIntent, error, diagnostics);
    } catch (eventError: unknown) {
        throw new Error(
            `classify-change failed and mandatory lifecycle event 'PREFLIGHT_FAILED' could not be appended. Original error: ${getErrorMessage(error)} | Event append error: ${getErrorMessage(eventError)}`
        );
    }
}
