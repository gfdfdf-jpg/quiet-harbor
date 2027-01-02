import * as fs from 'node:fs';
import * as path from 'node:path';
import { coherentScopeStageReceipt, writeProtectedCoherentScopeForAppend } from '../../../../core/auth/protected-coherent-scope';
import { writeFileAtomically } from '../../../../core/filesystem';
import { withTaskPlanMutationLock } from '../../../../core/task-plan-save';
import { withReviewArtifactJsonWriter, writeReviewArtifactJson } from '../../../../gate-runtime/review-artifacts';
import { appendMandatoryTaskEvent, assertValidTaskId, readTaskEventAppendState } from '../../../../gate-runtime/task-events';
import { withFilesystemLock } from '../../../../gate-runtime/task-events-locking';
import type { AppendTaskEventOptions } from '../../../../gate-runtime/timeline/task-events-io-types';
import { taskModeCopyPath } from '../../../../gates/task-mode/task-mode-copy';
import { withImplementationOwnershipLock } from '../../../../gates/workspace/active-implementation-ownership';
import { normalizeOptionalPath, removeArtifactIfExists } from '../../../gate-cli/gates-artifacts';
import { parseBooleanOption } from '../../../gate-cli/gates-parser';
import { getErrorMessage } from '../compile/gate-flow-helpers';
import type { PendingCoherentScope } from '../recovery/recovery-flow-pending-coherent-scope';
import { assertCoherentScopePublication, type CoherentScopeApproval } from './task-mode-coherent-scope-approval';
import { resolvePrePreflightSequenceLockPath } from './task-mode-diagnostics-commands';
import { publishProtectedAuthority, reserveSupportingDocuments, shareEnteredTask, startEnteredTask } from './task-mode-entry-effects';
import { prepareTaskModeEntry, type PreparedTaskModeEntry } from './task-mode-entry-preparation';
import { buildTaskModeEnteredDetails, formatTaskModeEntryOutput, prepareEntryMetrics } from './task-mode-entry-report';

export { TaskModePolicyEvidenceError, WORKFLOW_CONFIG_TASK_OWNERSHIP_PHRASE } from './task-mode-entry-protection';
export {
    runCommandTimeoutDiagnosticsCommand,
    runHandshakeDiagnosticsCommand,
    runShellSmokePreflightCommand,
    type CommandTimeoutDiagnosticsCommandOptions,
    type HandshakeDiagnosticsCommandOptions,
    type ShellSmokePreflightCommandOptions
} from './task-mode-diagnostics-commands';
export {
    runBindRulePackToPreflightCommand,
    runLoadRulePackCommand,
    runRecordNoOpCommand,
    runRecordStrictDecompositionDecisionCommand,
    type BindRulePackToPreflightCommandOptions,
    type LoadRulePackCommandOptions,
    type RecordNoOpCommandOptions,
    type RecordStrictDecompositionDecisionCommandOptions
} from './task-mode-record-commands';
export {
    runRecordReviewCycleContinuationCommand,
    runRecordReviewCycleSplitDecisionCommand,
    type RecordReviewCycleContinuationCommandOptions,
    type RecordReviewCycleSplitDecisionCommandOptions
} from './task-mode-review-cycle-commands';
export {
    runListSplitRequiredWipCommand,
    runRestoreSplitRequiredWipCommand,
    runRetireSplitRequiredWipCommand,
    type ListSplitRequiredWipCommandOptions,
    type RestoreSplitRequiredWipCommandOptions,
    type RetireSplitRequiredWipCommandOptions
} from './task-mode-split-required-wip-commands';

export interface EnterTaskModeCommandOptions {
    repoRoot?: string;
    taskId?: unknown;
    entryMode?: unknown;
    claimTodo?: boolean;
    requestedDepth?: unknown;
    effectiveDepth?: unknown;
    taskSummary?: unknown;
    startBanner?: unknown;
    plannedChangedFiles?: unknown;
    allowedActiveTasks?: unknown;
    orchestratorWork?: unknown;
    workflowConfigWork?: unknown;
    upgradeExistingTaskMode?: unknown;
    coherentScopeApproval?: CoherentScopeApproval | null;
    pendingCoherentScope?: PendingCoherentScope | null;
    assertReviewRestartApproval?: () => void;
    adoptChangedReviewPolicy?: unknown;
    operatorConfirmed?: unknown;
    operatorConfirmedAtUtc?: unknown;
    allowedDirtyWorkflowConfigFiles?: unknown;
    workflowConfigFileHashesOverride?: Record<string, string | null> | null;
    workflowConfigCompatibilityBaselineFilesOverride?: unknown;
    provider?: unknown;
    routedTo?: unknown;
    actor?: unknown;
    planPath?: string;
    artifactPath?: string;
    metricsPath?: string;
    emitMetrics?: unknown;
}

export interface EnterTaskModeResult {
    outputLines: string[];
    exitCode: number;
    startupReused: boolean;
}

export function runEnterTaskModeCommand(options: EnterTaskModeCommandOptions): EnterTaskModeResult {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const enter = () => withImplementationOwnershipLock(repoRoot, lock => withTaskPlanMutationLock(repoRoot, taskId, planLock => {
        const prepared = prepareTaskModeEntry(options, lock, planLock);
        if ('refused' in prepared) return prepared.refused;
        if (!options.coherentScopeApproval && !options.pendingCoherentScope && !options.assertReviewRestartApproval
            && reserveSupportingDocuments(prepared)) {
            return { startupReused: true, exitCode: 0, outputLines: ['Supporting documentation reserved. Continue the current task with next-step.'] };
        }
        return publishTaskModeEntry(prepared, options);
    }));
    return parseBooleanOption(options.upgradeExistingTaskMode, false)
        ? withFilesystemLock(resolvePrePreflightSequenceLockPath(repoRoot, taskId), {}, enter).result : enter();
}

interface CoherentScopeAdmission {
    approval: CoherentScopeApproval;
    pending: PendingCoherentScope;
    expectedPreviousState: ReturnType<typeof readTaskEventAppendState>;
}

function readCoherentScopeAdmission(entry: PreparedTaskModeEntry, options: EnterTaskModeCommandOptions): CoherentScopeAdmission | null {
    const { coherentScopeApproval: approval, pendingCoherentScope: pending } = options;
    if (!approval && !pending) return null;
    if (!approval || !pending) throw new Error('Coherent scope publication requires a complete protected admission.');
    const taskId = entry.artifact.task_id;
    const timelinePath = path.join(entry.orchestratorRoot, 'runtime/task-events', `${taskId}.jsonl`);
    const expectedPreviousState = readTaskEventAppendState(timelinePath, taskId);
    if (expectedPreviousState.last_event_sha256 !== approval.previous_timeline_head_sha256)
        throw new Error('Coherent scope approval no longer matches the current task timeline head.');
    return { approval, pending, expectedPreviousState };
}

/** Replace the predecessor artifact inside the event append, and put its bytes back when the append fails. */
function appendCoherentScopeEntry(
    entry: PreparedTaskModeEntry, options: EnterTaskModeCommandOptions, coherent: CoherentScopeAdmission,
    appendEntry: (appendOptions: AppendTaskEventOptions) => void
): void {
    const { repoRoot, artifactPath, admission, native } = entry;
    const { approval, pending, expectedPreviousState } = coherent;
    const taskId = entry.artifact.task_id;
    let predecessorBytes: Buffer | null = null;
    let replacedPredecessor = false;
    // Review history publication takes the artifact lock before the task-event lock as well.
    withReviewArtifactJsonWriter(artifactPath, write => {
        try {
            appendEntry({ expectedPreviousState, validateBeforeCanonicalAppend: event => {
                assertCoherentScopePublication({ repoRoot, taskId, taskModePath: artifactPath, previous: admission.previousTaskMode,
                    // The scope proof binds the intent replayed at classification, independently of the entry summary.
                    plannedFiles: admission.scope.plannedChangedFiles, taskSummary: pending.task_summary,
                    operatorConfirmed: options.operatorConfirmed, operatorConfirmedAtUtc: options.operatorConfirmedAtUtc,
                    approval });
                options.assertReviewRestartApproval?.();
                predecessorBytes = fs.readFileSync(artifactPath);
                const receipt = coherentScopeStageReceipt(event, artifactPath, native.sha256);
                writeProtectedCoherentScopeForAppend(repoRoot, { task_id: taskId, entry: receipt,
                    admission: { ...pending, approval }, classification: null, red: null, ended_by: null }, event, true);
                write(native.json, true);
                replacedPredecessor = true;
            } });
        } catch (error) {
            if (replacedPredecessor && predecessorBytes) writeFileAtomically(artifactPath, predecessorBytes);
            throw error;
        }
    });
}

function buildEntryApprovalDetails(entry: PreparedTaskModeEntry, options: EnterTaskModeCommandOptions): Record<string, unknown> {
    const { policy, native } = entry;
    const { approval, separateFiles } = entry.besideUnfinishedTasks ?? { approval: null, separateFiles: null };
    const claimedSince = entry.besideUnfinishedTasks?.claimedSince ?? {};
    const { coherentScopeApproval, pendingCoherentScope } = options;
    return {
        ...(policy.adoption ? { review_policy_adoption: policy.adoption } : {}),
        ...(coherentScopeApproval ? { coherent_scope_approval: coherentScopeApproval } : {}),
        ...(coherentScopeApproval && entry.reusableStartup
            && entry.admission.previousTaskMode.evidence_hash === coherentScopeApproval.previous_task_mode_sha256
            ? { scope_upgrade_from_sha256: coherentScopeApproval.previous_task_mode_sha256 } : {}),
        ...(pendingCoherentScope ? { pending_coherent_scope: {
            request_sha256: pendingCoherentScope.request_sha256, admitted_task_mode_sha256: native.sha256
        } } : {}),
        ...(policy.recoveryValidationCarry ? { review_policy_validation_carry: policy.recoveryValidationCarry } : {}),
        active_task_approval: approval ? { ...approval, task_mode_sha256: native.sha256 } : null,
        ...(separateFiles ? { unfinished_tasks_alongside: { ...separateFiles, task_mode_sha256: native.sha256 } } : {}),
        ...(Object.keys(claimedSince).length > 0 ? { claimed_since: claimedSince } : {})
    };
}

/** Keep the bytes the entry event will name. The entry stands without them; only its automatic restore is lost. */
function keepEntryCopy({ repoRoot, artifactPath, artifact, native }: PreparedTaskModeEntry): string | null {
    const copyPath = native.sha256 ? taskModeCopyPath(repoRoot, artifact.task_id, artifactPath, native.sha256) : null;
    if (!copyPath) return null;
    try {
        writeReviewArtifactJson(copyPath, native.json, { compact: true });
    } catch (error: unknown) {
        console.warn(`Warning: no copy of the task-mode artifact could be kept. ${getErrorMessage(error)} `
            + `If '${normalizeOptionalPath(artifactPath)}' is lost or changed later, the task needs an operator reset.`);
    }
    return copyPath;
}

/**
 * Publish the artifact together with its TASK_MODE_ENTERED event. Without the event neither it nor its copy remains.
 * Returns the path of that copy, or null when the artifact has none.
 */
function publishEntryEvidence(entry: PreparedTaskModeEntry, options: EnterTaskModeCommandOptions): string | null {
    const { repoRoot, orchestratorRoot, artifactPath, artifact, native } = entry;
    const coherent = readCoherentScopeAdmission(entry, options);
    if (!coherent) writeReviewArtifactJson(artifactPath, native.json, { compact: true });
    const writeMetrics = prepareEntryMetrics(repoRoot, artifact, artifactPath, options);
    if (!coherent) writeMetrics();

    let copyPath: string | null = null;
    try {
        // Kept before the event: once the event records the digest, the bytes it names can be restored.
        copyPath = keepEntryCopy(entry);
        const appendEntry = (appendOptions?: AppendTaskEventOptions) => appendMandatoryTaskEvent(
            orchestratorRoot,
            artifact.task_id,
            'TASK_MODE_ENTERED',
            'PASS',
            artifact.plan
                ? `Task mode entered via ${artifact.entry_mode} (plan-guided).`
                : `Task mode entered via ${artifact.entry_mode}.`,
            {
                artifact_path: normalizeOptionalPath(artifactPath),
                artifact_sha256: native.sha256,
                ...buildEntryApprovalDetails(entry, options),
                ...buildTaskModeEnteredDetails(artifact, {
                    plannedSourceVisibilitySha256: entry.visibleFilesSha256,
                    planHasRequiredValidationCommands: entry.admission.planSelection.plan?.has_required_validation_commands
                })
            },
            appendOptions
        );
        if (coherent) appendCoherentScopeEntry(entry, options, coherent, appendEntry);
        else appendEntry();
    } catch (error: unknown) {
        if (!coherent) removeArtifactIfExists(artifactPath);
        removeArtifactIfExists(copyPath);
        throw new Error(
            `enter-task-mode failed because mandatory lifecycle event 'TASK_MODE_ENTERED' could not be appended. ${getErrorMessage(error)}`
        );
    }
    if (coherent) writeMetrics();
    return copyPath;
}

/** Write a prepared entry: its evidence first, then everything that depends on that evidence. */
function publishTaskModeEntry(entry: PreparedTaskModeEntry, options: EnterTaskModeCommandOptions): EnterTaskModeResult {
    const copyPath = publishEntryEvidence(entry, options);
    startEnteredTask(entry);
    publishProtectedAuthority(entry, options, copyPath);
    const startupReused = shareEnteredTask(entry);
    return { startupReused, outputLines: formatTaskModeEntryOutput(entry, startupReused), exitCode: 0 };
}
