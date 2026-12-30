import * as path from 'node:path';
import { assertProtectedTaskEntryStoreWritable, type ProtectedTaskContinuation } from '../../../../core/auth/protected-task-continuation';
import { serializeRedactedJson } from '../../../../core/redaction';
import { prepareNativeTaskEntryJson } from '../../../../core/task-entry-json';
import { workspacePlannedFilesDigest } from '../../../../core/workspace-planned-files';
import { assertValidTaskId } from '../../../../gate-runtime/task-events';
import type { LockHandle } from '../../../../gate-runtime/task-events-locking';
import { stringSha256 } from '../../../../gates/shared/helpers';
import {
    buildTaskModeArtifact,
    parseTaskModeDepth,
    readOptionalMarkdownWorkingPlan,
    resolveTaskModeArtifactPath
} from '../../../../gates/task-mode/task-mode';
import type { BuildTaskModeArtifactOptions, TaskModeArtifact } from '../../../../gates/task-mode/task-mode-contracts';
import { getWorkflowConfigPreTaskBaselineState } from '../../../../gates/workflow-config/workflow-config-work';
import { resolveActiveTaskEntryApproval, type UnfinishedTasksEntry } from '../../../../gates/workspace/active-implementation-ownership';
import { captureDirtyWorkspaceBaseline, type DirtyWorkspaceBaseline } from '../../../../gates/workspace/dirty-worktree-protection';
import { parseBooleanOption } from '../../../gate-cli/gates-parser';
import { resolveOrchestratorRoot } from '../compile/gate-flow-helpers';
import { admitTaskModeEntry, type TaskModeEntryAdmission } from './task-mode-entry-admission';
import { readTaskModeEntryPolicy, resolveTaskModeEntryProfile, type TaskModeEntryPolicy } from './task-mode-entry-policy';
import { authorizeTaskModeEntry } from './task-mode-entry-protection';
import { resolvePlannedFilesFromPlan } from './task-mode-entry-scope';
import { resolveTaskModeStartBanner } from './task-mode-entry-start-banner';
import type { EnterTaskModeCommandOptions, EnterTaskModeResult } from './task-mode-flow';
import { buildTaskModeRoutingFields } from './task-mode-runtime-identity';
import { readReusableStartupRules, type ReusableStartupRules } from './task-mode-startup-reuse';

/** The artifact as it is stored. The entry event and the protected receipts bind these exact bytes. */
export interface NativeTaskEntry {
    json: TaskModeArtifact;
    serialized: string;
    sha256: string | null;
}

/** An entry that passed every check and has not been published yet. */
export interface PreparedTaskModeEntry {
    repoRoot: string;
    orchestratorRoot: string;
    artifactPath: string;
    artifact: TaskModeArtifact;
    native: NativeTaskEntry;
    /** Planned and plan scope files that stay visible to later gates before they are tracked. */
    visibleFiles: string[];
    visibleFilesSha256: string;
    admission: TaskModeEntryAdmission;
    policy: TaskModeEntryPolicy;
    /** Null when no other task is unfinished in this worktree. */
    besideUnfinishedTasks: UnfinishedTasksEntry | null;
    protectedContinuation: ProtectedTaskContinuation | null;
    /** The workspace as this entry found it, before any baseline inherited from an earlier entry. */
    workspace: DirtyWorkspaceBaseline;
    reusableStartup: ReusableStartupRules | null;
}

/** An explicit depth wins over the profile's, which wins over the legacy default. */
function resolveEntryDepth(
    options: EnterTaskModeCommandOptions, profileDepth: number | null
): Pick<BuildTaskModeArtifactOptions, 'requestedDepth' | 'effectiveDepth' | 'requestedDepthSource' | 'effectiveDepthSource'> {
    const requestedDepth = parseTaskModeDepth(options.requestedDepth, 'RequestedDepth', profileDepth ?? 2);
    const isExplicit = (value: unknown): boolean => String(value || '').trim() !== '';
    return {
        requestedDepth,
        effectiveDepth: parseTaskModeDepth(options.effectiveDepth, 'EffectiveDepth', requestedDepth),
        requestedDepthSource: isExplicit(options.requestedDepth)
            ? 'explicit'
            : profileDepth === null ? 'legacy_default' : 'profile_default',
        effectiveDepthSource: isExplicit(options.effectiveDepth) ? 'explicit' : 'requested_depth'
    };
}

/** Run every check of an entry and build its artifact. Publishes no task evidence. */
export function prepareTaskModeEntry(
    options: EnterTaskModeCommandOptions,
    ownershipLock: LockHandle,
    taskPlanLock: LockHandle
): PreparedTaskModeEntry | { refused: EnterTaskModeResult } {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const artifactPath = resolveTaskModeArtifactPath(repoRoot, taskId, String(options.artifactPath || ''));
    const admitted = admitTaskModeEntry({ repoRoot, taskId, artifactPath, options });
    if ('refused' in admitted) return admitted;

    const { taskQueueEntries, planSelection } = admitted;
    const currentDirtyWorkspaceBaseline = captureDirtyWorkspaceBaseline(
        repoRoot, admitted.scope.plannedChangedFiles, ownershipLock, { taskId, handle: taskPlanLock }, planSelection.plan?.scope_files
    );
    const orchestratorWork = parseBooleanOption(options.orchestratorWork, false);
    const admission: TaskModeEntryAdmission = { ...admitted, scope: resolvePlannedFilesFromPlan({
        repoRoot, scope: admitted.scope, planScopeFiles: planSelection.plan?.scope_files, orchestratorWork,
        // A repeated entry keeps the first baseline, so it answers as the first entry did.
        dirtyWorkspaceBaseline: (admitted.preserveOwnershipBaseline && admitted.previousTaskMode.dirty_workspace_baseline)
            || currentDirtyWorkspaceBaseline
    }) };
    const { plannedChangedFiles } = admission.scope;
    const workflowConfigWork = parseBooleanOption(options.workflowConfigWork, false);
    const upgradeExistingTaskMode = parseBooleanOption(options.upgradeExistingTaskMode, false);
    const workflowConfigPreTaskBaseline = getWorkflowConfigPreTaskBaselineState(repoRoot, admission.workflowConfigFileHashes);
    const startBanner = resolveTaskModeStartBanner(options.startBanner);
    const markdownWorkingPlan = readOptionalMarkdownWorkingPlan(repoRoot, taskId);
    const besideUnfinishedTasks = resolveActiveTaskEntryApproval({
        repoRoot, taskId, artifactPath, entries: taskQueueEntries,
        allowedActiveTasks: options.allowedActiveTasks,
        operatorConfirmed: options.operatorConfirmed,
        operatorConfirmedAtUtc: options.operatorConfirmedAtUtc,
        plannedChangedFiles, planScopeFiles: planSelection.plan?.scope_files, workspace: currentDirtyWorkspaceBaseline
    });
    const policy = readTaskModeEntryPolicy({
        repoRoot, orchestratorRoot, taskId, artifactPath, taskProfile: admission.taskQueueEntry?.profile, options
    });
    const authority = authorizeTaskModeEntry({
        repoRoot, orchestratorRoot, taskId, artifactPath, options, admission,
        orchestratorWork, workflowConfigWork, upgradeExistingTaskMode, sharesActiveTasks: !!besideUnfinishedTasks,
        currentDirtyWorkspaceBaseline, workflowConfigPreTaskBaseline
    });

    const profile = resolveTaskModeEntryProfile({ repoRoot, orchestratorRoot, taskId, taskQueueEntries, policy });
    const routingFields = buildTaskModeRoutingFields(admission.routingDecision);
    const artifact = buildTaskModeArtifact({
        taskId,
        entryMode: options.entryMode,
        ...resolveEntryDepth(options, profile.defaultDepth),
        taskSummary: String(options.taskSummary || ''),
        orchestratorWork,
        workflowConfigWork,
        startBanner,
        ...routingFields,
        actor: String(options.actor || 'orchestrator'),
        plan: planSelection.plan,
        markdownWorkingPlan,
        plannedChangedFiles,
        ...profile.artifactFields,
        dirtyWorkspaceBaseline: authority.dirtyWorkspaceBaseline,
        workflowConfigFileHashes: authority.pinnedWorkflowConfigFileHashes,
        workflowConfigCompatibilityBaselineFiles: authority.workflowConfigCompatibilityBaselineFiles
    });
    if (orchestratorWork || workflowConfigWork) assertProtectedTaskEntryStoreWritable(repoRoot);

    const visibleFiles = [...plannedChangedFiles, ...(artifact.plan?.scope_files ?? [])];
    const visibleFilesSha256 = workspacePlannedFilesDigest(taskId, visibleFiles, artifact.plan?.plan_sha256);
    // The pinned policy snapshot is large and is read on every navigation. Keep its
    // full redacted JSON and authenticated contents, without repeated indentation bytes.
    const json = prepareNativeTaskEntryJson(artifact);
    const serialized = serializeRedactedJson(json, 0);
    const reusableStartup = upgradeExistingTaskMode && !policy.adoption
        ? readReusableStartupRules({ repoRoot, taskId, taskModePath: artifactPath, previous: admission.previousTaskMode, next: artifact })
        : null;
    return {
        repoRoot, orchestratorRoot, artifactPath, artifact, native: { json, serialized, sha256: stringSha256(serialized) },
        visibleFiles, visibleFilesSha256, admission, policy, besideUnfinishedTasks,
        protectedContinuation: authority.protectedContinuation, workspace: currentDirtyWorkspaceBaseline, reusableStartup
    };
}
