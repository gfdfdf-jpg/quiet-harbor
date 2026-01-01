import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    withTaskQueueStatusSyncLock
} from '../../cli/commands/gate-flows/task/task-queue-sync';
import {
    appendMandatoryTaskEvent
} from '../../gate-runtime/task-events';
import {
    withFilesystemLock
} from '../../gate-runtime/timeline/task-events-locking';
import {
    joinOrchestratorPath,
    normalizePath
} from '../shared/helpers';
import {
    buildRestoreFullSuiteRepairWipCommand,
    formatFullSuiteRepairOutput
} from './full-suite-repair-contracts';
import type {
    CapturedUntrackedFileEvidence,
    FullSuiteRepairWipRestoreResult,
    ParentResumeStatusResult,
    RepairWipManifest,
    RestoreFullSuiteRepairWipParams,
    RestorePatchSnapshots
} from './full-suite-repair-contracts';
import {
    hasPatchContent,
    readImmutableRegularFileSnapshot
} from './full-suite-repair-capture';
import {
    parseRepairWipManifest,
    resolveInputPathInsideRepo,
    restoreContainedUntrackedFile,
    runGitWithInput,
    validatePhysicalRepoContainment
} from './full-suite-repair-manifest';
import {
    readFullSuiteRepairTaskMaterializationEvidence
} from './full-suite-repair-materialization-evidence';
import {
    resolveFullSuiteRepairDecompositionState
} from './full-suite-repair-decomposition';
import {
    resumeParentTaskAfterWipRestore,
    rollbackParentTaskStatusAfterWipRestore,
    validateCurrentRepairHandoffForRestore,
    validateParentCanResumeAfterWipRestore,
    validateRepairChildrenDone
} from './full-suite-repair-parent-status';
import {
    inspectRestoreMutationState,
    rollbackFullSuiteRepairRestore
} from './full-suite-repair-restore-validation';

const RESTORE_GATE = 'full-suite-repair-wip-restore';

/** One restore request with its paths resolved inside the repository. */
interface RestoreRequest {
    readonly repoRoot: string;
    readonly taskId: string;
    readonly reviewsRoot: string;
    readonly fullSuiteArtifactPath: string;
    readonly manifestPath: string;
    readonly childTaskId: string | null;
}

/** A request whose manifest and captured patches passed every check that precedes the first mutation. */
interface ValidatedRestore extends RestoreRequest {
    readonly manifest: RepairWipManifest;
    readonly manifestSha256: string;
    readonly patchSnapshots: RestorePatchSnapshots;
}

/** What was applied so far. A rollback undoes exactly this. */
interface RestoreProgress {
    readonly restoredFiles: Set<string>;
    readonly createdUntrackedFiles: CapturedUntrackedFileEvidence[];
    stagedApplied: boolean;
    unstagedApplied: boolean;
}

function buildRestoreBlockedResult(params: {
    repoRoot: string;
    taskId: string;
    manifestPath: string;
    action: string;
    violations: string[];
    restoredFiles?: string[];
    detailsPath?: string | null;
}): FullSuiteRepairWipRestoreResult {
    const { violations } = params;
    return {
        status: 'BLOCKED',
        manifest_path: normalizePath(params.manifestPath),
        restored_files: params.restoredFiles ?? [],
        violations,
        output_lines: formatFullSuiteRepairOutput({
            repoRoot: params.repoRoot,
            taskId: params.taskId,
            gate: RESTORE_GATE,
            status: 'BLOCKED',
            action: params.action,
            reason: violations.join(' '),
            detailsPath: params.detailsPath === undefined ? params.manifestPath : params.detailsPath,
            legacyLines: [
                'FULL_SUITE_REPAIR_WIP_RESTORE_BLOCKED',
                ...violations.map((violation) => `Violation: ${violation}`)
            ]
        })
    };
}

/** The manifest hash that the current materialization evidence authenticates, or '' together with the violations. */
function readAuthenticatedManifestSha256(request: RestoreRequest): { sha256: string; violations: string[] } {
    const { repoRoot, taskId } = request;
    if (!taskId) {
        return { sha256: '', violations: ['TaskId must not be empty.'] };
    }
    const decomposition = resolveFullSuiteRepairDecompositionState(
        repoRoot,
        taskId,
        { allowCompletedChildren: true }
    );
    if (!decomposition.ready) {
        return { sha256: '', violations: [
            `current task-test repair decomposition is not valid: ${decomposition.violations.join(' ')}`
        ] };
    }
    const evidence = readFullSuiteRepairTaskMaterializationEvidence({
        repoRoot,
        reviewsRoot: request.reviewsRoot,
        taskId,
        fullSuiteArtifactPath: request.fullSuiteArtifactPath,
        childTaskId: request.childTaskId,
        childTaskIds: decomposition.child_task_ids
    });
    if (!evidence.materialized || !evidence.wip_manifest_path) {
        return { sha256: '', violations: [`current task-test repair materialization evidence is not valid: ${evidence.reason}`] };
    }
    const evidenceManifestPath = resolveInputPathInsideRepo(repoRoot, evidence.wip_manifest_path, 'WipManifestPath');
    return {
        sha256: String(evidence.wip_manifest_sha256 || '').trim(),
        violations: normalizePath(evidenceManifestPath) === normalizePath(request.manifestPath)
            ? [] : ['ManifestPath is not the current materialized task-test repair WIP manifest.']
    };
}

function validateRestoreRequest(
    request: RestoreRequest
): { manifest: RepairWipManifest | null; manifestSha256: string; violations: string[] } {
    const { repoRoot, taskId, manifestPath } = request;
    const { sha256: expectedSha256, violations } = readAuthenticatedManifestSha256(request);
    let manifestValue: unknown = null;
    try {
        const manifestBytes = readImmutableRegularFileSnapshot({
            repoRoot,
            filePath: manifestPath,
            label: 'WIP manifest restore snapshot'
        }).content;
        const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
        if (!expectedSha256 || manifestSha256 !== expectedSha256) {
            violations.push(
                `WIP manifest changed after materialization validation: expected=${expectedSha256 || 'missing'}; actual=${manifestSha256}.`
            );
        } else {
            manifestValue = JSON.parse(manifestBytes.toString('utf8')) as unknown;
        }
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(`WIP manifest snapshot could not be read: ${message}`);
    }
    const parsedManifest = parseRepairWipManifest(repoRoot, manifestPath, manifestValue);
    const manifest = parsedManifest.manifest;
    violations.push(...parsedManifest.violations);
    if (manifest) {
        if (manifest.task_id !== taskId) {
            violations.push(`WIP manifest task_id mismatch: expected=${taskId}; actual=${manifest.task_id}.`);
        }
        violations.push(...validateRepairChildrenDone(repoRoot, manifest.child_task_ids));
        violations.push(...validateParentCanResumeAfterWipRestore(repoRoot, String(manifest.task_id || '')));
        violations.push(...inspectRestoreMutationState(repoRoot, manifest).violations);
    }
    return { manifest, manifestSha256: expectedSha256, violations };
}

/** Recheck under the queue lock that the handoff is still the validated one. */
function findChangedHandoff(restore: ValidatedRestore): string | null {
    const { repoRoot, manifest } = restore;
    const handoffViolations = validateCurrentRepairHandoffForRestore(
        repoRoot,
        manifest.task_id,
        manifest.child_task_ids
    );
    if (handoffViolations.length > 0) {
        return handoffViolations.join(' ');
    }
    const evidence = readFullSuiteRepairTaskMaterializationEvidence({
        repoRoot,
        reviewsRoot: restore.reviewsRoot,
        taskId: manifest.task_id,
        fullSuiteArtifactPath: restore.fullSuiteArtifactPath,
        childTaskId: restore.childTaskId,
        childTaskIds: manifest.child_task_ids
    });
    if (!evidence.materialized || !evidence.wip_manifest_path) {
        return `current task-test repair materialization evidence is not valid: ${evidence.reason}`;
    }
    const currentManifestPath = resolveInputPathInsideRepo(repoRoot, evidence.wip_manifest_path, 'WipManifestPath');
    return normalizePath(currentManifestPath) !== normalizePath(restore.manifestPath)
        || String(evidence.wip_manifest_sha256 || '').trim() !== restore.manifestSha256
        ? 'Current materialization evidence no longer matches the validated WIP manifest.'
        : null;
}

function applyCapturedWip(
    { repoRoot, manifest, patchSnapshots }: ValidatedRestore,
    progress: RestoreProgress
): void {
    if (hasPatchContent(manifest.patches.staged)) {
        const stagedPatch = patchSnapshots.staged;
        if (!stagedPatch) {
            throw new Error('staged patch validated content snapshot is unavailable.');
        }
        runGitWithInput(repoRoot, ['apply', '--check', '--index', '-'], stagedPatch);
        runGitWithInput(repoRoot, ['apply', '--index', '-'], stagedPatch);
        progress.stagedApplied = true;
        for (const entry of manifest.tracked_files.filter((file) => file.staged)) {
            progress.restoredFiles.add(entry.path);
        }
    }
    if (hasPatchContent(manifest.patches.unstaged)) {
        const unstagedPatch = patchSnapshots.unstaged;
        if (!unstagedPatch) {
            throw new Error('unstaged patch validated content snapshot is unavailable.');
        }
        runGitWithInput(repoRoot, ['apply', '--check', '-'], unstagedPatch);
        runGitWithInput(repoRoot, ['apply', '-'], unstagedPatch);
        progress.unstagedApplied = true;
        for (const entry of manifest.tracked_files.filter((file) => file.unstaged)) {
            progress.restoredFiles.add(entry.path);
        }
    }
    for (const entry of manifest.untracked_files) {
        restoreContainedUntrackedFile({ repoRoot, entry });
        progress.createdUntrackedFiles.push(entry);
        progress.restoredFiles.add(entry.path);
    }
}

function restoreWipUnderQueueLock(restore: ValidatedRestore, progress: RestoreProgress): void {
    const restoreGuardResult = withTaskQueueStatusSyncLock<{
        outcome: 'restored' | 'handoff_changed' | 'lock_failed';
        error_message: string | null;
    }>(
        path.join(restore.repoRoot, TASK_QUEUE_FILENAME),
        (message) => ({
            outcome: 'lock_failed',
            error_message: message
        }),
        () => {
            const changedHandoff = findChangedHandoff(restore);
            if (changedHandoff !== null) {
                return {
                    outcome: 'handoff_changed',
                    error_message: changedHandoff
                };
            }
            applyCapturedWip(restore, progress);
            return {
                outcome: 'restored',
                error_message: null
            };
        }
    );
    if (restoreGuardResult.outcome !== 'restored') {
        throw new Error(
            `repair handoff changed before WIP restore: ${restoreGuardResult.outcome}`
            + `${restoreGuardResult.error_message ? ` (${restoreGuardResult.error_message})` : ''}.`
        );
    }
}

function runRestoreTransaction(restore: ValidatedRestore): FullSuiteRepairWipRestoreResult {
    const { repoRoot, taskId, manifestPath, manifest, patchSnapshots } = restore;
    const progress: RestoreProgress = {
        restoredFiles: new Set<string>(), createdUntrackedFiles: [], stagedApplied: false, unstagedApplied: false
    };
    const rollBackWip = () => rollbackFullSuiteRepairRestore({
        repoRoot,
        manifest,
        patchSnapshots,
        stagedApplied: progress.stagedApplied,
        unstagedApplied: progress.unstagedApplied,
        createdUntrackedFiles: progress.createdUntrackedFiles
    });
    const block = (violations: string[], rollbackIncomplete: boolean) => buildRestoreBlockedResult({
        repoRoot,
        taskId,
        manifestPath,
        action: 'Fix restore transaction blockers before retrying WIP restore.',
        violations,
        restoredFiles: rollbackIncomplete ? [...progress.restoredFiles].sort() : []
    });
    try {
        restoreWipUnderQueueLock(restore, progress);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const rollbackViolations = rollBackWip();
        return block([`restore transaction failed: ${message}`, ...rollbackViolations], rollbackViolations.length > 0);
    }
    let parentResume: ParentResumeStatusResult;
    try {
        parentResume = resumeParentTaskAfterWipRestore(
            repoRoot,
            manifest.task_id,
            manifest.child_task_ids
        );
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const rollbackViolations = rollBackWip();
        return block([`parent status sync failed: ${message}`, ...rollbackViolations], rollbackViolations.length > 0);
    }
    const parentStatusSync = `${parentResume.outcome}${parentResume.error_message ? ` (${parentResume.error_message})` : ''}`;
    if (parentResume.outcome !== 'updated' && parentResume.outcome !== 'already_synced') {
        const rollbackViolations = rollBackWip();
        const restoreViolations = [`parent status sync failed: ${parentStatusSync}`, ...rollbackViolations];
        try {
            appendMandatoryTaskEvent(
                joinOrchestratorPath(repoRoot, ''),
                manifest.task_id,
                'FULL_SUITE_REPAIR_WIP_RESTORE_ROLLED_BACK',
                'BLOCKED',
                'Task-test repair parent WIP restore rolled back after parent status sync failure.',
                {
                    manifest_path: normalizePath(manifestPath),
                    child_task_ids: manifest.child_task_ids,
                    restored_files: [...progress.restoredFiles].sort(),
                    parent_status_sync: parentResume,
                    rollback_violations: rollbackViolations
                },
                { actor: 'orchestrator' }
            );
        } catch (eventError: unknown) {
            const eventMessage = eventError instanceof Error ? eventError.message : String(eventError);
            restoreViolations.push(`failed to record rolled-back restore event: ${eventMessage}`);
        }
        return block(restoreViolations, rollbackViolations.length > 0);
    }
    const restoredFiles = [...progress.restoredFiles].sort();
    try {
        appendMandatoryTaskEvent(
            joinOrchestratorPath(repoRoot, ''),
            manifest.task_id,
            'FULL_SUITE_REPAIR_WIP_RESTORED',
            'PASS',
            'Task-test repair parent WIP restored after all repair children completed.',
            {
                manifest_path: normalizePath(manifestPath),
                child_task_ids: manifest.child_task_ids,
                restored_files: restoredFiles,
                parent_status_sync: parentResume
            },
            { actor: 'orchestrator' }
        );
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const rollbackViolations = [
            ...rollBackWip(),
            ...rollbackParentTaskStatusAfterWipRestore(repoRoot, manifest.task_id, parentResume)
        ];
        return block([`mandatory restored-event append failed: ${message}`, ...rollbackViolations], rollbackViolations.length > 0);
    }

    return {
        status: 'RESTORED',
        manifest_path: normalizePath(manifestPath),
        restored_files: restoredFiles,
        violations: [],
        output_lines: formatFullSuiteRepairOutput({
            repoRoot,
            taskId,
            gate: RESTORE_GATE,
            status: 'RESTORED',
            action: 'Continue the parent task through the navigator.',
            reason: 'Task-test repair parent WIP restored after all repair children completed.',
            detailsPath: manifestPath,
            legacyLines: [
                'FULL_SUITE_REPAIR_WIP_RESTORED',
                `ManifestPath: ${normalizePath(manifestPath)}`,
                `RestoredFiles: ${restoredFiles.join(', ') || 'none'}`,
                `ParentStatusSync: ${parentStatusSync}`
            ]
        })
    };
}

function buildDryRunResult(
    { repoRoot, taskId, fullSuiteArtifactPath, manifestPath }: RestoreRequest,
    manifest: RepairWipManifest
): FullSuiteRepairWipRestoreResult {
    return {
        status: 'DRY_RUN_OK',
        manifest_path: normalizePath(manifestPath),
        restored_files: [],
        violations: [],
        output_lines: formatFullSuiteRepairOutput({
            repoRoot,
            taskId,
            gate: RESTORE_GATE,
            status: 'DRY_RUN_OK',
            action: 'Run restore without --dry-run when ready to restore parent WIP.',
            reason: 'Dry run verified the WIP manifest can be restored.',
            command: buildRestoreFullSuiteRepairWipCommand({
                repoRoot,
                taskId,
                fullSuiteArtifactPath,
                manifestPath
            }),
            detailsPath: manifestPath,
            legacyLines: [
                'FULL_SUITE_REPAIR_WIP_RESTORE_DRY_RUN_OK',
                `ManifestPath: ${normalizePath(manifestPath)}`,
                `TrackedFiles: ${manifest.tracked_files.length}`,
                `UntrackedFiles: ${manifest.untracked_files.length}`
            ]
        })
    };
}

function restoreFullSuiteRepairWipUnlocked(params: RestoreFullSuiteRepairWipParams): FullSuiteRepairWipRestoreResult {
    const repoRoot = path.resolve(params.repoRoot || '.');
    let manifestPath = '';
    let fullSuiteArtifactPath = '';
    let reviewsRoot = '';
    try {
        manifestPath = resolveInputPathInsideRepo(repoRoot, params.manifestPath, 'ManifestPath');
        fullSuiteArtifactPath = resolveInputPathInsideRepo(repoRoot, params.fullSuiteArtifactPath, 'FullSuiteArtifactPath');
        reviewsRoot = params.reviewsRoot
            ? resolveInputPathInsideRepo(repoRoot, params.reviewsRoot, 'ReviewsRoot')
            : joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return buildRestoreBlockedResult({
            repoRoot,
            taskId: params.taskId,
            manifestPath: path.resolve(repoRoot, String(params.manifestPath || '')),
            action: 'Fix the restore input paths before retrying WIP restore.',
            violations: [message],
            detailsPath: params.manifestPath ? path.resolve(repoRoot, String(params.manifestPath)) : null
        });
    }
    const taskId = String(params.taskId || '').trim();
    const request: RestoreRequest = {
        repoRoot, taskId, reviewsRoot, fullSuiteArtifactPath, manifestPath, childTaskId: params.childTaskId || null
    };
    const { manifest, manifestSha256, violations } = validateRestoreRequest(request);
    const blockBeforeMutation = (blockers: string[]) => buildRestoreBlockedResult({
        repoRoot, taskId, manifestPath, action: 'Resolve WIP restore blockers before retrying restore.', violations: blockers
    });
    if (violations.length > 0 || !manifest) {
        return blockBeforeMutation(violations);
    }
    if (params.dryRun) {
        return buildDryRunResult(request, manifest);
    }

    const mutationInspection = inspectRestoreMutationState(repoRoot, manifest);
    if (mutationInspection.violations.length > 0) {
        return blockBeforeMutation(mutationInspection.violations);
    }
    return runRestoreTransaction({ ...request, manifest, manifestSha256, patchSnapshots: mutationInspection.patchSnapshots });
}

export function restoreFullSuiteRepairWip(params: RestoreFullSuiteRepairWipParams): FullSuiteRepairWipRestoreResult {
    const repoRoot = path.resolve(params.repoRoot || '.');
    let manifestPath = '';
    const blockLock = (violation: string) => buildRestoreBlockedResult({
        repoRoot,
        taskId: params.taskId,
        manifestPath,
        action: 'Resolve the restore lock blocker before retrying WIP restore.',
        violations: [violation]
    });
    try {
        manifestPath = resolveInputPathInsideRepo(repoRoot, params.manifestPath, 'ManifestPath');
    } catch {
        return restoreFullSuiteRepairWipUnlocked(params);
    }
    const containmentViolations = validatePhysicalRepoContainment(repoRoot, manifestPath, 'ManifestPath');
    if (containmentViolations.length > 0) {
        return blockLock(`restore lock containment failed: ${containmentViolations.join(' ')}`);
    }
    let canonicalManifestPath = '';
    try {
        if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
            return restoreFullSuiteRepairWipUnlocked(params);
        }
        canonicalManifestPath = fs.realpathSync.native(manifestPath);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return blockLock(`restore lock manifest inspection failed: ${message}`);
    }
    const lockPath = `${canonicalManifestPath}.restore.lock`;
    const lockContainmentViolations = validatePhysicalRepoContainment(repoRoot, lockPath, 'restore lock path');
    if (lockContainmentViolations.length > 0) {
        return blockLock(`restore lock containment failed: ${lockContainmentViolations.join(' ')}`);
    }
    try {
        return withFilesystemLock(lockPath, {
            ownerLabel: `full-suite-repair-wip-restore:${String(params.taskId || '').trim() || 'unknown'}`,
            timeoutMs: 5000
        }, () => restoreFullSuiteRepairWipUnlocked(params)).result;
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return blockLock(`restore lock acquisition failed: ${message}`);
    }
}
