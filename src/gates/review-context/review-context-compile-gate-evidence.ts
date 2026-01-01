import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readInvocationTextFile } from '../../core/invocation-file-observation';
import type { TaskStubSignal } from '../../core/task-stub-signals';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { collectOrderedTimelineEvents, type TimelineEventEntry } from '../completion/completion-evidence';
import { joinOrchestratorPath, normalizePath } from '../shared/helpers';
import {
    normalizeTaskCycleScopeBinding,
    resolveTaskCycleBindingSnapshot,
    type TaskCycleBindingSnapshot
} from '../task-events-summary/task-events-summary';
import { asPlainRecord, normalizeNullablePath } from './review-context-full-suite-values';

export interface CurrentCompileGateEvidence {
    artifact_path: string | null;
    artifact_timestamp_utc: string | null;
    timeline_timestamp_utc: string | null;
    status: string | null;
    cycle_binding: TaskCycleBindingSnapshot | null;
    full_suite_event?: TimelineEventEntry;
    stub_signals?: TaskStubSignal[];
}

export function readCurrentCompileGateEvidence(repoRoot: string, taskId: string | null): CurrentCompileGateEvidence {
    if (!taskId) {
        return {
            artifact_path: null,
            artifact_timestamp_utc: null,
            timeline_timestamp_utc: null,
            status: null,
            cycle_binding: null
        };
    }
    const compileGateArtifactPath = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-compile-gate.json`));
    const normalizedArtifactPath = normalizePath(compileGateArtifactPath);
    const timelinePath = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
    const timelineErrors: string[] = [];
    const timelineEvents = collectOrderedTimelineEvents(timelinePath, timelineErrors);
    const latestCompileGatePass = [...timelineEvents]
        .reverse()
        .find((entry) => entry.event_type === 'COMPILE_GATE_PASSED');
    const latestCompileGatePassedTimestamp = latestCompileGatePass?.timestamp_utc || null;
    const currentCycle = resolveTaskCycleBindingSnapshot(
        taskId,
        timelineEvents as unknown as ReadonlyArray<Record<string, unknown>>,
        repoRoot,
        path.dirname(compileGateArtifactPath)
    );
    const fullSuiteEvent = [...timelineEvents].reverse().find(entry => /^FULL_SUITE_VALIDATION_(?:PASSED|WARNED|FAILED|SKIPPED)$/u.test(entry.event_type));
    if (!fs.existsSync(compileGateArtifactPath) || !fs.statSync(compileGateArtifactPath).isFile()) {
        return {
            artifact_path: normalizedArtifactPath,
            artifact_timestamp_utc: null,
            timeline_timestamp_utc: latestCompileGatePassedTimestamp,
            status: null,
            // Losing the compile report does not erase the task tests' own authenticated event.
            full_suite_event: fullSuiteEvent && timelineErrors.length === 0 && isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timelinePath, taskId).status)
                ? fullSuiteEvent : undefined,
            cycle_binding: currentCycle
        };
    }
    try {
        const raw = asPlainRecord(JSON.parse(readInvocationTextFile(compileGateArtifactPath))) || {};
        const stubSignals = raw.stub_signals;
        const currentStubSignals = raw.status === 'PASSED' && raw.task_id === taskId
            && latestCompileGatePass?.actor === 'gate' && latestCompileGatePass.outcome === 'PASS'
            && currentCycle?.compile_gate_timestamp === latestCompileGatePassedTimestamp
            && raw.preflight_hash_sha256 === currentCycle?.preflight_sha256
            && raw.preflight_hash_sha256 === latestCompileGatePass.details?.preflight_hash_sha256
            && Array.isArray(stubSignals) && isDeepStrictEqual(stubSignals, latestCompileGatePass.details?.stub_signals)
            && isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timelinePath, taskId).status)
            ? stubSignals as TaskStubSignal[] : undefined;
        return {
            artifact_path: normalizedArtifactPath,
            artifact_timestamp_utc: String(raw.timestamp_utc || '').trim() || null,
            timeline_timestamp_utc: latestCompileGatePassedTimestamp,
            status: String(raw.status || '').trim() || null,
            full_suite_event: fullSuiteEvent,
            ...(currentStubSignals ? { stub_signals: currentStubSignals } : {}),
            cycle_binding: currentCycle || {
                preflight_path: normalizeNullablePath(raw.preflight_path),
                preflight_sha256: typeof raw.preflight_hash_sha256 === 'string' ? raw.preflight_hash_sha256 : null,
                compile_gate_timestamp: latestCompileGatePassedTimestamp,
                scope_binding: normalizeTaskCycleScopeBinding(raw)
            }
        };
    } catch {
        return {
            artifact_path: normalizedArtifactPath,
            artifact_timestamp_utc: null,
            timeline_timestamp_utc: latestCompileGatePassedTimestamp,
            status: null,
            cycle_binding: currentCycle
        };
    }
}
