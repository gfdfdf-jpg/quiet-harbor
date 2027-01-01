import {
    isVerifiedProtectedTaskContinuation,
    resolveProtectedTaskContinuation,
    type ProtectedTaskContinuation
} from '../../../../core/auth/protected-task-continuation';
import {
    parseOperatorConfirmationYes,
    validateFreshOperatorConfirmation
} from '../../../../core/operator-confirmation';
import { redactSecretText } from '../../../../core/redaction';
import {
    formatGardaSelfGuardProtectedControlPlaneGuidance,
    isGardaSelfGuardDenyAgentEntryForBundle
} from '../../../../core/workflow-config';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    normalizeWorkflowConfigFileHashes,
    type WorkflowConfigPreTaskBaselineState
} from '../../../../gates/workflow-config/workflow-config-work';
import type { DirtyWorkspaceBaseline } from '../../../../gates/workspace/dirty-worktree-protection';
import { readTaskQueueStatus } from '../task/task-queue-sync';
import {
    taskMetadataAllowsWorkflowConfigWork,
    WORKFLOW_CONFIG_TASK_OWNERSHIP_PHRASE
} from '../../../../gates/workflow-config/workflow-config-work-paths';
export { WORKFLOW_CONFIG_TASK_OWNERSHIP_PHRASE } from '../../../../gates/workflow-config/workflow-config-work-paths';
import type { TaskModeEntryAdmission } from './task-mode-entry-admission';
import {
    buildOrchestratorWorkHandoffCommand,
    buildProtectedManifestRepairCommand,
    type TaskModeHandoffOptions
} from './task-mode-entry-handoff-command';
export { buildOrchestratorWorkHandoffCommand } from './task-mode-entry-handoff-command';
import { resolveTaskModeScopeUpgrade } from './task-mode-entry-scope';
import type { EnterTaskModeCommandOptions } from './task-mode-flow';
import { selectTaskPlanScopeProtection, type ProtectedScopeSelection } from '../../../../gates/task-mode/task-mode-plan-protection';
import { resolveProtectedManifestEntry } from '../../../../gates/protected-control-plane/protected-manifest-guard';
import type { ProtectedControlPlaneManifestEvidence } from '../../../../core/protected-control-plane-contracts';

export class TaskModeProtectedManifestEntryError extends Error {
    constructor(message: string, readonly evidence?: ProtectedControlPlaneManifestEvidence,
        readonly requiresOrchestratorApproval = false,
        /** Blocking drift only: compatible workflow config admitted at entry is excluded; the evidence stays raw for audit. */
        readonly affectedProtectedPaths?: readonly string[]) {
        super(message);
        this.name = 'TaskModeProtectedManifestEntryError';
    }
}

export class TaskModePolicyEvidenceError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'TaskModePolicyEvidenceError';
    }
}

interface TaskQueueMetadataForProtectedEntry {
    area?: string | null;
    title?: string | null;
    notes?: string | null;
}

export interface AssertTaskModeProtectedEntryAllowedOptions {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    options: TaskModeHandoffOptions & {
        orchestratorWork?: unknown;
        workflowConfigWork?: unknown;
        operatorConfirmed?: unknown;
        operatorConfirmedAtUtc?: unknown;
    };
    plannedChangedFiles: string[];
    protectedPlannedFiles: string[];
    workflowConfigPlannedFiles: string[];
    /** Protected files named by the attached task plan; checked together with the planned-file flags. */
    planScopeProtection?: ProtectedScopeSelection;
    dirtyWorkflowConfigFiles: string[];
    workflowConfigPreTaskBaseline: WorkflowConfigPreTaskBaselineState;
    workflowConfigFileHashes: Readonly<Record<string, string | null>>;
    orchestratorWork: boolean;
    workflowConfigWork: boolean;
    allowedDirtyWorkflowConfigFiles?: unknown;
    taskQueueMetadata: TaskQueueMetadataForProtectedEntry | null;
    protectedContinuation?: ProtectedTaskContinuation | null;
    continuationFiles?: string[];
    inheritedWorkspaceFiles?: string[];
}

export function isGardaSelfGuardDenyAgentEntry(repoRoot: string, orchestratorRoot: string): boolean {
    return isGardaSelfGuardDenyAgentEntryForBundle(
        gateHelpers.isOrchestratorSourceCheckout(repoRoot),
        orchestratorRoot
    );
}

export function buildGardaSelfGuardDenialMessage(protectedFiles: readonly string[]): string {
    return formatGardaSelfGuardProtectedControlPlaneGuidance({
        protectedFiles,
        includeWorkflowConfigWork: true
    });
}

function isProtectedManifestOnlyBaselineDrift(
    dirtyWorkflowConfigFiles: readonly string[],
    workflowConfigPreTaskBaseline: WorkflowConfigPreTaskBaselineState
): boolean {
    const dirtyFiles = [...dirtyWorkflowConfigFiles].sort();
    const manifestFiles = [...workflowConfigPreTaskBaseline.protected_manifest_changed_files].sort();
    return dirtyFiles.length > 0
        && workflowConfigPreTaskBaseline.protected_manifest_status === 'present'
        && workflowConfigPreTaskBaseline.git_changed_files.length === 0
        && dirtyFiles.every((entry) => manifestFiles.includes(entry));
}

function normalizeWorkflowConfigPathList(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return [...new Set(
        value
            .map((entry) => gateHelpers.normalizePath(entry))
            .filter((entry) => entry && gateHelpers.isWorkflowConfigControlPlanePath(entry))
    )].sort();
}

function canReplayDirtyWorkflowConfigFiles(input: {
    dirtyWorkflowConfigFiles: readonly string[];
    workflowConfigPlannedFiles: readonly string[];
    allowedDirtyWorkflowConfigFiles: readonly string[];
    orchestratorWork: boolean;
    workflowConfigWork: boolean;
}): boolean {
    if (
        input.dirtyWorkflowConfigFiles.length === 0
        || !input.orchestratorWork
        || !input.workflowConfigWork
        || input.allowedDirtyWorkflowConfigFiles.length === 0
    ) {
        return false;
    }
    const allowed = new Set(input.allowedDirtyWorkflowConfigFiles);
    const planned = new Set(input.workflowConfigPlannedFiles.map((entry) => gateHelpers.normalizePath(entry)));
    return input.dirtyWorkflowConfigFiles.every((entry) => allowed.has(entry) && planned.has(entry));
}

export function requireTaskModeOperatorConfirmation(
    options: {
        operatorConfirmed?: unknown;
        operatorConfirmedAtUtc?: unknown;
    },
    scopeLabel: string
): void {
    const rawConfirmation = String(options.operatorConfirmed || '').trim();
    const confirmed = rawConfirmation ? parseOperatorConfirmationYes(rawConfirmation) : false;
    validateFreshOperatorConfirmation({
        actionLabel: `enter-task-mode ${scopeLabel}`,
        confirmed,
        confirmedAtUtc: String(options.operatorConfirmedAtUtc || '').trim(),
        requireConfirmedAtUtc: true,
        instruction:
            'Ask the operator to approve this protected task-mode entry, then rerun with --operator-confirmed yes and --operator-confirmed-at-utc "<ISO-8601 timestamp>". ' +
            'Agents must not approve --orchestrator-work or --workflow-config-work for themselves.'
    });
}

type EntryProtectionInput = AssertTaskModeProtectedEntryAllowedOptions;

/** Workflow config edited before entry stops the entry, except files this task already owns and is entering again. */
function assertNoWorkflowConfigDriftBeforeEntry(input: Pick<EntryProtectionInput, 'repoRoot' | 'dirtyWorkflowConfigFiles'
    | 'workflowConfigPlannedFiles' | 'allowedDirtyWorkflowConfigFiles' | 'workflowConfigPreTaskBaseline'
    | 'orchestratorWork' | 'workflowConfigWork'>): void {
    const { repoRoot, dirtyWorkflowConfigFiles, workflowConfigPreTaskBaseline } = input;
    const replayAllowedDirtyWorkflowConfigFiles = normalizeWorkflowConfigPathList(input.allowedDirtyWorkflowConfigFiles);

    if (
        dirtyWorkflowConfigFiles.length === 0
        || canReplayDirtyWorkflowConfigFiles({ ...input, allowedDirtyWorkflowConfigFiles: replayAllowedDirtyWorkflowConfigFiles })
    ) {
        return;
    }
    if (workflowConfigPreTaskBaseline.protected_manifest_status === 'invalid'
        || workflowConfigPreTaskBaseline.protected_manifest_status === 'missing') {
        throw new TaskModeProtectedManifestEntryError(
            `Trusted protected control-plane manifest is ${workflowConfigPreTaskBaseline.protected_manifest_status} before task-mode entry for workflow config files: ${dirtyWorkflowConfigFiles.join(', ')}. ` +
            'Inspect the protected state and use the guarded task-mode recovery workflow.'
        );
    }
    if (isProtectedManifestOnlyBaselineDrift(dirtyWorkflowConfigFiles, workflowConfigPreTaskBaseline)) {
        throw new TaskModeProtectedManifestEntryError(
            `Trusted protected control-plane manifest is stale before task-mode entry for workflow config files: ${dirtyWorkflowConfigFiles.join(', ')}. ` +
            'Git status is clean for these workflow-config paths; this is trusted baseline drift, not a task-owned workflow-config edit. ' +
            `Run guarded repair after operator verification: ${buildProtectedManifestRepairCommand(repoRoot)}. ` +
            'Then rerun next-step for this task.'
        );
    }
    throw new Error(
        `Workspace already contains workflow config changes before task-mode entry: ${dirtyWorkflowConfigFiles.join(', ')}. ` +
        'Enter task mode before editing workflow-config.json so the change cannot be laundered into the baseline.'
    );
}

/** The flags must declare every protected file in scope, and TASK.md must own a workflow-config change. */
function assertProtectedIntentDeclared(
    { orchestratorWork, workflowConfigWork, workflowConfigPlannedFiles, taskQueueMetadata }: Pick<EntryProtectionInput,
        'orchestratorWork' | 'workflowConfigWork' | 'workflowConfigPlannedFiles' | 'taskQueueMetadata'>,
    protectedScopeFiles: readonly string[],
    workflowConfigScopeFiles: readonly string[],
    buildRerunCommand: (includeWorkflowConfigWork: boolean) => string
): void {
    if (workflowConfigWork && !orchestratorWork) {
        throw new Error(
            'Task-mode --workflow-config-work requires --orchestrator-work because workflow-config.json is part of the protected orchestrator control plane. ' +
            `Suggested command: ${buildRerunCommand(true)}`
        );
    }

    if (workflowConfigWork && workflowConfigPlannedFiles.length === 0) {
        throw new Error(
            'Task-mode --workflow-config-work requires the planned task scope to include a protected workflow-config.json file. ' +
            'Add the intended workflow-config.json path to the planned changed files before entering task mode.'
        );
    }

    if (workflowConfigWork && !taskMetadataAllowsWorkflowConfigWork(taskQueueMetadata)) {
        throw new Error(
            'Task-mode --workflow-config-work requires trusted TASK.md metadata to explicitly own workflow-config policy changes. ' +
            `Update the task row Area, Title, or Notes to include the exact ownership phrase '${WORKFLOW_CONFIG_TASK_OWNERSHIP_PHRASE}' before entering task mode.`
        );
    }

    if (workflowConfigScopeFiles.length > 0 && !workflowConfigWork) {
        throw new Error(
            `Planned task scope includes workflow config files: ${workflowConfigScopeFiles.join(', ')}. ` +
            'Re-run enter-task-mode with --orchestrator-work --workflow-config-work before preflight so this high-risk config intent stays explicit and auditable. ' +
            `Suggested command: ${buildRerunCommand(true)}`
        );
    }

    if (!orchestratorWork && protectedScopeFiles.length > 0) {
        throw new Error(
            `Planned task scope includes protected orchestrator files: ${protectedScopeFiles.join(', ')}. ` +
            'Re-run enter-task-mode with --orchestrator-work before preflight so the intent stays explicit and auditable. ' +
            `Suggested command: ${buildRerunCommand(workflowConfigWork)}`
        );
    }
}

/** Drift of the trusted manifest needs either operator maintenance or approval of orchestrator work. */
function assertProtectedManifestAllowsEntry(
    input: Pick<EntryProtectionInput, 'repoRoot' | 'orchestratorRoot' | 'orchestratorWork' | 'workflowConfigWork'
        | 'workflowConfigPreTaskBaseline' | 'workflowConfigFileHashes' | 'inheritedWorkspaceFiles'>,
    buildRerunCommand: (includeWorkflowConfigWork: boolean) => string
): void {
    const { repoRoot, orchestratorRoot, orchestratorWork, workflowConfigWork, workflowConfigPreTaskBaseline } = input;
    const selfGuard = isGardaSelfGuardDenyAgentEntry(repoRoot, orchestratorRoot);
    const manifestEntry = resolveProtectedManifestEntry({ repoRoot, orchestratorWork, selfGuard, verifyTree: true,
        inheritedFiles: () => input.inheritedWorkspaceFiles ?? [],
        matchesWorkflowConfigCompatibilityBaseline: (file, sha256) =>
            workflowConfigPreTaskBaseline.compatibility_baseline_files.includes(file)
            && input.workflowConfigFileHashes[file] === sha256
    });
    if (manifestEntry?.kind === 'maintenance') {
        if (manifestEntry.invalid && manifestEntry.evidence.manifest) throw new TaskModeProtectedManifestEntryError(
            'Strict traversal could not verify the protected tree. Make the protected tree readable, then retry task-mode entry.',
            manifestEntry.evidence);
        if (selfGuard && !manifestEntry.invalid) throw new TaskModeProtectedManifestEntryError(
            buildGardaSelfGuardDenialMessage(manifestEntry.changedFiles), manifestEntry.evidence, false, manifestEntry.changedFiles);
        throw new TaskModeProtectedManifestEntryError(
            `Trusted protected control-plane manifest is ${manifestEntry.invalid ? 'invalid' : 'drifted'} before task-mode entry. `
            + 'Inspect with doctor and have the operator verify the protected files before guarded repair: '
            + buildProtectedManifestRepairCommand(repoRoot), manifestEntry.evidence, false,
            manifestEntry.invalid ? undefined : manifestEntry.changedFiles);
    }
    if (manifestEntry?.kind === 'approval') {
        const command = buildRerunCommand(workflowConfigWork);
        throw new TaskModeProtectedManifestEntryError(`Protected control-plane manifest drift before task-mode entry: ${manifestEntry.changedFiles.join(', ')}. `
            + 'Ask the operator to confirm orchestrator work. After approval, run: ' + command, manifestEntry.evidence, true, manifestEntry.changedFiles);
    }
}

export function assertTaskModeProtectedEntryAllowed(input: AssertTaskModeProtectedEntryAllowedOptions): void {
    const {
        repoRoot,
        orchestratorRoot,
        taskId,
        options,
        plannedChangedFiles,
        orchestratorWork,
        workflowConfigWork
    } = input;
    // Protected scope may come from the flags or from the attached plan. The union only adds stops:
    // the requirement that --workflow-config-work names a workflow-config file still reads the flags.
    const protectedScopeFiles = [...new Set([...input.protectedPlannedFiles, ...input.planScopeProtection?.protectedFiles ?? []])].sort();
    const workflowConfigScopeFiles = [...new Set([
        ...input.workflowConfigPlannedFiles, ...input.planScopeProtection?.workflowConfigFiles ?? []
    ])].sort();
    // A suggested rerun names the plan's workflow-config files as planned files too, so it passes this gate in one step.
    const suggestedPlannedFiles = [...new Set([
        ...plannedChangedFiles, ...input.planScopeProtection?.workflowConfigFiles ?? []
    ])].sort();
    const buildRerunCommand = (includeWorkflowConfigWork: boolean): string => (
        buildOrchestratorWorkHandoffCommand(repoRoot, taskId, options, suggestedPlannedFiles, includeWorkflowConfigWork)
    );

    assertNoWorkflowConfigDriftBeforeEntry(input);

    if (
        isGardaSelfGuardDenyAgentEntry(repoRoot, orchestratorRoot)
        && (orchestratorWork || workflowConfigWork || protectedScopeFiles.length > 0)
    ) {
        throw new Error(buildGardaSelfGuardDenialMessage(protectedScopeFiles));
    }

    assertProtectedIntentDeclared(input, protectedScopeFiles, workflowConfigScopeFiles, buildRerunCommand);
    assertProtectedManifestAllowsEntry(input, buildRerunCommand);

    const continuationVerified = isVerifiedProtectedTaskContinuation(input.protectedContinuation, {
        repoRoot, taskId, plannedChangedFiles: input.continuationFiles ?? plannedChangedFiles, orchestratorWork, workflowConfigWork,
        taskSummary: String(options.taskSummary || ''), provider: String(options.provider || ''), routedTo: String(options.routedTo || '')
    });
    if ((orchestratorWork || workflowConfigWork) && !continuationVerified) {
        requireTaskModeOperatorConfirmation(
            options,
            workflowConfigWork ? '--orchestrator-work --workflow-config-work' : '--orchestrator-work'
        );
    }
}

/** What an authorized entry keeps from earlier evidence of the same task. */
export interface TaskModeEntryAuthority {
    dirtyWorkspaceBaseline: DirtyWorkspaceBaseline;
    pinnedWorkflowConfigFileHashes: Record<string, string | null>;
    workflowConfigCompatibilityBaselineFiles: string[];
    protectedContinuation: ProtectedTaskContinuation | null;
}

interface AuthorizeTaskModeEntryInput {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    artifactPath: string;
    options: EnterTaskModeCommandOptions;
    admission: TaskModeEntryAdmission;
    orchestratorWork: boolean;
    workflowConfigWork: boolean;
    upgradeExistingTaskMode: boolean;
    sharesActiveTasks: boolean;
    currentDirtyWorkspaceBaseline: DirtyWorkspaceBaseline;
    workflowConfigPreTaskBaseline: WorkflowConfigPreTaskBaselineState;
}

/** An unchanged protected task may continue on its original grant while it is active and no new confirmation is given. */
function resolveEntryContinuation(
    input: AuthorizeTaskModeEntryInput, taskSummary: string, extendsPlannedFiles: boolean
): ProtectedTaskContinuation | null {
    const { repoRoot, taskId, options } = input;
    const { previousTaskMode: previous, routingDecision, scope, workflowConfigFileHashes } = input.admission;
    const sortedJson = (files: string[]): string => JSON.stringify([...files].sort());
    return ['IN_PROGRESS', 'IN_REVIEW'].includes(String(readTaskQueueStatus(repoRoot, taskId)))
        && !String(options.operatorConfirmed || '').trim() && !String(options.operatorConfirmedAtUtc || '').trim()
        && previous.orchestrator_work === input.orchestratorWork && previous.workflow_config_work === input.workflowConfigWork
        && previous.provider === routingDecision.provider && previous.task_summary === taskSummary
        && previous.routed_to === routingDecision.routedTo
        && (extendsPlannedFiles || sortedJson(previous.planned_changed_files) === sortedJson(scope.plannedChangedFiles))
        ? resolveProtectedTaskContinuation({ repoRoot, taskId, artifactPath: input.artifactPath, currentConfigHashes: workflowConfigFileHashes })
        : null;
}

/** Settle what the entry keeps from earlier evidence, then refuse protected work that lacks authority. Writes nothing. */
export function authorizeTaskModeEntry(input: AuthorizeTaskModeEntryInput): TaskModeEntryAuthority {
    const { repoRoot, orchestratorRoot, taskId, artifactPath, options, admission, orchestratorWork, workflowConfigWork,
        upgradeExistingTaskMode, currentDirtyWorkspaceBaseline, workflowConfigPreTaskBaseline } = input;
    const { previousTaskMode, preserveOwnershipBaseline, routingDecision, workflowConfigFileHashes } = admission;
    const { plannedChangedFiles } = admission.scope;
    const planScopeFiles = admission.planSelection.plan?.scope_files;
    const dirtyWorkflowConfigFiles = [...workflowConfigPreTaskBaseline.changed_files].sort();
    const agentExpansion = options.coherentScopeApproval?.agent_scope_expansion ? options.pendingCoherentScope : null;
    const stagedFiles = agentExpansion?.replay_scope.detectionSource === 'git_staged_only'
        ? currentDirtyWorkspaceBaseline.staged_files : null;
    const preservedScope = resolveTaskModeScopeUpgrade({
        repoRoot, taskId, artifactPath,
        requested: upgradeExistingTaskMode || preserveOwnershipBaseline,
        requireCompleteUpgradeScope: upgradeExistingTaskMode,
        previousTaskMode: preserveOwnershipBaseline ? previousTaskMode : undefined,
        orchestratorWork, workflowConfigWork, plannedChangedFiles,
        currentDirtyWorkspaceBaseline: stagedFiles
            ? { ...currentDirtyWorkspaceBaseline, changed_files: stagedFiles } : currentDirtyWorkspaceBaseline,
        dirtyWorkflowConfigFiles
    });
    const scopeUpgrade = upgradeExistingTaskMode || input.sharesActiveTasks ? preservedScope : null;
    const dirtyWorkspaceBaseline = preservedScope?.dirtyWorkspaceBaseline || currentDirtyWorkspaceBaseline;
    // Authenticate the original grant. The exact additions are revalidated under the append lock before publication.
    const extendsPlannedFiles = !!agentExpansion && upgradeExistingTaskMode;
    const taskSummary = redactSecretText(String(options.taskSummary || '').trim());
    const protectedContinuation = preservedScope ? resolveEntryContinuation(input, taskSummary, extendsPlannedFiles) : null;
    assertTaskModeProtectedEntryAllowed({
        repoRoot, orchestratorRoot, taskId,
        options: { ...options, taskSummary, provider: routingDecision.provider, routedTo: routingDecision.routedTo },
        ...admission.scope,
        planScopeProtection: selectTaskPlanScopeProtection(repoRoot, planScopeFiles),
        dirtyWorkflowConfigFiles, workflowConfigPreTaskBaseline, workflowConfigFileHashes, orchestratorWork, workflowConfigWork,
        allowedDirtyWorkflowConfigFiles: scopeUpgrade?.allowedDirtyWorkflowConfigFiles || options.allowedDirtyWorkflowConfigFiles,
        taskQueueMetadata: admission.taskQueueEntry ?? null,
        protectedContinuation,
        continuationFiles: extendsPlannedFiles ? previousTaskMode.planned_changed_files : undefined,
        inheritedWorkspaceFiles: dirtyWorkspaceBaseline.changed_files.filter(file => !plannedChangedFiles.includes(file)
            && !planScopeFiles?.includes(file))
    });
    return {
        dirtyWorkspaceBaseline,
        pinnedWorkflowConfigFileHashes: normalizeWorkflowConfigFileHashes(options.workflowConfigFileHashesOverride)
            || normalizeWorkflowConfigFileHashes(preservedScope?.workflowConfigFileHashes)
            || workflowConfigFileHashes,
        workflowConfigCompatibilityBaselineFiles: options.workflowConfigCompatibilityBaselineFilesOverride === undefined
            ? preservedScope?.workflowConfigCompatibilityBaselineFiles || workflowConfigPreTaskBaseline.compatibility_baseline_files
            : options.workflowConfigCompatibilityBaselineFilesOverride as string[],
        protectedContinuation
    };
}
