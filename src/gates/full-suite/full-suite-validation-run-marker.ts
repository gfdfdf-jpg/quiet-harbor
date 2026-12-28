import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SpawnedProcessInfo } from '../../core/subprocess';
import type { FullSuiteValidationCycleBinding } from './full-suite-validation';
import { fileSha256, joinOrchestratorPath, normalizePath, stringSha256 } from '../shared/helpers';
import {
    findDescendantProcessCandidates,
    isProcessAlive,
    type FullSuiteValidationProcessCandidate,
    type FullSuiteValidationProcessTableSnapshot
} from './full-suite-validation-process-table';
import { acquireRunMarkerMutationLock, releaseRunMarkerMutationLock } from './full-suite-validation-run-marker-lock';
import { issueFullSuiteRunMarkerOwner, updateOwnedFullSuiteRunMarker,
    clearOwnedFullSuiteRunMarker } from './full-suite-validation-run-marker-owner';

export { parsePosixProcessRows, parseWindowsProcessRows } from './full-suite-validation-process-table';
export type {
    FullSuiteValidationProcessCandidate,
    FullSuiteValidationProcessTableSnapshot
} from './full-suite-validation-process-table';

export interface FullSuiteValidationRunMarker {
    schema_version: 1;
    task_id: string;
    status: 'running';
    started_at_utc: string;
    updated_at_utc: string;
    repo_root: string;
    cwd: string;
    command: string;
    timeout_ms: number;
    gate_pid: number;
    child_pid: number | null;
    child_command: string | null;
    child_args: string[];
    child_shell: boolean | null;
    preflight_path: string;
    preflight_sha256: string;
    cycle_binding: FullSuiteValidationCycleBinding;
}

export interface FullSuiteValidationInterruptedRunSummary {
    markerPath: string;
    taskId: string;
    startedAtUtc: string;
    updatedAtUtc: string;
    command: string;
    timeoutMs: number;
    gatePid: number;
    gateProcessAlive: boolean | null;
    childPid: number | null;
    childProcessAlive: boolean | null;
    childCommand: string | null;
    descendantProcessCandidates: FullSuiteValidationProcessCandidate[];
    processScanWarning: string | null;
    windowsAncestryUnverified?: boolean;
    processCheckWarning?: string | null;
    preflightPath: string;
    preflightSha256: string;
    markerState?: 'CURRENT' | 'STALE';
    markerStateReason?: string;
}

export interface FullSuiteValidationRunMarkerInspection {
    state: 'MISSING' | 'CURRENT' | 'STALE' | 'INVALID';
    reason: string;
    markerPath: string;
    markerSha256: string | null;
    summary: FullSuiteValidationInterruptedRunSummary | null;
}

export interface FullSuiteValidationRunMarkerInspectionOptions {
    isProcessAlive?: (pid: number | null | undefined) => boolean | null;
    processTableSnapshot?: FullSuiteValidationProcessTableSnapshot;
}

interface WriteRunMarkerOptions {
    repoRoot: string;
    taskId: string;
    command: string;
    cwd: string;
    timeoutMs: number;
    cycleBinding: FullSuiteValidationCycleBinding;
}

export function resolveFullSuiteValidationRunMarkerPath(repoRoot: string, taskId: string): string {
    return joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-full-suite-run-marker.json`));
}

export function writeFullSuiteValidationRunMarker(options: WriteRunMarkerOptions): FullSuiteValidationRunMarker {
    const markerPath = resolveFullSuiteValidationRunMarkerPath(options.repoRoot, options.taskId);
    return withFullSuiteValidationRunMarkerMutationLock(options.repoRoot, options.taskId, () => {
        const now = new Date().toISOString();
        const marker: FullSuiteValidationRunMarker = {
            schema_version: 1,
            task_id: options.taskId,
            status: 'running',
            started_at_utc: now,
            updated_at_utc: now,
            repo_root: normalizePath(path.resolve(options.repoRoot)),
            cwd: normalizePath(path.resolve(options.cwd)),
            command: options.command,
            timeout_ms: options.timeoutMs,
            gate_pid: process.pid,
            child_pid: null,
            child_command: null,
            child_args: [],
            child_shell: null,
            preflight_path: options.cycleBinding.preflight_path,
            preflight_sha256: options.cycleBinding.preflight_sha256,
            cycle_binding: options.cycleBinding
        };
        issueFullSuiteRunMarkerOwner(options.repoRoot, markerPath, marker, `${JSON.stringify(marker, null, 2)}\n`);
        return marker;
    });
}

export function updateFullSuiteValidationRunMarkerChildProcess(
    repoRoot: string,
    taskId: string,
    child: SpawnedProcessInfo,
    owner: FullSuiteValidationRunMarker
): void {
    const markerPath = resolveFullSuiteValidationRunMarkerPath(repoRoot, taskId);
    withFullSuiteValidationRunMarkerMutationLock(repoRoot, taskId, () => {
        updateOwnedFullSuiteRunMarker(repoRoot, markerPath, owner, (content) => {
            const marker = JSON.parse(content) as FullSuiteValidationRunMarker;
            marker.updated_at_utc = new Date().toISOString();
            marker.child_pid = child.pid;
            marker.child_command = child.command;
            marker.child_args = child.args.map(String);
            marker.child_shell = child.shell;
            return `${JSON.stringify(marker, null, 2)}\n`;
        });
    });
}

export function clearFullSuiteValidationRunMarker(
    repoRoot: string, taskId: string, owner: FullSuiteValidationRunMarker
): void {
    withFullSuiteValidationRunMarkerMutationLock(repoRoot, taskId, () => {
        clearOwnedFullSuiteRunMarker(repoRoot, resolveFullSuiteValidationRunMarkerPath(repoRoot, taskId), owner);
    });
}

export async function withFullSuiteValidationRunMarkerMutationLockAsync<T>(
    repoRoot: string,
    taskId: string,
    action: () => Promise<T>
): Promise<T> {
    const lock = acquireRunMarkerMutationLock(repoRoot, resolveFullSuiteValidationRunMarkerPath(repoRoot, taskId), taskId);
    try {
        return await action();
    } finally {
        releaseRunMarkerMutationLock(lock);
    }
}

function withFullSuiteValidationRunMarkerMutationLock<T>(
    repoRoot: string,
    taskId: string,
    action: () => T
): T {
    const lock = acquireRunMarkerMutationLock(repoRoot, resolveFullSuiteValidationRunMarkerPath(repoRoot, taskId), taskId);
    try {
        return action();
    } finally {
        releaseRunMarkerMutationLock(lock);
    }
}

export function readInterruptedFullSuiteValidationRunMarker(
    repoRoot: string,
    taskId: string,
    preflightPath: string,
    preflightSha256?: string | null,
    expectedCompileGateTimestamp?: string | null,
    inspectionOptions: FullSuiteValidationRunMarkerInspectionOptions = {}
): FullSuiteValidationInterruptedRunSummary | null {
    const inspection = inspectFullSuiteValidationRunMarker(
        repoRoot,
        taskId,
        preflightPath,
        preflightSha256,
        expectedCompileGateTimestamp,
        inspectionOptions
    );
    return inspection.state === 'CURRENT' ? inspection.summary : null;
}

export function readRecoverableFullSuiteValidationRunMarker(
    repoRoot: string,
    taskId: string,
    preflightPath: string,
    preflightSha256?: string | null,
    expectedCompileGateTimestamp?: string | null,
    inspectionOptions: FullSuiteValidationRunMarkerInspectionOptions = {}
): FullSuiteValidationInterruptedRunSummary | null {
    const inspection = inspectFullSuiteValidationRunMarker(
        repoRoot,
        taskId,
        preflightPath,
        preflightSha256,
        expectedCompileGateTimestamp,
        inspectionOptions
    );
    return inspection.summary;
}

type InspectableRunMarker =
    | { marker: FullSuiteValidationRunMarker; markerSha256: string | null; rejection?: undefined }
    | { marker?: undefined; rejection: FullSuiteValidationRunMarkerInspection };

function readInspectableMarker(markerPath: string): InspectableRunMarker {
    const reject = (
        state: 'MISSING' | 'INVALID',
        reason: string,
        markerSha256: string | null
    ): InspectableRunMarker => ({
        rejection: { state, reason, markerPath: normalizePath(markerPath), markerSha256, summary: null }
    });
    let markerContent: string;
    try {
        markerContent = fs.readFileSync(markerPath, 'utf8');
    } catch (error: unknown) {
        const code = error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code || '').toUpperCase()
            : '';
        return code === 'ENOENT' || code === 'ENOTDIR'
            ? reject('MISSING', 'The task-test run marker file does not exist.', null)
            : reject('INVALID', `The task-test run marker cannot be read safely: ${error instanceof Error ? error.message : String(error)}`, null);
    }
    const markerSha256 = stringSha256(markerContent);

    let marker: FullSuiteValidationRunMarker;
    try {
        marker = JSON.parse(markerContent) as FullSuiteValidationRunMarker;
    } catch (error: unknown) {
        return reject(
            'INVALID',
            `The task-test run marker is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
            markerSha256
        );
    }
    const invalidReason = validateInspectableMarker(marker);
    return invalidReason ? reject('INVALID', invalidReason, markerSha256) : { marker, markerSha256 };
}

/** Every way in which the marker belongs to another task, preflight or compile cycle than the expected one. */
function collectStaleReasons(marker: FullSuiteValidationRunMarker, expected: {
    repoRoot: string;
    taskId: string;
    preflightPath: string;
    preflightSha256?: string | null;
    compileGateTimestamp?: string | null;
}): string[] {
    const { repoRoot, taskId } = expected;
    const expectedPreflightPath = normalizePath(path.resolve(expected.preflightPath));
    const markerPreflightPath = normalizePath(path.resolve(repoRoot, marker.preflight_path));
    const cycleBindingPreflightPath = normalizePath(path.resolve(repoRoot, marker.cycle_binding.preflight_path));
    const expectedPreflightSha256 = expected.preflightSha256 || fileSha256(expected.preflightPath) || '';
    const staleReasons: string[] = [];
    if (marker.task_id !== taskId) {
        staleReasons.push(`task_id mismatch (marker=${marker.task_id}, expected=${taskId})`);
    }
    if (markerPreflightPath !== expectedPreflightPath) {
        staleReasons.push(`preflight_path mismatch (marker=${markerPreflightPath}, expected=${expectedPreflightPath})`);
    }
    if (marker.preflight_sha256 !== expectedPreflightSha256) {
        staleReasons.push(`preflight_sha256 mismatch (marker=${marker.preflight_sha256}, expected=${expectedPreflightSha256})`);
    }
    if (marker.cycle_binding.task_id !== taskId) {
        staleReasons.push(
            `cycle_binding.task_id mismatch (marker=${marker.cycle_binding.task_id}, expected=${taskId})`
        );
    }
    if (cycleBindingPreflightPath !== expectedPreflightPath) {
        staleReasons.push(
            `cycle_binding.preflight_path mismatch (marker=${cycleBindingPreflightPath}, expected=${expectedPreflightPath})`
        );
    }
    if (marker.cycle_binding.preflight_sha256 !== expectedPreflightSha256) {
        staleReasons.push(
            `cycle_binding.preflight_sha256 mismatch (marker=${marker.cycle_binding.preflight_sha256}, expected=${expectedPreflightSha256})`
        );
    }
    if (
        expected.compileGateTimestamp
        && marker.cycle_binding.compile_gate_timestamp !== expected.compileGateTimestamp
    ) {
        staleReasons.push(
            `compile_gate_timestamp mismatch (marker=${marker.cycle_binding.compile_gate_timestamp || '<missing>'}, expected=${expected.compileGateTimestamp})`
        );
    }
    return staleReasons;
}

export function inspectFullSuiteValidationRunMarker(
    repoRoot: string,
    taskId: string,
    preflightPath: string,
    preflightSha256?: string | null,
    expectedCompileGateTimestamp?: string | null,
    inspectionOptions: FullSuiteValidationRunMarkerInspectionOptions = {}
): FullSuiteValidationRunMarkerInspection {
    const markerPath = resolveFullSuiteValidationRunMarkerPath(repoRoot, taskId);
    const inspected = readInspectableMarker(markerPath);
    if (inspected.rejection) {
        return inspected.rejection;
    }
    const { marker, markerSha256 } = inspected;
    const staleReasons = collectStaleReasons(marker, {
        repoRoot,
        taskId,
        preflightPath,
        preflightSha256,
        compileGateTimestamp: expectedCompileGateTimestamp
    });

    const checkProcessAlive = inspectionOptions.isProcessAlive || isProcessAlive;
    const gateProcessAlive = checkProcessAlive(marker.gate_pid);
    const childProcessAlive = marker.child_pid == null ? null : checkProcessAlive(marker.child_pid);
    const processCheckWarning = gateProcessAlive === null || (marker.child_pid != null && childProcessAlive === null)
        ? 'Unable to verify one or more recorded process identifiers; cleanup must fail closed.'
        : null;
    const processScan = findDescendantProcessCandidates(marker.child_pid, inspectionOptions.processTableSnapshot);
    const state = staleReasons.length > 0 ? 'STALE' : 'CURRENT';
    const reason = staleReasons.length > 0
        ? staleReasons.join('; ')
        : 'The marker is bound to the current preflight and compile cycle.';
    const summary: FullSuiteValidationInterruptedRunSummary = {
        markerPath: normalizePath(markerPath),
        taskId,
        startedAtUtc: marker.started_at_utc,
        updatedAtUtc: marker.updated_at_utc,
        command: marker.command,
        timeoutMs: marker.timeout_ms,
        gatePid: marker.gate_pid,
        gateProcessAlive,
        childPid: marker.child_pid,
        childProcessAlive,
        childCommand: marker.child_command,
        descendantProcessCandidates: processScan.candidates,
        processScanWarning: processScan.warning,
        windowsAncestryUnverified: processScan.windowsAncestryUnverified,
        processCheckWarning,
        preflightPath: marker.preflight_path,
        preflightSha256: marker.preflight_sha256,
        markerState: state,
        markerStateReason: reason
    };
    return {
        state,
        reason,
        markerPath: normalizePath(markerPath),
        markerSha256,
        summary
    };
}

function validateInspectableMarker(marker: FullSuiteValidationRunMarker): string | null {
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
        return 'The task-test run marker root must be a JSON object.';
    }
    if (marker.schema_version !== 1) {
        return `Unsupported task-test run marker schema_version: ${String(marker.schema_version)}`;
    }
    if (marker.status !== 'running') {
        return `Unsupported task-test run marker status: ${String(marker.status)}`;
    }
    if (!String(marker.task_id || '').trim()) {
        return 'The task-test run marker has no task_id.';
    }
    if (!String(marker.preflight_path || '').trim() || !String(marker.preflight_sha256 || '').trim()) {
        return 'The task-test run marker has no complete preflight binding.';
    }
    if (!marker.cycle_binding || typeof marker.cycle_binding !== 'object' || Array.isArray(marker.cycle_binding)) {
        return 'The task-test run marker has no inspectable cycle_binding.';
    }
    if (
        !String(marker.cycle_binding.task_id || '').trim()
        || !String(marker.cycle_binding.preflight_path || '').trim()
        || !String(marker.cycle_binding.preflight_sha256 || '').trim()
    ) {
        return 'The task-test run marker has no complete cycle_binding identity.';
    }
    if (!Number.isInteger(marker.gate_pid) || marker.gate_pid <= 0) {
        return `The task-test run marker has no verifiable gate_pid: ${String(marker.gate_pid)}`;
    }
    if (marker.child_pid !== null && (!Number.isInteger(marker.child_pid) || marker.child_pid <= 0)) {
        return `The task-test run marker has no verifiable child_pid: ${String(marker.child_pid)}`;
    }
    return null;
}
