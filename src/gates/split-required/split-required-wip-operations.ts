import * as fs from 'node:fs';
import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import { appendMandatoryTaskEvent, inspectTaskEventFile } from '../../gate-runtime/task-events';
import {
    joinOrchestratorPath,
    normalizePath
} from '../shared/helpers';
import {
    findManifestPaths,
    getHeadCommit,
    normalizeGitPath,
    nowIso,
    readManifest,
    resolveInputPathInsideRepo,
    resolveRepoPath,
    sha256FileRequired,
    writeJson
} from './split-required-wip-contracts';
import type {
    SplitRequiredWipListResult,
    SplitRequiredWipManifest,
    SplitRequiredWipRestoreResult,
    SplitRequiredWipRetireResult,
    SplitRequiredWipTrackedFileEvidence,
    SplitRequiredWipUntrackedFileEvidence
} from './split-required-wip-contracts';
import {
    captureRestoreArtifactSnapshots,
    validateRestoreArtifactAggregateBytes,
    validateSelectedUntrackedArtifactReferences
} from './split-required-wip-restore-artifacts';
import {
    applyAdvancedRestorePlan,
    gitFailureMessage,
    normalizeSelectedPaths,
    planAdvancedRestore,
    runGitStatus,
    selectedFiles,
    validateAdvancedManifestBlobs,
    validateNoSymlinkPaths,
    validateSequentialRestoreWorkspace,
    validateSelectedTargetsClean,
    validateTrackedTargetObstructions
} from './split-required-wip-restore-plan';
import type {
    AdvancedRestorePlan,
    SplitRequiredWipRestoreArtifactSnapshots
} from './split-required-wip-restore-plan';
import { applySequentialRestore } from './split-required-wip-restore-sequential';
import {
    readAndVerifySplitRequiredWipRestoreHandoffSnapshot
} from './split-required-wip-runtime-handoff-contracts';
import type {
    SplitRequiredWipRestoreHandoffIdentity
} from './split-required-wip-runtime-handoff-contracts';

interface SplitRequiredWipRestoreParams {
    repoRoot: string;
    taskId: string;
    manifestPath: string;
    includePaths?: readonly string[];
    dryRun?: boolean;
}

export function listSplitRequiredWip(params: {
    repoRoot: string;
    taskId: string;
}): SplitRequiredWipListResult {
    const repoRoot = path.resolve(params.repoRoot || '.');
    const taskId = String(params.taskId || '').trim();
    const manifests = findManifestPaths(repoRoot, taskId)
        .map((manifestPath) => ({ manifestPath, manifest: readManifest(manifestPath) }))
        .filter((entry): entry is { manifestPath: string; manifest: SplitRequiredWipManifest } => Boolean(entry.manifest))
        .map((entry) => ({
            manifest_path: normalizePath(entry.manifestPath),
            manifest_sha256: sha256FileRequired(entry.manifestPath),
            task_id: entry.manifest.task_id,
            guard_kind: entry.manifest.guard_kind,
            status: entry.manifest.status,
            base_commit: entry.manifest.base_commit,
            tracked_files: entry.manifest.tracked_files.map((file) => file.path).sort(),
            untracked_files: entry.manifest.untracked_files.map((file) => file.path).sort(),
            created_at_utc: entry.manifest.created_at_utc
        }));
    return {
        status: manifests.length > 0 ? 'FOUND' : 'EMPTY',
        task_id: taskId,
        manifests,
        output_lines: [
            manifests.length > 0 ? 'SPLIT_REQUIRED_WIP_FOUND' : 'SPLIT_REQUIRED_WIP_EMPTY',
            `TaskId: ${taskId}`,
            `ManifestCount: ${manifests.length}`,
            ...manifests.flatMap((entry) => [
                `ManifestPath: ${entry.manifest_path}`,
                `Status: ${entry.status}`,
                `GuardKind: ${entry.guard_kind}`,
                `TrackedFiles: ${entry.tracked_files.join(', ') || 'none'}`,
                `UntrackedFiles: ${entry.untracked_files.join(', ') || 'none'}`
            ])
        ]
    };
}

interface RestoreInspection {
    violations: string[];
    advancedHead: boolean;
    advancedPlan: AdvancedRestorePlan | null;
    artifactSnapshots: SplitRequiredWipRestoreArtifactSnapshots | null;
    selectedTrackedFiles: SplitRequiredWipTrackedFileEvidence[];
    selectedUntrackedFiles: SplitRequiredWipUntrackedFileEvidence[];
}

function blockedRestoreResult(
    manifestPath: string,
    selectedPaths: ReadonlySet<string>,
    violations: string[]
): SplitRequiredWipRestoreResult {
    return {
        status: 'BLOCKED',
        manifest_path: normalizePath(manifestPath),
        restored_files: [],
        selected_paths: [...selectedPaths].sort(),
        violations,
        output_lines: ['SPLIT_REQUIRED_WIP_RESTORE_BLOCKED', ...violations.map((violation) => `Violation: ${violation}`)]
    };
}

function validateAdvancedRestoreRequest(
    repoRoot: string,
    manifest: SplitRequiredWipManifest,
    currentHead: string,
    selectedPaths: Set<string>,
    selectedTrackedFiles: SplitRequiredWipTrackedFileEvidence[]
): string[] {
    const violations: string[] = [];
    if (selectedPaths.size === 0) {
        violations.push('advanced restore requires at least one explicit include-path authorization.');
    }
    const ancestry = runGitStatus(repoRoot, ['merge-base', '--is-ancestor', manifest.base_commit, currentHead]);
    if (ancestry.status === 1) {
        violations.push(`manifest base commit is not an ancestor of current HEAD: manifest=${manifest.base_commit}; current=${currentHead}`);
    } else if (ancestry.status !== 0) {
        violations.push(gitFailureMessage(['merge-base', '--is-ancestor', manifest.base_commit, currentHead], ancestry));
    }
    violations.push(...validateSelectedTargetsClean(repoRoot, selectedPaths));
    violations.push(...validateTrackedTargetObstructions(repoRoot, selectedTrackedFiles));
    violations.push(...validateAdvancedManifestBlobs(repoRoot, manifest, selectedTrackedFiles));
    return violations;
}

/** Checks the whole request before any workspace mutation. An advanced plan exists only without violations. */
function inspectRestoreRequest(
    repoRoot: string,
    params: SplitRequiredWipRestoreParams,
    selectedPaths: Set<string>,
    manifest: SplitRequiredWipManifest
): RestoreInspection {
    const violations: string[] = [];
    let artifactSnapshots: SplitRequiredWipRestoreArtifactSnapshots | null = null;
    if (manifest.task_id !== String(params.taskId || '').trim()) {
        violations.push(`WIP manifest task_id mismatch: expected=${params.taskId}; actual=${manifest.task_id}.`);
    }
    if (manifest.status !== 'suspended') {
        violations.push(`WIP manifest status must be suspended; found ${manifest.status}.`);
    }
    const currentHead = getHeadCommit(repoRoot);
    const advancedHead = Boolean(manifest.base_commit && currentHead !== manifest.base_commit);
    const restorablePaths = new Set([
        ...manifest.tracked_files.map((entry) => normalizeGitPath(entry.path)),
        ...manifest.untracked_files.map((entry) => normalizeGitPath(entry.path))
    ]);
    for (const selectedPath of selectedPaths) {
        if (!restorablePaths.has(selectedPath)) {
            violations.push(`selected path is not present in WIP manifest: ${selectedPath}`);
        }
    }
    const selectedTrackedFiles = selectedFiles(manifest.tracked_files, selectedPaths);
    const selectedUntrackedFiles = selectedFiles(manifest.untracked_files, selectedPaths);
    const effectiveSelectedPaths = new Set(
        [...selectedTrackedFiles, ...selectedUntrackedFiles]
            .map((entry) => normalizeGitPath(entry.path))
    );
    violations.push(...validateNoSymlinkPaths(repoRoot, effectiveSelectedPaths));
    if (violations.length === 0) {
        try {
            validateRestoreArtifactAggregateBytes(manifest, selectedUntrackedFiles);
            artifactSnapshots = captureRestoreArtifactSnapshots(
                repoRoot,
                manifest,
                params.dryRun ? [] : selectedUntrackedFiles
            );
        } catch (error: unknown) {
            violations.push(error instanceof Error ? error.message : String(error));
        }
    }
    if (advancedHead) {
        violations.push(...validateAdvancedRestoreRequest(
            repoRoot, manifest, currentHead, selectedPaths, selectedTrackedFiles
        ));
    } else {
        // An explicit subset owns only its targets; earlier parent restoration stays authenticated.
        if (selectedPaths.size > 0) {
            violations.push(...validateSelectedTargetsClean(repoRoot, selectedPaths));
            violations.push(...validateTrackedTargetObstructions(repoRoot, selectedTrackedFiles));
        }
        violations.push(...validateSequentialRestoreWorkspace(repoRoot, manifest, {
            allowUnrelatedTrackedChanges: selectedPaths.size > 0,
            stagedPatchSnapshot: artifactSnapshots?.patches.staged
        }));
    }
    if (params.dryRun && violations.length === 0) {
        violations.push(...validateSelectedUntrackedArtifactReferences(repoRoot, selectedUntrackedFiles));
    }
    for (const entry of selectedUntrackedFiles) {
        if (fs.existsSync(resolveRepoPath(repoRoot, entry.path))) {
            violations.push(`untracked restore target already exists: ${entry.path}`);
        }
    }
    let advancedPlan: AdvancedRestorePlan | null = null;
    if (advancedHead && violations.length === 0) {
        const planned = planAdvancedRestore(
            repoRoot,
            manifest,
            selectedPaths,
            selectedTrackedFiles,
            artifactSnapshots || undefined
        );
        advancedPlan = planned.plan;
        violations.push(...planned.violations);
    }
    return {
        violations,
        advancedHead,
        advancedPlan,
        artifactSnapshots,
        selectedTrackedFiles,
        selectedUntrackedFiles
    };
}

function restoreSplitRequiredWipCore(
    params: SplitRequiredWipRestoreParams,
    deferRestoredEvent: boolean,
    verifiedManifest?: SplitRequiredWipManifest
): SplitRequiredWipRestoreResult {
    const repoRoot = path.resolve(params.repoRoot || '.');
    let manifestPath = '';
    try {
        manifestPath = resolveInputPathInsideRepo(repoRoot, params.manifestPath, 'ManifestPath');
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return blockedRestoreResult(path.resolve(repoRoot, String(params.manifestPath || '')), new Set(), [message]);
    }
    const selectedPaths = normalizeSelectedPaths(params.includePaths || []);
    const manifest = verifiedManifest || readManifest(manifestPath);
    if (!manifest) {
        return blockedRestoreResult(manifestPath, selectedPaths, ['WIP manifest is missing or invalid.']);
    }
    const inspection = inspectRestoreRequest(repoRoot, params, selectedPaths, manifest);
    const { advancedHead, advancedPlan, selectedTrackedFiles, selectedUntrackedFiles } = inspection;
    if (inspection.violations.length > 0) {
        return blockedRestoreResult(manifestPath, selectedPaths, inspection.violations);
    }
    if (params.dryRun) {
        if (advancedPlan) {
            fs.rmSync(advancedPlan.tempRoot, { recursive: true, force: true });
        }
        return {
            status: 'DRY_RUN_OK',
            manifest_path: normalizePath(manifestPath),
            restored_files: [],
            selected_paths: [...selectedPaths].sort(),
            violations: [],
            output_lines: [
                'SPLIT_REQUIRED_WIP_RESTORE_DRY_RUN_OK',
                `ManifestPath: ${normalizePath(manifestPath)}`,
                `SelectedPaths: ${[...selectedPaths].sort().join(', ') || 'all'}`,
                `TrackedFiles: ${selectedTrackedFiles.map((entry) => entry.path).join(', ') || 'none'}`,
                `UntrackedFiles: ${selectedUntrackedFiles.map((entry) => entry.path).join(', ') || 'none'}`
            ]
        };
    }

    let restoredFiles = [...new Set([...selectedTrackedFiles, ...selectedUntrackedFiles].map(entry => entry.path))].sort();
    // Keep the existing rollback handles alive until the timeline accepts this operation.
    const recordRestore = deferRestoredEvent ? undefined : (files?: Set<string>) => {
        appendMandatoryTaskEvent(
            joinOrchestratorPath(repoRoot, ''),
            manifest.task_id,
            'SPLIT_REQUIRED_WIP_RESTORED',
            'PASS',
            'Split-required WIP restored by explicit command.',
            {
                manifest_path: normalizePath(manifestPath),
                restored_files: files ? [...files].sort() : restoredFiles,
                selected_paths: [...selectedPaths].sort()
            },
            { actor: 'orchestrator' }
        );
    };
    if (advancedHead && advancedPlan) {
        const advancedViolations = applyAdvancedRestorePlan(
            repoRoot,
            advancedPlan,
            selectedTrackedFiles,
            selectedUntrackedFiles,
            inspection.artifactSnapshots || undefined,
            recordRestore
        );
        if (!advancedPlan.retainedIndexPath) fs.rmSync(advancedPlan.tempRoot, { recursive: true, force: true });
        if (advancedViolations.length > 0) {
            return blockedRestoreResult(manifestPath, selectedPaths, advancedViolations);
        }
    } else if (!advancedHead) {
        const sequential = applySequentialRestore({
            repoRoot,
            patches: manifest.patches,
            selectedPaths,
            selectedTrackedFiles,
            selectedUntrackedFiles,
            artifactSnapshots: inspection.artifactSnapshots,
            recordRestore
        });
        if (sequential.failure !== null) {
            return blockedRestoreResult(manifestPath, selectedPaths, [sequential.failure]);
        }
        restoredFiles = [...sequential.restoredFiles].sort();
    }

    return {
        status: 'RESTORED',
        manifest_path: normalizePath(manifestPath),
        restored_files: restoredFiles,
        selected_paths: [...selectedPaths].sort(),
        violations: [],
        output_lines: [
            deferRestoredEvent
                ? 'SPLIT_REQUIRED_WIP_FILES_RESTORED_EVENT_PENDING'
                : 'SPLIT_REQUIRED_WIP_RESTORED',
            `ManifestPath: ${normalizePath(manifestPath)}`,
            `SelectedPaths: ${[...selectedPaths].sort().join(', ') || 'all'}`,
            `RestoredFiles: ${restoredFiles.join(', ') || 'none'}`
        ]
    };
}

/**
 * Requires exclusive operational access to repository targets, their parents and
 * restore working files. Concurrent filesystem mutation is unsupported: checks
 * provide defense in depth, not atomic publication or crash-recovery guarantees.
 */
export function restoreSplitRequiredWip(
    params: SplitRequiredWipRestoreParams
): SplitRequiredWipRestoreResult {
    return restoreSplitRequiredWipCore(params, false);
}

/** Uses the same exclusive-access contract as restoreSplitRequiredWip. */
export function restoreSplitRequiredWipForPreparedRuntimeHandoff(
    identity: SplitRequiredWipRestoreHandoffIdentity
): SplitRequiredWipRestoreResult {
    const { handoff, manifest: verifiedManifest } = readAndVerifySplitRequiredWipRestoreHandoffSnapshot(identity);
    if (handoff.status !== 'prepared') {
        throw new Error(`restore handoff must be prepared before deferred restoration; found ${handoff.status}.`);
    }
    return restoreSplitRequiredWipCore({
        repoRoot: identity.repoRoot,
        taskId: identity.taskId,
        manifestPath: identity.manifestPath,
        includePaths: identity.selectedPaths
    }, true, verifiedManifest);
}

function hasRetirementEvent(repoRoot: string, taskId: string, manifestPath: string): boolean {
    const digest = sha256FileRequired(manifestPath);
    const timeline = path.join(joinOrchestratorPath(repoRoot, ''), 'runtime', 'task-events', `${taskId}.jsonl`);
    let found = false;
    const inspection = inspectTaskEventFile(timeline, taskId, {
        onIntegrityEvent: event => {
            if (event.event_type === 'SPLIT_REQUIRED_WIP_RETIRED' && event.actor === 'orchestrator'
                && event.task_id === taskId && isPlainRecord(event.details)
                && event.details.manifest_sha256 === digest && event.details.manifest_path === normalizePath(manifestPath)) {
                found = true;
            }
        }
    });
    if (inspection.status === 'FAILED') throw new Error('Cannot verify split-required WIP retirement in task history.');
    return found;
}

export function retireSplitRequiredWip(params: {
    repoRoot: string;
    taskId: string;
    manifestPath: string;
    reason: string;
}): SplitRequiredWipRetireResult {
    const repoRoot = path.resolve(params.repoRoot || '.');
    let manifestPath = '';
    try {
        manifestPath = resolveInputPathInsideRepo(repoRoot, params.manifestPath, 'ManifestPath');
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            status: 'BLOCKED',
            manifest_path: normalizePath(path.resolve(repoRoot, String(params.manifestPath || ''))),
            violations: [message],
            output_lines: ['SPLIT_REQUIRED_WIP_RETIRE_BLOCKED', `Violation: ${message}`]
        };
    }
    const manifest = readManifest(manifestPath);
    const reason = String(params.reason || '').trim();
    const violations: string[] = [];
    if (!manifest) {
        violations.push('WIP manifest is missing or invalid.');
    } else if (manifest.task_id !== String(params.taskId || '').trim()) {
        violations.push(`WIP manifest task_id mismatch: expected=${params.taskId}; actual=${manifest.task_id}.`);
    }
    if (!reason) {
        violations.push('Reason is required.');
    }
    if (violations.length > 0 || !manifest) {
        return {
            status: 'BLOCKED',
            manifest_path: normalizePath(manifestPath),
            violations,
            output_lines: ['SPLIT_REQUIRED_WIP_RETIRE_BLOCKED', ...violations.map((violation) => `Violation: ${violation}`)]
        };
    }
    if (manifest.status === 'retired' && hasRetirementEvent(repoRoot, manifest.task_id, manifestPath)) {
        return {
            status: 'ALREADY_RETIRED',
            manifest_path: normalizePath(manifestPath),
            violations: [],
            output_lines: ['SPLIT_REQUIRED_WIP_ALREADY_RETIRED', `ManifestPath: ${normalizePath(manifestPath)}`]
        };
    }
    const recordedReason = manifest.status === 'retired' ? manifest.retired_reason || reason : reason;
    if (manifest.status !== 'retired') {
        writeJson(manifestPath, { ...manifest, status: 'retired', retired_at_utc: nowIso(), retired_reason: reason });
    }
    appendMandatoryTaskEvent(
        joinOrchestratorPath(repoRoot, ''),
        manifest.task_id,
        'SPLIT_REQUIRED_WIP_RETIRED',
        'INFO',
        'Split-required WIP manifest retired by explicit command.',
        {
            manifest_path: normalizePath(manifestPath),
            manifest_sha256: sha256FileRequired(manifestPath),
            reason: recordedReason
        },
        { actor: 'orchestrator' }
    );
    return {
        status: 'RETIRED',
        manifest_path: normalizePath(manifestPath),
        violations: [],
        output_lines: [
            'SPLIT_REQUIRED_WIP_RETIRED',
            `ManifestPath: ${normalizePath(manifestPath)}`,
            `Reason: ${recordedReason}`
        ]
    };
}
