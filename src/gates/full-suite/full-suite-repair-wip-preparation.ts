import * as path from 'node:path';

import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import { getTrackedWipScope } from '../workspace/workspace-git-authority';
import {
    collectCapturedUntrackedFiles,
    collectTrackedChangeFiles,
    collectVisibleUntrackedFiles,
    findOutOfScopeTrackedChanges,
    isTaskOwnedUntrackedPath,
    planWipCaptureLocation,
    prepareWipCapture,
    readPreflightChangedFileScope,
    removePreparedWipCapture,
    validateUntrackedCaptureSource,
    validateWorkspaceMatchesPreparedCapture,
    verifyPreparedWipCapture,
    type PreparedWipCapture
} from './full-suite-repair-capture';
import { validateRepairChildScopeIsolation } from './full-suite-repair-child-scope';
import { nowIso } from './full-suite-repair-contracts';
import type { RepairChildScopeEvidence, RepairWipManifest, TrackedChangeFiles } from './full-suite-repair-contracts';
import { parseRepairWipManifest } from './full-suite-repair-manifest';

export interface PreparedRepairWip {
    trackedChanges: TrackedChangeFiles;
    location: ReturnType<typeof planWipCaptureLocation>;
    capture: PreparedWipCapture;
}

/** The copy of an earlier handoff that still holds the parent WIP; a repeated handoff only relinks its children. */
export interface KeptRepairWip {
    location: ReturnType<typeof planWipCaptureLocation>;
    keptManifest: RepairWipManifest;
}

interface RepairWipPreparationParams {
    repoRoot: string;
    taskId: string;
    childTaskIds: string[];
    childScopes: RepairChildScopeEvidence[];
    preflightPath: string;
    fullSuiteArtifactPath: string;
}

function collectScopedWip(params: RepairWipPreparationParams) {
    const { repoRoot, taskId } = params;
    const preflightScope = readPreflightChangedFileScope(repoRoot, params.preflightPath, taskId);
    const trackedChanges = collectTrackedChangeFiles(repoRoot);
    const capturedUntrackedFiles = collectCapturedUntrackedFiles(repoRoot, taskId, preflightScope.allowed);
    const trackedScope = getTrackedWipScope(repoRoot, preflightScope.allowed, safeReadJson(params.preflightPath)?.git_change_classification);
    const outOfScopeTrackedChanges = findOutOfScopeTrackedChanges(trackedChanges, trackedScope);
    const unrelatedVisibleUntrackedFiles = collectVisibleUntrackedFiles(repoRoot)
        .filter((relativePath) => (
            !isTaskOwnedUntrackedPath(relativePath, taskId)
            && !preflightScope.allowed.has(relativePath)
        ));
    const violations = [...preflightScope.violations];
    if (outOfScopeTrackedChanges.length > 0) {
        violations.push(`tracked changes outside current preflight scope: ${outOfScopeTrackedChanges.join(', ')}`);
    }
    if (unrelatedVisibleUntrackedFiles.length > 0) {
        violations.push(`unrelated untracked files would keep repair scope dirty: ${unrelatedVisibleUntrackedFiles.join(', ')}`);
    }
    violations.push(...validateRepairChildScopeIsolation(
        params.childScopes,
        [...trackedChanges.all, ...capturedUntrackedFiles]
    ));
    for (const relativePath of capturedUntrackedFiles) {
        violations.push(...validateUntrackedCaptureSource(repoRoot, relativePath));
    }
    return { trackedChanges, allowedUntrackedFiles: preflightScope.allowed, unrelatedVisibleUntrackedFiles, violations };
}

/** Capture the parent WIP and prove the copy before any durable task mutation. Violations leave no capture behind. */
export function prepareVerifiedRepairWip(
    params: RepairWipPreparationParams
): { wip: PreparedRepairWip; violations?: undefined } | { wip?: undefined; violations: string[] } {
    const { repoRoot } = params;
    const { violations, trackedChanges, ...untracked } = collectScopedWip(params);
    if (violations.length > 0) {
        return { violations };
    }
    const location = planWipCaptureLocation(repoRoot, params.taskId);
    let prepared: PreparedWipCapture;
    try {
        prepared = prepareWipCapture({
            repoRoot,
            taskId: params.taskId,
            childTaskIds: params.childTaskIds,
            childScopes: params.childScopes,
            captureRoot: location.captureRoot,
            timestampUtc: location.timestampUtc,
            preflightPath: params.preflightPath,
            fullSuiteArtifactPath: params.fullSuiteArtifactPath,
            trackedChanges,
            ...untracked
        });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return { violations: [`WIP capture preparation failed before durable task mutation: ${message}`] };
    }
    try {
        prepared = verifyPreparedWipCapture(repoRoot, prepared);
        violations.push(...validateWorkspaceMatchesPreparedCapture(repoRoot, trackedChanges, prepared));
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(`WIP capture verification failed before durable task mutation: ${message}`);
    }
    if (violations.length > 0) {
        violations.push(...removePreparedWipCapture(repoRoot, location.captureRoot));
        return { violations };
    }
    return { wip: { trackedChanges, location, capture: prepared } };
}

/** The one kept copy cannot take new parent changes, so they block the handoff and stay in the workspace. */
export function prepareKeptRepairWip(
    params: RepairWipPreparationParams,
    manifestPath: string
): { wip: KeptRepairWip; violations?: undefined } | { wip?: undefined; violations: string[] } {
    const { repoRoot, taskId } = params;
    const { manifest, violations: manifestViolations } = parseRepairWipManifest(repoRoot, manifestPath, safeReadJson(manifestPath));
    if (!manifest) {
        return { violations: manifestViolations };
    }
    const { violations, trackedChanges, allowedUntrackedFiles } = collectScopedWip(params);
    violations.push(...validateRepairChildScopeIsolation(
        params.childScopes,
        [...manifest.tracked_files, ...manifest.untracked_files].map((entry) => entry.path)
    ));
    const newParentChanges = [
        ...trackedChanges.all,
        ...collectCapturedUntrackedFiles(repoRoot, taskId, allowedUntrackedFiles)
            .filter((relativePath) => !isTaskOwnedUntrackedPath(relativePath, taskId))
    ];
    if (newParentChanges.length > 0) {
        violations.push(`parent WIP is already suspended in ${manifestPath}; new parent changes stay in the workspace: ${newParentChanges.join(', ')}`);
    }
    return violations.length > 0
        ? { violations }
        : { wip: { location: { timestampUtc: nowIso(), captureRoot: path.dirname(manifestPath), manifestPath }, keptManifest: manifest } };
}
