import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    appendMandatoryTaskEvent
} from '../../gate-runtime/task-events';
import {
    joinOrchestratorPath,
    normalizePath
} from '../shared/helpers';
import { removePreparedCapture, sha256Buffer } from './split-required-wip-capture-files';
import { inspectCaptureScope, selectCapturedUntrackedFiles } from './split-required-wip-capture-inventory';
import {
    assertRepositoryHead,
    prepareCapture,
    validateWorkspaceMatchesPreparedCapture
} from './split-required-wip-capture-preparation';
import type { PreparedSplitRequiredWipCapture } from './split-required-wip-capture-preparation';
import { inspectCapturedWorkspaceSuspension } from './split-required-wip-checkout-state';
import type { SplitRequiredWipCheckoutState } from './split-required-wip-checkout-state';
import {
    canCaptureSplitRequiredWip,
    findCurrentCapturedManifest,
    planCaptureLocation,
    resolveInputPathInsideRepo
} from './split-required-wip-contracts';
import type {
    SplitRequiredWipCaptureResult,
    SplitRequiredWipGuardKind,
    SplitRequiredWipManifest
} from './split-required-wip-contracts';
import { rollbackSuspension, suspendPreparedWip } from './split-required-wip-suspension';

function blockedCaptureResult(params: {
    outsideFiles?: string[];
    prepared?: PreparedSplitRequiredWipCapture | null;
    trackedFiles: string[];
    untrackedFiles: string[];
    violations: string[];
    retainCapture?: boolean;
    checkoutState?: SplitRequiredWipCheckoutState;
}): SplitRequiredWipCaptureResult {
    const retainCapture = Boolean(params.retainCapture && params.prepared);
    return {
        status: 'BLOCKED',
        checkout_state: params.checkoutState || 'restored',
        manifest_path: retainCapture ? normalizePath(params.prepared!.manifestPath) : null,
        manifest_sha256: retainCapture ? params.prepared!.manifestSha256 : null,
        ...(params.outsideFiles?.length ? { outside_files: params.outsideFiles } : {}),
        tracked_files: params.trackedFiles,
        untracked_files: params.untrackedFiles,
        violations: params.violations
    } as SplitRequiredWipCaptureResult;
}

function capturedPaths(manifest: SplitRequiredWipManifest): { tracked_files: string[]; untracked_files: string[] } {
    return {
        tracked_files: manifest.tracked_files.map((entry) => entry.path).sort(),
        untracked_files: manifest.untracked_files.map((entry) => entry.path).sort()
    };
}

/** Answers for an earlier capture of the same preflight. A verified restored checkout needs a new capture. */
function reuseCurrentCapture(
    repoRoot: string,
    current: { path: string; manifest: SplitRequiredWipManifest }
): SplitRequiredWipCaptureResult | null {
    const inspection = inspectCapturedWorkspaceSuspension(repoRoot, current.manifest);
    if (inspection.checkoutState === 'restored') {
        return null;
    }
    return {
        status: inspection.checkoutState === 'suspended' ? 'ALREADY_CAPTURED' : 'BLOCKED',
        checkout_state: inspection.checkoutState,
        manifest_path: normalizePath(current.path),
        manifest_sha256: sha256Buffer(fs.readFileSync(current.path)),
        ...capturedPaths(current.manifest),
        violations: inspection.violations
    } as SplitRequiredWipCaptureResult;
}

/** Discards a capture that no longer matches the workspace. Nothing was suspended yet, so the checkout is untouched. */
function rejectChangedWorkspace(
    repoRoot: string,
    prepared: PreparedSplitRequiredWipCapture
): SplitRequiredWipCaptureResult | null {
    let violations: string[] = [];
    try {
        violations = validateWorkspaceMatchesPreparedCapture(repoRoot, prepared);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations = [`split-required WIP pre-suspension verification failed: ${message}`];
    }
    if (violations.length === 0) {
        return null;
    }
    const cleanupViolations = removePreparedCapture(
        repoRoot,
        prepared.manifest.task_id,
        prepared.captureRoot,
        prepared.captureRootIdentity
    );
    return blockedCaptureResult({
        prepared,
        trackedFiles: prepared.trackedChanges.all,
        untrackedFiles: prepared.capturedUntrackedFiles,
        violations: [...violations, ...cleanupViolations],
        retainCapture: cleanupViolations.length > 0
    });
}

function rollbackFailedSuspension(
    repoRoot: string,
    prepared: PreparedSplitRequiredWipCapture,
    suspensionStarted: boolean,
    failure: unknown
): SplitRequiredWipCaptureResult {
    const message = failure instanceof Error ? failure.message : String(failure);
    const rollbackViolations = suspensionStarted
        ? rollbackSuspension(repoRoot, prepared)
        : [];
    const cleanupViolations = rollbackViolations.length === 0
        ? removePreparedCapture(
            repoRoot,
            prepared.manifest.task_id,
            prepared.captureRoot,
            prepared.captureRootIdentity
        )
        : [];
    const suspensionInspection = rollbackViolations.length > 0
        ? inspectCapturedWorkspaceSuspension(repoRoot, prepared.manifest)
        : null;
    return blockedCaptureResult({
        prepared,
        trackedFiles: prepared.trackedChanges.all,
        untrackedFiles: prepared.capturedUntrackedFiles,
        violations: [
            `split-required WIP capture transaction failed: ${message}`,
            ...rollbackViolations,
            ...cleanupViolations,
            ...(suspensionInspection?.violations || [])
        ],
        retainCapture: rollbackViolations.length > 0 || cleanupViolations.length > 0,
        checkoutState: suspensionInspection?.checkoutState ?? 'restored'
    });
}

function suspendCapturedWip(
    repoRoot: string,
    prepared: PreparedSplitRequiredWipCapture
): SplitRequiredWipCaptureResult {
    const { manifest } = prepared;
    let suspensionStarted = false;
    try {
        assertRepositoryHead(repoRoot, prepared.baseCommit);
        suspensionStarted = true;
        suspendPreparedWip(repoRoot, prepared);

        appendMandatoryTaskEvent(
            joinOrchestratorPath(repoRoot, ''),
            manifest.task_id,
            'SPLIT_REQUIRED_WIP_CAPTURED',
            'BLOCKED',
            'Split-required parent WIP captured into task-owned artifacts and suspended.',
            {
                manifest_path: normalizePath(prepared.manifestPath),
                manifest_sha256: prepared.manifestSha256,
                guard_kind: manifest.guard_kind,
                ...capturedPaths(manifest),
                ignored_runtime_artifacts: manifest.ignored_runtime_artifacts
            },
            { actor: 'orchestrator' }
        );

        return {
            status: 'CAPTURED',
            checkout_state: 'suspended',
            manifest_path: normalizePath(prepared.manifestPath),
            manifest_sha256: prepared.manifestSha256,
            ...capturedPaths(manifest),
            violations: []
        } as SplitRequiredWipCaptureResult;
    } catch (error: unknown) {
        return rollbackFailedSuspension(repoRoot, prepared, suspensionStarted, error);
    }
}

export function captureAndSuspendSplitRequiredWip(params: {
    repoRoot: string;
    taskId: string;
    preflightPath: string;
    guardKind: SplitRequiredWipGuardKind;
    guardReason: string;
    reuseExistingCapture?: boolean;
}): SplitRequiredWipCaptureResult {
    const repoRoot = path.resolve(params.repoRoot || '.');
    const preflightPath = resolveInputPathInsideRepo(repoRoot, params.preflightPath, 'PreflightPath');
    const taskId = String(params.taskId || '').trim();
    if (!canCaptureSplitRequiredWip(repoRoot)) {
        return blockedCaptureResult({
            trackedFiles: [],
            untrackedFiles: [],
            violations: ['split-required WIP capture requires a git worktree.']
        });
    }
    const current = params.reuseExistingCapture === false ? null : findCurrentCapturedManifest({
        repoRoot,
        taskId,
        preflightPath,
        guardKind: params.guardKind
    });
    const reused = current ? reuseCurrentCapture(repoRoot, current) : null;
    if (reused) {
        return reused;
    }

    const scope = inspectCaptureScope(repoRoot, taskId, preflightPath);
    const { trackedChanges } = scope;
    if (scope.violations.length > 0) {
        return blockedCaptureResult({
            trackedFiles: trackedChanges.all,
            untrackedFiles: [],
            outsideFiles: scope.outsideFiles,
            violations: scope.violations
        });
    }

    const { capturedUntrackedFiles, ignoredRuntimeArtifacts } = selectCapturedUntrackedFiles(
        repoRoot,
        taskId,
        scope.allowed,
        scope.visibleUntracked
    );
    const capturePlan = planCaptureLocation(repoRoot, taskId);
    let prepared: PreparedSplitRequiredWipCapture;
    try {
        prepared = prepareCapture({
            repoRoot,
            taskId,
            guardKind: params.guardKind,
            guardReason: params.guardReason,
            preflightPath,
            baseCommit: scope.baseCommit,
            ...capturePlan,
            trackedChanges,
            capturedUntrackedFiles,
            unrelatedVisibleUntrackedFiles: scope.unrelatedVisibleUntrackedFiles,
            ignoredRuntimeArtifacts
        });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return blockedCaptureResult({
            trackedFiles: trackedChanges.all,
            untrackedFiles: capturedUntrackedFiles,
            violations: [`split-required WIP capture preparation failed: ${message}`]
        });
    }
    return rejectChangedWorkspace(repoRoot, prepared) ?? suspendCapturedWip(repoRoot, prepared);
}
