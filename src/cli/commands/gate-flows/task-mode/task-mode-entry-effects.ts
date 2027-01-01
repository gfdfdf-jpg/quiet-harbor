import { publishProtectedTaskContinuation } from '../../../../core/auth/protected-task-continuation';
import { publishWorkspacePlannedFiles } from '../../../../core/workspace-planned-files';
import {
    emitPlanCreatedEvent,
    emitLifecycleEvent,
    emitProviderRoutingEvent,
    emitStatusChangedEvent
} from '../../../../gate-runtime/lifecycle-events';
import { appendMandatoryTaskEvent, readTaskEventAppendState } from '../../../../gate-runtime/task-events';
import { getClassificationConfig, isSafeOrdinaryDocumentationPath } from '../../../../gates/preflight/classify-change';
import { readCurrentRun, readTaskFileClaims } from '../../../../gates/workspace/task-file-claims';
import { joinOrchestratorPath } from '../../../../gates/shared/helpers';
import { isPlainRecord } from '../../../../core/records';
import { removeArtifactIfExists } from '../../../gate-cli/gates-artifacts';
import { getErrorMessage } from '../compile/gate-flow-helpers';
import { readTaskQueueStatus, syncTaskQueueStatusDetailed } from '../task/task-queue-sync';
import type { PreparedTaskModeEntry } from './task-mode-entry-preparation';
import { buildEntryPlanCreatedDetails } from './task-mode-entry-report';
import { publishReusableStartupRules } from './task-mode-startup-reuse';

/** Entry admission already checked conflicts under the ownership lock. Keep the authenticated
 * task entry and its checks intact: this claim only reserves future documentation paths. */
export function reserveSupportingDocuments(entry: PreparedTaskModeEntry): boolean {
    const { repoRoot, orchestratorRoot, artifact, admission, reusableStartup } = entry;
    if (!reusableStartup || artifact.orchestrator_work || artifact.workflow_config_work || entry.protectedContinuation) return false;
    const id = artifact.task_id;
    const expectedPreviousState = readTaskEventAppendState(joinOrchestratorPath(repoRoot, `runtime/task-events/${id}.jsonl`), id);
    const run = readCurrentRun(repoRoot, id);
    if (run.ended || !run.authentic || !isPlainRecord(run.classification?.details) || run.classification.details.code_changed !== true) return false;
    const scope = readTaskFileClaims(repoRoot, id, run);
    if (!scope.taskModeSha256 || scope.taskModeSha256 !== admission.previousTaskMode.evidence_hash) return false;
    const config = getClassificationConfig(repoRoot);
    const ordinary = (file: string) => isSafeOrdinaryDocumentationPath(file, config);
    const requested = new Set([...scope.planned, ...artifact.planned_changed_files]);
    if (scope.claims.some(c => c.wide || !c.proven || (!requested.has(c.path) && !ordinary(c.path)))) return false;
    // Keep the original claims for code. A document covered only by doc-impact still needs a durable reservation.
    const existing = new Set(scope.claims.filter(c => c.kind === 'declared' || !ordinary(c.path)).map(c => c.path));
    const planned = artifact.planned_changed_files.filter(file => !existing.has(file));
    if (!planned.length) return !!run.reservedPlan?.size;
    if (!planned.every(ordinary)) return false;
    const since = Object.fromEntries(scope.claims.filter(c => planned.includes(c.path)).map(c => [c.path, c.since]));
    appendMandatoryTaskEvent(orchestratorRoot, id, 'SUPPORTING_DOCS_RESERVED', 'PASS',
        'Reserved supporting documents in the current task.', {
            task_mode_sha256: scope.taskModeSha256, planned_changed_files: planned, claimed_since: since
        },
        { expectedPreviousState });
    return true;
}

/** Record the started plan and move the queue row, as soon as the entry evidence exists. */
export function startEnteredTask({ repoRoot, orchestratorRoot, artifactPath, artifact }: PreparedTaskModeEntry): void {
    emitPlanCreatedEvent(orchestratorRoot, artifact.task_id, buildEntryPlanCreatedDetails(artifact, artifactPath));
    const previousStatus = readTaskQueueStatus(repoRoot, artifact.task_id);
    if (previousStatus && previousStatus !== 'IN_PROGRESS') {
        emitStatusChangedEvent(orchestratorRoot, artifact.task_id, previousStatus, 'IN_PROGRESS');
        const { outcome, error_message: error } = syncTaskQueueStatusDetailed(repoRoot, artifact.task_id, 'IN_PROGRESS');
        // next-step writes the status later, but only with this proof that nobody else chose the old one.
        if (outcome === 'write_failed') emitLifecycleEvent(orchestratorRoot, artifact.task_id, 'STATUS_CHANGE_NOT_WRITTEN', 'FAIL',
            'TASK.md could not be written.', { previous_status: previousStatus, new_status: 'IN_PROGRESS', error });
    }
}

/** Publish the authority of protected work. When that fails, neither the entry nor its copy remains. */
export function publishProtectedAuthority(
    entry: PreparedTaskModeEntry,
    confirmation: { operatorConfirmed?: unknown; operatorConfirmedAtUtc?: unknown },
    copyPath: string | null
): void {
    const { repoRoot, orchestratorRoot, artifactPath, artifact } = entry;
    try {
        if (artifact.orchestrator_work || artifact.workflow_config_work) publishProtectedTaskContinuation({ repoRoot,
            taskId: artifact.task_id, artifactPath,
            currentConfigHashes: entry.admission.workflowConfigFileHashes, expectedArtifact: JSON.parse(entry.native.serialized),
            operatorConfirmed: confirmation.operatorConfirmed, operatorConfirmedAtUtc: confirmation.operatorConfirmedAtUtc,
            previous: entry.protectedContinuation });
    } catch (error) {
        removeArtifactIfExists(artifactPath);
        // An invalidated entry must not come back from its copy.
        removeArtifactIfExists(copyPath);
        appendMandatoryTaskEvent(orchestratorRoot, artifact.task_id, 'TASK_MODE_ENTRY_FAILED', 'FAIL',
            'Protected authority publication failed; task-mode artifact was invalidated.', { reason: getErrorMessage(error) });
        throw error;
    }
}

/** Hand the entry to later gates, once any protected authority is published. Returns whether the startup rules were reused. */
export function shareEnteredTask(entry: PreparedTaskModeEntry): boolean {
    const { repoRoot, orchestratorRoot, artifactPath, artifact, native } = entry;
    publishWorkspacePlannedFiles(repoRoot, artifact.task_id, entry.visibleFiles, artifact.plan?.plan_sha256, native.sha256 ?? '');
    const startupReused = publishReusableStartupRules(repoRoot, artifact.task_id, artifactPath, entry.reusableStartup);
    const { provider, routedTo } = entry.admission.routingDecision;
    if (provider && routedTo) emitProviderRoutingEvent(orchestratorRoot, artifact.task_id, provider, routedTo, 'task_mode_entry');
    return startupReused;
}
