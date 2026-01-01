import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    withTaskQueueStatusSyncLock
} from '../../cli/commands/gate-flows/task/task-queue-sync';
import { writeFileAtomically } from '../../core/filesystem';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import {
    formatActiveTaskQueueTable,
    parseCanonicalActiveTaskQueue,
    replaceTaskMdTableCell
} from '../../core/task-md-table';
import { writeTaskQueueFile } from '../../core/task-queue/task-queue-repository';
import {
    appendMandatoryTaskEvent
} from '../../gate-runtime/task-events';
import {
    materializeSplitRequiredLatch
} from '../next-step/next-step-split-required-latch';
import {
    fileSha256,
    joinOrchestratorPath,
    normalizePath
} from '../shared/helpers';
import {
    suspendPreparedWip,
    validatePreparedWipSuspended,
    validateWorkspaceMatchesPreparedCapture,
    verifyPreparedWipCapture
} from './full-suite-repair-capture';
import { sameRepairChildScopes } from './full-suite-repair-child-scope';
import {
    REPAIR_ARTIFACT_SCHEMA_VERSION,
    buildNextStepCommand,
    formatFullSuiteRepairOutput,
    nowIso,
    sha256Text,
    writeJson
} from './full-suite-repair-contracts';
import type {
    FullSuiteRepairTaskMaterializationResult,
    FullSuiteRepairTaskProposal,
    RepairChildScopeEvidence,
    RepairWipManifest,
    TaskQueueRowsMaterializationResult
} from './full-suite-repair-contracts';
import type { RepairControlPlaneSnapshots } from './full-suite-repair-control-plane';
import {
    resolveFullSuiteRepairDecompositionState,
    sameRepairChildTaskIds
} from './full-suite-repair-decomposition';
import type { KeptRepairWip, PreparedRepairWip } from './full-suite-repair-wip-preparation';

/** A validated repair handoff: the evidence it rests on and the children that take it over. */
export interface RepairHandoff {
    readonly repoRoot: string;
    readonly taskId: string;
    readonly reviewsRoot: string;
    readonly preflightPath: string;
    readonly fullSuiteArtifactPath: string;
    readonly artifactPath: string;
    readonly proposal: FullSuiteRepairTaskProposal;
    readonly childTaskIds: string[];
    readonly childScopes: RepairChildScopeEvidence[];
}

/** What the transaction has changed so far, and the state a rollback must return to. */
export interface RepairTransaction {
    readonly snapshots: RepairControlPlaneSnapshots;
    readonly wip: PreparedRepairWip | KeptRepairWip;
    queueResult: TaskQueueRowsMaterializationResult | null;
    latchResult: ReturnType<typeof materializeSplitRequiredLatch> | null;
    suspensionStarted: boolean;
}

function appendRepairSuspensionNote(existingNotes: string, manifestPath: string): string {
    const normalizedManifestPath = normalizePath(manifestPath);
    if (existingNotes.includes(normalizedManifestPath)) {
        return existingNotes;
    }
    const suffix = `Parent WIP suspended for the validated full-suite repair child handoff at \`${normalizedManifestPath}\`.`;
    return existingNotes.trim() ? `${existingNotes.trim()} ${suffix}` : suffix;
}

function isRepairDecompositionCurrent(
    { repoRoot, taskId, childTaskIds, childScopes }: Pick<RepairHandoff, 'repoRoot' | 'taskId' | 'childTaskIds' | 'childScopes'>
): boolean {
    const current = resolveFullSuiteRepairDecompositionState(repoRoot, taskId, { requireChildScopes: true });
    return current.ready
        && sameRepairChildTaskIds(current.child_task_ids, childTaskIds)
        && sameRepairChildScopes(current.child_scopes, childScopes);
}

function materializeTaskQueueRows(params: RepairHandoff, manifestPath: string): TaskQueueRowsMaterializationResult {
    const taskPath = path.join(params.repoRoot, TASK_QUEUE_FILENAME);
    if (!fs.existsSync(taskPath) || !fs.statSync(taskPath).isFile()) {
        return {
            outcome: 'task_file_missing',
            task_path: normalizePath(taskPath),
            parent_linked: false,
            child_created: false,
            error_message: null
        };
    }
    return withTaskQueueStatusSyncLock<TaskQueueRowsMaterializationResult>(
        taskPath,
        (message) => ({
            outcome: 'write_failed',
            task_path: normalizePath(taskPath),
            parent_linked: false,
            child_created: false,
            error_message: message
        }),
        () => {
            const original = fs.readFileSync(taskPath, 'utf8');
            const newline = original.includes('\r\n') ? '\r\n' : '\n';
            const lines = original.split(/\r?\n/);
            const parsed = parseCanonicalActiveTaskQueue(original);
            const parentRow = parsed.rows.find((row) => row.taskId === params.taskId);
            if (!parentRow) {
                return {
                    outcome: 'task_not_found',
                    task_path: normalizePath(taskPath),
                    parent_linked: false,
                    child_created: false,
                    error_message: null
                };
            }
            if (!isRepairDecompositionCurrent(params)) {
                return {
                    outcome: 'decomposition_changed',
                    task_path: normalizePath(taskPath),
                    parent_linked: false,
                    child_created: false,
                    error_message: 'Validated repair decomposition changed before materialization.'
                };
            }
            const nextNotes = appendRepairSuspensionNote(parentRow.notes, manifestPath);
            let parentLinked = false;
            const updatedParentLine = replaceTaskMdTableCell(parentRow.rawLine, 8, ` ${nextNotes} `);
            if (updatedParentLine && updatedParentLine !== parentRow.rawLine) {
                lines[parentRow.lineIndex] = updatedParentLine;
                parentLinked = true;
            }

            const nextContent = formatActiveTaskQueueTable(lines.join(newline));
            if (nextContent !== original) {
                writeTaskQueueFile(taskPath, nextContent);
            }
            return {
                outcome: parentLinked ? 'updated' : 'already_synced',
                task_path: normalizePath(taskPath),
                parent_linked: parentLinked,
                child_created: false,
                error_message: null
            };
        }
    );
}

function latchSplitRequired(handoff: RepairHandoff, manifestPath: string): ReturnType<typeof materializeSplitRequiredLatch> {
    const { repoRoot, proposal } = handoff;
    return materializeSplitRequiredLatch({
        repoRoot,
        eventsRoot: joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events')),
        reviewsRoot: handoff.reviewsRoot,
        taskId: handoff.taskId,
        guardKind: 'full_suite_repair',
        guardReason: `Task-test blocker requires linked repair scope. ${proposal.rationale}`,
        rawGuardSummary: proposal.rationale,
        preflightPath: handoff.preflightPath,
        guardDetails: {
            repair_child_task_ids: handoff.childTaskIds,
            repair_child_scopes: handoff.childScopes,
            full_suite_artifact_path: normalizePath(handoff.fullSuiteArtifactPath),
            wip_manifest_path: normalizePath(manifestPath)
        }
    });
}

/** The parent WIP is already suspended: bind its first copy to the current repair children. */
function relinkKeptWip(handoff: RepairHandoff, { keptManifest, location }: KeptRepairWip): void {
    const manifest: RepairWipManifest = {
        ...keptManifest,
        child_task_ids: handoff.childTaskIds,
        child_scopes: handoff.childScopes,
        preflight_path: normalizePath(handoff.preflightPath),
        preflight_sha256: fileSha256(handoff.preflightPath) || ''
    };
    writeFileAtomically(location.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function suspendWipUnderQueueLock(handoff: RepairHandoff, transaction: RepairTransaction): void {
    const { repoRoot } = handoff;
    const { wip } = transaction;
    const suspensionResult = withTaskQueueStatusSyncLock<{
        outcome: 'suspended' | 'decomposition_changed' | 'lock_failed';
        error_message: string | null;
    }>(
        path.join(repoRoot, TASK_QUEUE_FILENAME),
        (message) => ({
            outcome: 'lock_failed',
            error_message: message
        }),
        () => {
            if (!isRepairDecompositionCurrent(handoff)) {
                return {
                    outcome: 'decomposition_changed',
                    error_message: 'Validated repair decomposition changed before WIP suspension.'
                };
            }
            if ('keptManifest' in wip) {
                relinkKeptWip(handoff, wip);
                return { outcome: 'suspended', error_message: null };
            }
            wip.capture = verifyPreparedWipCapture(repoRoot, wip.capture);
            const finalWorkspaceViolations = validateWorkspaceMatchesPreparedCapture(repoRoot, wip.trackedChanges, wip.capture);
            if (finalWorkspaceViolations.length > 0) {
                throw new Error(`WIP changed before suspension: ${finalWorkspaceViolations.join(' ')}`);
            }

            transaction.suspensionStarted = true;
            suspendPreparedWip(repoRoot, wip.trackedChanges, wip.capture);
            const suspensionViolations = validatePreparedWipSuspended(repoRoot, wip.capture);
            if (suspensionViolations.length > 0) {
                throw new Error(suspensionViolations.join(' '));
            }
            return {
                outcome: 'suspended',
                error_message: null
            };
        }
    );
    if (suspensionResult.outcome !== 'suspended') {
        throw new Error(
            `Atomic repair WIP suspension failed: ${suspensionResult.outcome}`
            + `${suspensionResult.error_message ? ` (${suspensionResult.error_message})` : ''}.`
        );
    }
}

function publishMaterializedHandoff(
    handoff: RepairHandoff,
    wip: RepairTransaction['wip'],
    queueResult: TaskQueueRowsMaterializationResult,
    latchResult: ReturnType<typeof materializeSplitRequiredLatch>
): FullSuiteRepairTaskMaterializationResult {
    const { repoRoot, taskId, artifactPath, childTaskIds, childScopes } = handoff;
    const wipManifestPath = normalizePath(wip.location.manifestPath);
    const violations: string[] = [];
    const materializationArtifact = {
        schema_version: REPAIR_ARTIFACT_SCHEMA_VERSION,
        status: 'MATERIALIZED',
        task_id: taskId,
        child_task_ids: childTaskIds,
        child_scopes: childScopes,
        created_at_utc: nowIso(),
        proposal: handoff.proposal,
        preflight_path: normalizePath(handoff.preflightPath),
        preflight_sha256: fileSha256(handoff.preflightPath),
        full_suite_artifact_path: normalizePath(handoff.fullSuiteArtifactPath),
        full_suite_artifact_sha256: fileSha256(handoff.fullSuiteArtifactPath),
        wip_manifest_path: wipManifestPath,
        wip_manifest_sha256: 'keptManifest' in wip
            ? fileSha256(wip.location.manifestPath)
            : createHash('sha256').update(wip.capture.manifestSnapshot.content).digest('hex'),
        split_required_artifact_path: latchResult.artifact_path,
        split_required_artifact_sha256: latchResult.artifact_sha256,
        task_queue: queueResult,
        violations
    };
    writeJson(artifactPath, materializationArtifact);
    appendMandatoryTaskEvent(
        joinOrchestratorPath(repoRoot, ''),
        taskId,
        'FULL_SUITE_REPAIR_TASK_MATERIALIZED',
        'BLOCKED',
        'Task-test repair handoff materialized and parent WIP suspended.',
        {
            artifact_path: normalizePath(artifactPath),
            artifact_sha256: sha256Text(`${JSON.stringify(materializationArtifact, null, 2)}\n`),
            child_task_ids: childTaskIds,
            child_scopes: childScopes,
            wip_manifest_path: wipManifestPath,
            split_required_artifact_path: latchResult.artifact_path,
            violations
        },
        { actor: 'orchestrator' }
    );

    return {
        status: 'MATERIALIZED',
        task_id: taskId,
        child_task_id: null,
        child_task_ids: childTaskIds,
        artifact_path: normalizePath(artifactPath),
        wip_manifest_path: wipManifestPath,
        split_required_artifact_path: latchResult.artifact_path,
        violations,
        output_lines: formatFullSuiteRepairOutput({
            repoRoot,
            taskId,
            status: 'MATERIALIZED',
            action: 'Continue parent routing through the repair children.',
            reason: 'Task-test repair handoff materialized and parent WIP suspended.',
            detailsPath: artifactPath,
            detailsHint: 'Parent routing should continue via the repair children.',
            legacyLines: [
                'FULL_SUITE_REPAIR_TASK_MATERIALIZED',
                `TaskId: ${taskId}`,
                `ChildTaskIds: ${childTaskIds.join(', ')}`,
                `ArtifactPath: ${normalizePath(artifactPath)}`,
                `WipManifestPath: ${wipManifestPath}`,
                `SplitRequiredArtifactPath: ${latchResult.artifact_path}`,
                `NextStep: run ${buildNextStepCommand(repoRoot, taskId) || 'next-step'}; parent routing should continue via the repair children.`
            ]
        })
    };
}

export function commitRepairHandoff(handoff: RepairHandoff, transaction: RepairTransaction): FullSuiteRepairTaskMaterializationResult {
    const { manifestPath } = transaction.wip.location;
    const queueResult = transaction.queueResult = materializeTaskQueueRows(handoff, manifestPath);
    if (queueResult.outcome === 'task_file_missing'
        || queueResult.outcome === 'task_not_found'
        || queueResult.outcome === 'decomposition_changed'
        || queueResult.outcome === 'write_failed') {
        throw new Error(
            `TASK.md repair handoff materialization failed: ${queueResult.outcome}`
            + `${queueResult.error_message ? ` (${queueResult.error_message})` : ''}.`
        );
    }

    const latchResult = transaction.latchResult = latchSplitRequired(handoff, manifestPath);
    if (latchResult.status_sync.outcome === 'task_file_missing'
        || latchResult.status_sync.outcome === 'task_not_found'
        || latchResult.status_sync.outcome === 'write_failed') {
        throw new Error(
            `Split-required latch failed: ${latchResult.status_sync.outcome}`
            + `${latchResult.status_sync.error_message ? ` (${latchResult.status_sync.error_message})` : ''}.`
        );
    }
    suspendWipUnderQueueLock(handoff, transaction);
    return publishMaterializedHandoff(handoff, transaction.wip, queueResult, latchResult);
}
