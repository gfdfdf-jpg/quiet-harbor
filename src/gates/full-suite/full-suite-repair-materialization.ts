import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { createHash } from 'node:crypto';
import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import {
    withFilesystemLock
} from '../../gate-runtime/timeline/task-events-locking';
import {
    safeReadJson
} from '../task-audit/task-audit-summary-collectors';
import {
    joinOrchestratorPath,
    normalizePath
} from '../shared/helpers';
import {
    validateRepairChildTaskId,
    validateTaskTableTextField
} from './full-suite-repair-contracts';
import {
    isRepairQualifiedFullSuiteArtifact,
    isBlockingOutOfScopeFullSuiteFailure,
    resolveFullSuiteRepairDecompositionState
} from './full-suite-repair-decomposition';
import type {
    FullSuiteRepairTaskMaterializationResult,
    MaterializeFullSuiteRepairTaskParams,
    RepairTaskProposalReadResult
} from './full-suite-repair-contracts';
import {
    ensureContainedDirectoryPath,
    removePreparedWipCapture
} from './full-suite-repair-capture';
import {
    snapshotRepairControlPlane,
    type RepairControlPlaneSnapshots
} from './full-suite-repair-control-plane';
import {
    assertPhysicalRepoContainment,
    resolveInputPathInsideRepo
} from './full-suite-repair-file-boundary';
import {
    commitRepairHandoff,
    type RepairHandoff,
    type RepairTransaction
} from './full-suite-repair-handoff-commit';
import { buildBlockedResult, buildExistingHandoffResult } from './full-suite-repair-handoff-results';
import { rollBackRepairHandoff } from './full-suite-repair-handoff-rollback';
import {
    isRestoredFullSuiteRepairParent,
    readFullSuiteRepairTaskMaterializationEvidence,
    resolveFullSuiteRepairTaskArtifactPath
} from './full-suite-repair-materialization-evidence';
import { prepareKeptRepairWip, prepareVerifiedRepairWip } from './full-suite-repair-wip-preparation';

export {
    isRestoredFullSuiteRepairParent,
    readFullSuiteRepairTaskMaterializationEvidence,
    resolveFullSuiteRepairTaskArtifactPath
} from './full-suite-repair-materialization-evidence';

function readRepairTaskProposal(fullSuiteArtifactPath: string, parentTaskId: string): RepairTaskProposalReadResult {
    const artifact = safeReadJson(fullSuiteArtifactPath);
    if (!isRepairQualifiedFullSuiteArtifact(artifact, parentTaskId)) {
        return {
            proposal: null,
            violations: [
                `Current task-test artifact is not a repair-qualified failed validation or exhausted timeout for ${parentTaskId}; `
                + 'expected matching task identity and a failed non-timeout run, or an exhausted blocking timeout '
                + 'with a structured repair_task_proposal.'
            ]
        };
    }
    const timeoutPolicy = isPlainRecord(artifact?.timeout_policy) ? artifact.timeout_policy : null;
    const proposal = isBlockingOutOfScopeFullSuiteFailure(artifact) || (artifact?.status === 'FAILED' && artifact.timed_out !== true) ? {
        suggested_task_id: `${parentTaskId}-F1`, title: 'Repair selected task test failures',
        area: 'workflow/full-suite-repair',
        rationale: 'Selected task validation must pass before DONE; a declared bounded repair child preserves parent WIP.'
    } : isPlainRecord(timeoutPolicy?.repair_task_proposal)
        ? timeoutPolicy.repair_task_proposal
        : null;
    if (!proposal) {
        return {
            proposal: null,
            violations: ['Current task-test artifact has no structured timeout repair_task_proposal.']
        };
    }
    const childTaskId = validateRepairChildTaskId(proposal.suggested_task_id, parentTaskId);
    const title = validateTaskTableTextField(proposal.title, 'title');
    const area = validateTaskTableTextField(proposal.area, 'area');
    const rationale = validateTaskTableTextField(proposal.rationale, 'rationale');
    const violations = [
        ...childTaskId.violations,
        ...title.violations,
        ...area.violations,
        ...rationale.violations
    ];
    if (violations.length > 0 || !childTaskId.value || !title.value || !area.value || !rationale.value) {
        return { proposal: null, violations };
    }
    return {
        proposal: {
            suggested_task_id: childTaskId.value,
            title: title.value,
            area: area.value,
            rationale: rationale.value
        },
        violations: []
    };
}

/** Publish the whole handoff, or roll the workspace and the control plane back to their snapshots. */
function runRepairHandoffTransaction(handoff: RepairHandoff, wip: RepairTransaction['wip']): FullSuiteRepairTaskMaterializationResult {
    const { repoRoot, taskId, artifactPath } = handoff;
    let snapshots: RepairControlPlaneSnapshots;
    try {
        snapshots = snapshotRepairControlPlane({
            repoRoot,
            taskPath: path.join(repoRoot, TASK_QUEUE_FILENAME),
            splitRequiredArtifactPath: path.join(handoff.reviewsRoot, `${taskId}-split-required.json`),
            materializationArtifactPath: artifactPath,
            keptWipManifestPath: 'keptManifest' in wip ? wip.location.manifestPath : null
        });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return buildBlockedResult({
            repoRoot,
            taskId,
            artifactPath,
            action: 'Resolve repair materialization snapshot blockers before retrying.',
            violations: [
                `repair materialization transaction snapshot failed: ${message}`,
                ...('keptManifest' in wip ? [] : removePreparedWipCapture(repoRoot, wip.location.captureRoot))
            ],
            childTaskIds: handoff.childTaskIds
        });
    }

    const transaction: RepairTransaction = { snapshots, wip, queueResult: null, latchResult: null, suspensionStarted: false };
    try {
        return commitRepairHandoff(handoff, transaction);
    } catch (error: unknown) {
        return rollBackRepairHandoff(handoff, transaction, error instanceof Error ? error.message : String(error));
    }
}

function materializeFullSuiteRepairTaskUnlocked(
    params: MaterializeFullSuiteRepairTaskParams
): FullSuiteRepairTaskMaterializationResult {
    const { taskId } = params;
    const repoRoot = path.resolve(params.repoRoot || '.');
    const reviewsRoot = params.reviewsRoot
        ? resolveInputPathInsideRepo(repoRoot, params.reviewsRoot, 'ReviewsRoot')
        : joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    const fullSuiteArtifactPath = params.fullSuiteArtifactPath
        ? resolveInputPathInsideRepo(repoRoot, params.fullSuiteArtifactPath, 'FullSuiteArtifactPath')
        : path.join(reviewsRoot, `${taskId}-full-suite-validation.json`);
    const preflightPath = resolveInputPathInsideRepo(repoRoot, params.preflightPath, 'PreflightPath');
    const artifactPath = resolveFullSuiteRepairTaskArtifactPath(reviewsRoot, taskId);
    const { proposal, violations: proposalViolations } = readRepairTaskProposal(fullSuiteArtifactPath, taskId);
    if (!proposal) {
        return buildBlockedResult({
            repoRoot,
            taskId,
            artifactPath,
            action: 'Fix task-test repair proposal evidence before retrying materialization.',
            violations: proposalViolations,
            detailsPath: fullSuiteArtifactPath
        });
    }
    const decomposition = resolveFullSuiteRepairDecompositionState(repoRoot, taskId, { requireChildScopes: true });
    const childTaskIds = decomposition.child_task_ids;
    const childScopes = decomposition.child_scopes;
    if (!decomposition.ready) {
        return buildBlockedResult({
            repoRoot,
            taskId,
            artifactPath,
            action: 'Declare one meaningful linked repair task with independent Repair scope paths (more only for independent repairs), without asking the operator, then run the printed command to suspend parent WIP.',
            violations: decomposition.violations,
            childTaskIds,
            detailsPath: fullSuiteArtifactPath
        });
    }
    const handoff: RepairHandoff = {
        repoRoot, taskId, reviewsRoot, preflightPath, fullSuiteArtifactPath, artifactPath, proposal, childTaskIds, childScopes
    };
    const evidenceSource = { repoRoot, reviewsRoot, taskId, fullSuiteArtifactPath, childTaskId: null };
    const currentEvidence = readFullSuiteRepairTaskMaterializationEvidence({ ...evidenceSource, childTaskIds });
    if (currentEvidence.materialized) {
        return buildExistingHandoffResult(currentEvidence, handoff);
    }
    // An earlier handoff to other children may still hold the parent WIP. A new copy would be empty and replace it.
    const earlierEvidence = readFullSuiteRepairTaskMaterializationEvidence(evidenceSource);
    const wipStillSuspended = earlierEvidence.materialized && !isRestoredFullSuiteRepairParent({
        ...evidenceSource,
        eventsRoot: joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events')),
        artifact: safeReadJson(fullSuiteArtifactPath)
    });
    if (wipStillSuspended && !earlierEvidence.scoped_handoff) {
        return buildExistingHandoffResult(earlierEvidence, handoff);
    }
    const { wip, violations: scopeViolations } = wipStillSuspended && earlierEvidence.wip_manifest_path
        ? prepareKeptRepairWip(handoff, earlierEvidence.wip_manifest_path)
        : prepareVerifiedRepairWip(handoff);
    if (!wip) {
        return buildBlockedResult({
            repoRoot,
            taskId,
            artifactPath,
            action: 'Resolve repair materialization scope blockers before retrying.',
            violations: scopeViolations,
            childTaskIds,
            legacyDetails: [
                `TaskId: ${taskId}`,
                `ChildTaskIds: ${childTaskIds.join(', ')}`,
                `ArtifactPath: ${normalizePath(artifactPath)}`
            ]
        });
    }
    return runRepairHandoffTransaction(handoff, wip);
}

export function materializeFullSuiteRepairTask(
    params: MaterializeFullSuiteRepairTaskParams
): FullSuiteRepairTaskMaterializationResult {
    const repoRoot = path.resolve(params.repoRoot || '.');
    let transactionStarted = false;
    let artifactPath = resolveFullSuiteRepairTaskArtifactPath(
        joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews')),
        params.taskId
    );
    try {
        const reviewsRoot = params.reviewsRoot
            ? resolveInputPathInsideRepo(repoRoot, params.reviewsRoot, 'ReviewsRoot')
            : joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
        artifactPath = resolveFullSuiteRepairTaskArtifactPath(reviewsRoot, params.taskId);
        const lockRoot = joinOrchestratorPath(
            repoRoot,
            path.join('runtime', 'locks', 'full-suite-repair-task')
        );
        ensureContainedDirectoryPath(repoRoot, lockRoot, 'task-test repair materialization lock root');
        const lockKey = createHash('sha256').update(String(params.taskId || '')).digest('hex').slice(0, 32);
        const lockPath = path.join(lockRoot, `${lockKey}.lock`);
        assertPhysicalRepoContainment(repoRoot, lockPath, 'task-test repair materialization lock path');
        return withFilesystemLock(lockPath, {
            ownerLabel: `full-suite-repair-task-materialization:${String(params.taskId || '').trim() || 'unknown'}`,
            timeoutMs: 5000
        }, () => {
            transactionStarted = true;
            return materializeFullSuiteRepairTaskUnlocked(params);
        }).result;
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const violation = transactionStarted
            ? `materialization execution failed unexpectedly: ${message}`
            : `materialization lock acquisition failed: ${message}`;
        return buildBlockedResult({
            repoRoot,
            taskId: params.taskId,
            artifactPath,
            action: transactionStarted
                ? 'Resolve the unexpected materialization failure before retrying.'
                : 'Resolve materialization lock failure before retrying.',
            violations: [violation],
            legacyDetails: [
                `TaskId: ${params.taskId}`,
                `ArtifactPath: ${normalizePath(artifactPath)}`
            ]
        });
    }
}
