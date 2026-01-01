import * as path from 'node:path';
import { resolveBundleNameForTarget } from '../../core/constants';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { resolveTaskResetAvailability } from '../../core/task-reset-availability';
import { isGardaSelfGuardDenyAgentEntryForBundle } from '../../core/workflow-config';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import {
    computePreflightCauseWitness,
    hasProtectedPreflightRecoverySignal,
    PREFLIGHT_CAUSE_WITNESS_FIELD
} from '../preflight/preflight-cause-witness';
import { formatInstalledBundleMaintenanceGuidance } from '../protected-control-plane/installed-bundle-guard';
import {
    evaluateProtectedControlPlaneManifest,
    isOrchestratorSourceCheckout
} from '../protected-control-plane/protected-control-plane';
import { readCurrentGitWorkspaceSnapshot } from '../scope/docs-only-delta-readiness';
import { getCurrentWorkflowConfigChanges } from '../workflow-config/workflow-config-work-changes';
import {
    normalizeWorkflowConfigFileHashes,
    taskMetadataAllowsWorkflowConfigWork
} from '../workflow-config/workflow-config-work-paths';
import {
    deriveProtectedDirtyWorkspaceScope,
    normalizeDirtyWorkspaceBaseline
} from '../workspace/dirty-worktree-protection';
import { detectTaskBaselineDrift } from '../workspace/task-baseline-drift';
import { buildDirtyBaselineRecovery } from './next-step-dirty-baseline-recovery';
import {
    readFailedClassification,
    type FailedClassification,
    type FailedGateRecovery
} from './next-step-failed-classification';
import {
    formatPathList,
    parseWorkflowConfigFilesFromError,
    readReportedAuthorizedScope
} from './next-step-failed-preflight-scope';
import {
    buildOrchestratorWorkRestartCommand,
    getTaskModePlannedChangedFiles,
    resolveAuthenticatedSplitCheckpointCommandScope
} from './next-step-lifecycle-command-builders';
import {
    filterProtectedRestartScopeGeneratedRuntimeArtifacts,
    readCurrentProtectedScopeBeforePreflight
} from './next-step-protected-scope';
import { lacksWorkflowConfigWork, needsProtectedTaskModeRestart } from './next-step-protected-scope-restart-route';
import { collectImmutableTimelineEvents, getTimelineEventDetailString } from './next-step-timeline-readers';

/** The task whose task mode a protected recovery enters again. */
interface TaskModeReentry {
    repoRoot: string;
    cliPrefix: string;
    taskId: string;
    taskMode: Record<string, unknown>;
    defaultExecutionProvider: string | null | undefined;
}

/**
 * Live re-evaluation of a protected classification failure. The cause is gone only when, with the inputs
 * classify-change itself uses, the workflow-config files match the task-mode baseline again, the protected manifest
 * matches (or none exists) and no protected path is in the current scope. A resolved cause approves nothing: the
 * caller only re-offers classify-change, which runs all of its checks again.
 */
export function isProtectedPreflightFailureResolved(
    repoRoot: string,
    taskMode: Record<string, unknown>,
    readWorkspaceSnapshot: () => ReturnType<typeof readCurrentGitWorkspaceSnapshot> = () => readCurrentGitWorkspaceSnapshot(repoRoot, true)
): boolean {
    const baseline = normalizeWorkflowConfigFileHashes(taskMode.workflow_config_file_hashes);
    if (!baseline || Object.keys(baseline).length === 0) {
        return false;
    }
    // An unreadable Git workspace proves nothing: the scope reader would treat it as "no changed files".
    const snapshot = readWorkspaceSnapshot();
    if (!snapshot) {
        return false;
    }
    const workflowConfigChanges = getCurrentWorkflowConfigChanges(repoRoot, baseline, { allowProtectedManifestFallback: false });
    if (workflowConfigChanges.scan_error || workflowConfigChanges.changed_files.length > 0) {
        return false;
    }
    const manifestStatus = evaluateProtectedControlPlaneManifest(repoRoot, null, true).status;
    if (manifestStatus !== 'MATCH' && manifestStatus !== 'MISSING') {
        return false;
    }
    return readCurrentProtectedScopeBeforePreflight(repoRoot, snapshot, () => snapshot, taskMode) === null;
}

/**
 * The failed classification is re-offered once per observed resolution. A protected PREFLIGHT_FAILED earlier in this
 * task-mode epoch means a retry already failed: a further re-offer needs a new resolution, that is, a content change of
 * the inputs the live re-evaluation reads since the latest failure recorded their witness (the operator's rollback, or a
 * manifest refresh). A retry that failed while the cause was still present therefore does not block the re-offer after
 * the rollback, but a retry that failed after the cause was observed gone (the content unchanged since) does, so an
 * endless retry loop stops. A missing recorded witness or an unreadable current one counts as unchanged (fail closed).
 */
export function isResolvedRetryExhausted(
    events: readonly TimelineEventEntry[],
    latestFailure: TimelineEventEntry,
    taskModeSequence: number,
    readCurrentCauseWitness: () => string | null
): boolean {
    const earlier = events.some((entry) => {
        if (entry.event_type !== 'PREFLIGHT_FAILED' || entry.sequence >= latestFailure.sequence || entry.sequence < taskModeSequence) {
            return false;
        }
        return hasProtectedPreflightRecoverySignal(getTimelineEventDetailString(entry, 'error'));
    });
    if (!earlier) {
        return false;
    }
    const recorded = getTimelineEventDetailString(latestFailure, PREFLIGHT_CAUSE_WITNESS_FIELD).trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/u.test(recorded)) {
        return true;
    }
    const current = readCurrentCauseWitness();
    return current === null || current === recorded;
}

export function readFailedGateRecovery(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    cliPrefix: string,
    taskMode: Record<string, unknown> | null,
    taskModePath: string | null,
    preflightCommandPath: string,
    taskEntry: TaskQueueEntry | null = null,
    rulePackCommandPath?: string | null,
    defaultExecutionProvider?: string | null
): FailedGateRecovery | null {
    if (!taskMode) {
        return null;
    }
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const failure = readFailedClassification(timelinePath);
    if (!failure) {
        return null;
    }
    const reentry: TaskModeReentry = { repoRoot, cliPrefix, taskId, taskMode, defaultExecutionProvider };
    if (failure.hasProtectedBaselineDrift) {
        return buildProtectedBaselineDriftRecovery(reentry, failure);
    }
    if (failure.hasDirtyBaseline && !failure.needsOrchestratorWork && !failure.needsWorkflowConfigWork) {
        return resolveProtectedScopeBesideDirtyBaseline(reentry, failure)
            ?? buildDirtyBaselineRecovery(
                { repoRoot, taskId, cliPrefix, taskMode, taskModePath, preflightCommandPath, rulePackCommandPath },
                failure,
                taskEntry
            );
    }
    const protectedChange = `protected ${failure.needsWorkflowConfigWork ? 'workflow-config' : 'control-plane'}`;
    // The route-ordered witnesses keep one event per type: the retry bound reads the complete timeline.
    if (!isResolvedRetryExhausted(collectImmutableTimelineEvents(timelinePath, []), failure.event,
            failure.taskModeSequence, () => computePreflightCauseWitness(repoRoot))
        && isProtectedPreflightFailureResolved(repoRoot, taskMode)) {
        return {
            nextGate: 'classify-change',
            title: 'Retry the failed classification: its recorded cause is resolved.',
            reason:
                `Latest PREFLIGHT_FAILED event (seq ${failure.event.sequence}) reported a ${protectedChange} change, `
                + 'but the current files no longer show it: the workflow-config files match the task-mode baseline, the protected manifest matches '
                + 'and no protected path is in the task scope. Rerun the failed classification; it repeats all of its checks.',
            resolvedFailure: true
        };
    }
    if (isGardaSelfGuardDenyAgentEntry(repoRoot)) {
        return buildSelfGuardMaintenance(reentry, 'Garda self-guard blocks agent-owned protected control-plane recovery.',
            `Latest PREFLIGHT_FAILED event (seq ${failure.event.sequence}) contains a ${protectedChange} recovery signal. `);
    }
    if (failure.needsWorkflowConfigWork && !taskMetadataAllowsWorkflowConfigWork(taskEntry)) {
        return buildUnownedWorkflowConfigRecovery(reentry, failure);
    }
    return buildProtectedReentryRecovery(reentry, failure);
}

/** The protected files that still differ from the entry baseline now, with the same comparison that classify-change makes. */
function readCurrentBaselineDrift({ repoRoot, taskId, taskMode }: TaskModeReentry): string[] {
    const baseline = normalizeDirtyWorkspaceBaseline(taskMode.dirty_workspace_baseline, repoRoot);
    return detectTaskBaselineDrift(repoRoot, taskId,
        deriveProtectedDirtyWorkspaceScope(repoRoot, baseline, getTaskModePlannedChangedFiles(taskMode))).changed_files;
}

function buildProtectedBaselineDriftRecovery(
    reentry: TaskModeReentry,
    { event }: FailedClassification
): FailedGateRecovery {
    const currentDrift = readCurrentBaselineDrift(reentry);
    if (currentDrift.length === 0) {
        return {
            nextGate: 'classify-change',
            title: 'Retry the failed classification: its recorded cause is resolved.',
            reason: `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) reported changed files outside this task, but none of them stops it now. `
                + 'Rerun the failed classification; it repeats all of its checks.',
            resolvedFailure: true
        };
    }
    const plannedChangedFiles = getTaskModePlannedChangedFiles(reentry.taskMode);
    if (plannedChangedFiles.length === 0) {
        return {
            nextGate: 'manual-scope-selection',
            title: 'Choose explicit scope before restarting task mode.',
            reason:
                `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) reports protected pre-existing baseline drift in ${formatPathList(currentDrift)}, ` +
                'but task-mode has no planned changed files. Do not restart from the full current workspace scope.'
        };
    }
    if (isGardaSelfGuardDenyAgentEntry(reentry.repoRoot)) {
        return buildSelfGuardMaintenance(reentry, 'Garda self-guard blocks agent-owned protected baseline recovery.',
            `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) reports protected pre-existing baseline drift in ${formatPathList(currentDrift)}. `);
    }
    return {
        nextGate: 'enter-task-mode',
        title: 'Restart task mode after protected baseline drift.',
        reason:
            `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) reports protected pre-existing baseline drift in ${formatPathList(currentDrift)}. ` +
            `Restart task mode with the existing planned scope ${formatPathList(plannedChangedFiles)} so baseline evidence is refreshed ` +
            'without including other dirty workspace files, after fresh operator approval.',
        label: 'Restart task mode with planned scope',
        command: buildReentryCommand(reentry, plannedChangedFiles, reentry.taskMode.workflow_config_work === true)
    };
}

/** A dirty baseline that also holds undeclared protected files re-enters task mode before any scoped classification. */
function resolveProtectedScopeBesideDirtyBaseline(
    reentry: TaskModeReentry,
    { event }: FailedClassification
): FailedGateRecovery | null {
    const { repoRoot, taskMode } = reentry;
    const currentProtectedScope = readCurrentProtectedScopeBeforePreflight(
        repoRoot,
        null,
        () => readCurrentGitWorkspaceSnapshot(repoRoot, true),
        taskMode
    );
    if (!currentProtectedScope || !needsProtectedTaskModeRestart(currentProtectedScope, taskMode)) {
        return null;
    }
    const workflowConfigRecovery = lacksWorkflowConfigWork(currentProtectedScope, taskMode);
    if (isGardaSelfGuardDenyAgentEntry(repoRoot)) {
        return buildSelfGuardMaintenance(reentry, 'Garda self-guard blocks agent-owned protected control-plane recovery.',
            `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) reports dirty pre-task files, ` +
            `but current protected control-plane scope is present: ${formatPathList(currentProtectedScope.protectedFiles)}. `);
    }
    return {
        nextGate: 'enter-task-mode',
        title: workflowConfigRecovery
            ? 'Recover failed classify-change as workflow-config work.'
            : 'Recover failed classify-change as orchestrator work.',
        reason:
            `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) reports dirty pre-task files, ` +
            `but current protected control-plane scope must be recovered first: ${formatPathList(currentProtectedScope.protectedFiles)}. ` +
            `Run the protected task-mode restart before any dirty-baseline classify-change recovery.`,
        label: workflowConfigRecovery
            ? 'Restart task mode with workflow-config work'
            : 'Restart task mode with orchestrator work',
        command: buildReentryCommand(reentry, currentProtectedScope.changedFiles, workflowConfigRecovery)
    };
}

/** The config changed under a task that does not own it: only a reset gives the task a fresh baseline. */
function buildUnownedWorkflowConfigRecovery(
    { repoRoot, cliPrefix, taskId }: TaskModeReentry,
    { event }: FailedClassification
): FailedGateRecovery {
    const taskResetAvailability = resolveTaskResetAvailability(repoRoot);
    if (!taskResetAvailability.enabled) {
        return {
            nextGate: 'operator-maintenance',
            title: 'Enable audited task reset for workflow-config baseline recovery.',
            reason:
                `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) requires a fresh task-mode baseline after an operator workflow-config update, ` +
                'but this task does not own workflow-config policy changes and audited task reset is unavailable.',
            label: 'Enable task reset',
            command: taskResetAvailability.remediationCommand
        };
    }
    return {
        nextGate: 'task-reset',
        decision: 'operator',
        title: 'Reset stale task mode after an operator workflow-config update.',
        reason:
            `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) requires a fresh task-mode baseline after an operator workflow-config update. ` +
            'This task does not own workflow-config policy changes, so upgrading it into --workflow-config-work would violate the task ownership contract. ' +
            'Ask the operator to reset the stale lifecycle evidence for rerun, then rerun next-step to enter task mode against the approved config baseline.',
        label: 'Preview task reset for fresh workflow-config baseline',
        command: `${cliPrefix} gate task-reset --task-id "${taskId}" --reopen --dry-run --repo-root "."`
    };
}

function buildProtectedReentryRecovery(
    reentry: TaskModeReentry,
    { event, errorText, needsWorkflowConfigWork }: FailedClassification
): FailedGateRecovery {
    const { repoRoot, taskId } = reentry;
    const splitCheckpointScope = resolveAuthenticatedSplitCheckpointCommandScope(repoRoot, taskId);
    if (splitCheckpointScope?.violation) {
        return {
            nextGate: 'manual-scope-selection',
            title: 'Choose protected recovery scope after split-checkpoint authentication failed.',
            reason:
                `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) contains a protected recovery signal, ` +
                `but the split-checkpoint task scope is not authenticated: ${splitCheckpointScope.violation} ` +
                'Do not recover with the full current workspace scope.'
        };
    }
    const reportedAuthorizedScope = splitCheckpointScope ? [] : readReportedAuthorizedScope(repoRoot, taskId, event, errorText);
    const currentChangedFiles = splitCheckpointScope
        ? splitCheckpointScope.changedFiles
        : reportedAuthorizedScope.length > 0
            ? reportedAuthorizedScope
            : readWorkspaceReentryScope(repoRoot, needsWorkflowConfigWork ? parseWorkflowConfigFilesFromError(errorText) : []);

    return {
        nextGate: 'enter-task-mode',
        title: needsWorkflowConfigWork
            ? 'Recover failed classify-change as workflow-config work.'
            : 'Recover failed classify-change as orchestrator work.',
        reason:
            `Latest PREFLIGHT_FAILED event (seq ${event.sequence}) contains a protected ${needsWorkflowConfigWork ? 'workflow-config' : 'control-plane'} recovery signal. ` +
            (reportedAuthorizedScope.length > 0
                ? 'Run the deterministic recovery command rebuilt from the authenticated failed-classification scope before reclassifying, after fresh operator approval for protected task-mode entry.'
                : 'Run the deterministic recovery command rebuilt from current task-mode and workspace state before reclassifying, after fresh operator approval for protected task-mode entry.'),
        label: needsWorkflowConfigWork
            ? 'Restart task mode with workflow-config work'
            : 'Restart task mode with orchestrator work',
        command: buildReentryCommand(reentry, currentChangedFiles, needsWorkflowConfigWork)
    };
}

function readWorkspaceReentryScope(repoRoot: string, reportedWorkflowConfigFiles: readonly string[]): string[] {
    const currentWorkspace = readCurrentGitWorkspaceSnapshot(repoRoot, true);
    return filterProtectedRestartScopeGeneratedRuntimeArtifacts(repoRoot, [
        ...(Array.isArray(currentWorkspace?.changed_files) ? currentWorkspace.changed_files : []),
        ...reportedWorkflowConfigFiles
    ]);
}

function buildReentryCommand(
    { repoRoot, cliPrefix, taskId, taskMode, defaultExecutionProvider }: TaskModeReentry,
    changedFiles: string[],
    workflowConfigWork: boolean
): string {
    return buildOrchestratorWorkRestartCommand(
        repoRoot, cliPrefix, taskId, taskMode, changedFiles, workflowConfigWork, defaultExecutionProvider
    );
}

function buildSelfGuardMaintenance(
    { cliPrefix, taskId }: TaskModeReentry,
    title: string,
    cause: string
): FailedGateRecovery {
    return {
        nextGate: 'operator-maintenance',
        title,
        reason: cause + formatInstalledBundleMaintenanceGuidance(cliPrefix, taskId),
        label: 'Inspect Garda installation',
        command: `${cliPrefix} doctor --target-root "."`
    };
}

function isGardaSelfGuardDenyAgentEntry(repoRoot: string): boolean {
    return isGardaSelfGuardDenyAgentEntryForBundle(
        isOrchestratorSourceCheckout(repoRoot),
        path.join(repoRoot, resolveBundleNameForTarget(repoRoot))
    );
}
