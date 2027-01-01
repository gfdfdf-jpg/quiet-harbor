import { evaluateProtectedManifestBaselineAllowance, getProtectedManifestLifecycleGuard } from '../../../../gates/protected-control-plane/protected-manifest-guard';
import type { ClassifyChangeResult } from '../../../../gates/preflight/classify-change';
import { getRulePackEvidence, getRulePackEvidenceViolations } from '../../../../gates/rule-pack/rule-pack';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { getTaskModeEvidenceViolations, type getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import {
    getAuditedWorkflowConfigChangeProvenance,
    getCurrentWorkflowConfigChanges,
    getWorkflowConfigChangedFiles,
    getWorkflowConfigControlPlanePaths,
    getWorkflowConfigWorkViolations
} from '../../../../gates/workflow-config/workflow-config-work';
import {
    buildStagedBaselineTrustInputFingerprint,
    deriveProtectedDirtyWorkspaceScope,
    deriveTaskOwnedDirtyWorkspaceScope
} from '../../../../gates/workspace/dirty-worktree-protection';
import { detectTaskBaselineDrift } from '../../../../gates/workspace/task-baseline-drift';
import { assessProtectedManifest } from '../../../../validators/protected-manifest-assessment';
import {
    evaluateGateFlowStartupDiagnostics,
    evaluateGateFlowTimelineReadiness,
    resolveGateFlowTimelinePath
} from '../support/gate-flow-runtime';
import type { ClassifyChangeCommandOptions } from './compile-flow-classify';
import type { ProtectedManifestEvidence } from './compile-flow-classify-control-plane';
import type { PreflightFailures } from './compile-flow-classify-failure';
import { normalizePortablePathList } from './compile-flow-classify-plan-scope';
import type { classifyChangeWorkspace } from './compile-flow-classify-workspace';
import { getTaskOwnedManifestChangedFiles } from './compile-flow-scope-guards';
import {
    buildClassifyChangeOrchestratorWorkRestartCommand,
    getChangedProtectedFiles,
    listChangedFilesPredatingTaskMode,
    mergePathLists,
    resolveClassifyChangeOutputPath,
    subtractPathList
} from './compile-flow-shared-evidence';

type TaskModeEvidence = ReturnType<typeof getTaskModeEvidence>;

interface TaskScopeAdmissionInput {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    taskModeEvidence: TaskModeEvidence;
    currentTaskSummary: string | null;
    manifestEvidence: ProtectedManifestEvidence;
    classification: Pick<ReturnType<typeof classifyChangeWorkspace>,
        'explicitChangedFilesProvided' | 'includeUntracked' | 'workspaceSnapshot' | 'authorizedFiles' | 'result'>;
    options: Pick<ClassifyChangeCommandOptions, 'useStaged' | 'taskModePath' | 'rulePackPath' | 'outputPath'>;
}

/** Splits the dirty baseline of task entry into the task's own files and the files it must not touch. */
function recordDirtyWorkspaceOwnership(
    { repoRoot, taskId, taskModeEvidence, classification, options }: TaskScopeAdmissionInput,
    failures: PreflightFailures
) {
    const { result, workspaceSnapshot, explicitChangedFilesProvided } = classification;
    const dirtyWorkspaceBaseline = taskModeEvidence.dirty_workspace_baseline;
    const taskOwnedScope = deriveTaskOwnedDirtyWorkspaceScope(
        repoRoot,
        dirtyWorkspaceBaseline,
        workspaceSnapshot.changed_files,
        {
            isExplicitTaskScope: explicitChangedFilesProvided || options.useStaged === true,
            plannedChangedFiles: taskModeEvidence.planned_changed_files || [],
            useStaged: options.useStaged === true
        }
    );
    const protectedScope = deriveProtectedDirtyWorkspaceScope(
        repoRoot,
        dirtyWorkspaceBaseline,
        taskOwnedScope?.owned_files || []
    );
    const protectionDrift = detectTaskBaselineDrift(repoRoot, taskId, protectedScope);
    if (taskOwnedScope) {
        result.triggers.dirty_workspace_task_owned_files = taskOwnedScope.owned_files;
        result.triggers.dirty_workspace_task_owned_files_sha256 = taskOwnedScope.owned_files_sha256;
        result.triggers.dirty_workspace_untouched_baseline_files = taskOwnedScope.untouched_preexisting_files;
        result.triggers.dirty_workspace_staged_baseline_trust_status = taskOwnedScope.staged_baseline_trust_status;
        result.triggers.dirty_workspace_staged_baseline_trust_violations = taskOwnedScope.staged_baseline_trust_violations;
        result.triggers.dirty_workspace_staged_baseline_trust_input_sha256 =
            buildStagedBaselineTrustInputFingerprint(dirtyWorkspaceBaseline, repoRoot);
        if (taskOwnedScope.staged_baseline_trust_status === 'FAIL') {
            failures.messages.push(...taskOwnedScope.staged_baseline_trust_violations);
        }
    }
    return { protectedScope, protectionDrift };
}

/** Records workflow-config changes and the protected files left after trusted and audited ones are excluded. */
function recordProtectedChanges(repoRoot: string, taskModeEvidence: TaskModeEvidence, result: ClassifyChangeResult) {
    const workflowConfigChanges = getCurrentWorkflowConfigChanges(
        repoRoot,
        taskModeEvidence.workflow_config_file_hashes
    );
    const changedWorkflowConfigFiles = mergePathLists(
        workflowConfigChanges.changed_files,
        workflowConfigChanges.baseline_file_hashes
            ? []
            : getWorkflowConfigChangedFiles(result.changed_files, getWorkflowConfigControlPlanePaths(repoRoot))
    );
    const trustedWorkflowConfigBaselineFiles = workflowConfigChanges.baseline_file_hashes && changedWorkflowConfigFiles.length === 0
        ? getWorkflowConfigControlPlanePaths(repoRoot)
        : [];
    result.triggers.changed_workflow_config_files = changedWorkflowConfigFiles;
    result.triggers.workflow_config_file_hashes = workflowConfigChanges.current_file_hashes;
    if (workflowConfigChanges.scan_error) {
        result.triggers.workflow_config_workspace_scan_error = workflowConfigChanges.scan_error;
    }
    const auditedProvenance = getAuditedWorkflowConfigChangeProvenance({
        repoRoot,
        changedFiles: changedWorkflowConfigFiles,
        currentFileHashes: workflowConfigChanges.current_file_hashes,
        baselineFileHashes: workflowConfigChanges.baseline_file_hashes,
        taskId: taskModeEvidence.task_id
    });
    if (auditedProvenance.records.length > 0 || auditedProvenance.unaudited_files.length > 0) {
        result.triggers.workflow_config_audit_provenance = auditedProvenance;
    }
    const changedProtectedFiles = mergePathLists(
        subtractPathList(getChangedProtectedFiles(result), [
            ...trustedWorkflowConfigBaselineFiles,
            ...(auditedProvenance.accepted ? auditedProvenance.audited_files : [])
        ]),
        auditedProvenance.accepted ? [] : changedWorkflowConfigFiles
    );
    result.triggers.changed_protected_files = changedProtectedFiles;
    result.triggers.protected_control_plane_changed = changedProtectedFiles.length > 0;
    return { workflowConfigChanges, changedWorkflowConfigFiles, trustedWorkflowConfigBaselineFiles, changedProtectedFiles };
}

function refuseUnauthorizedProtectedScope(
    { repoRoot, taskId, taskModeEvidence, currentTaskSummary, classification, options }: TaskScopeAdmissionInput,
    changedProtectedFiles: string[],
    failures: PreflightFailures
): void {
    const { authorizedFiles, workspaceSnapshot, explicitChangedFilesProvided, includeUntracked } = classification;
    failures.diagnostics = {
        reason_code: 'protected_scope_requires_orchestrator_work',
        authorized_scope_changed_files: normalizePortablePathList(authorizedFiles),
        changed_protected_files: normalizePortablePathList(changedProtectedFiles),
        detection_source: workspaceSnapshot.detection_source,
        explicit_changed_files_provided: explicitChangedFilesProvided,
        use_staged: options.useStaged === true,
        include_untracked: includeUntracked
    };
    failures.messages.push(
        `Preflight scope touches protected orchestrator control-plane files without task-mode --orchestrator-work: ${changedProtectedFiles.join(', ')}. ` +
        'Restart task mode as orchestrator work before preflight classification. ' +
        `Suggested command: ${buildClassifyChangeOrchestratorWorkRestartCommand({
            repoRoot,
            taskId,
            taskModeEvidence,
            taskSummary: currentTaskSummary,
            changedFiles: authorizedFiles
        })}`
    );
}

/** Records how the entry baseline and the trusted manifest relate, and returns the resulting manifest assessment. */
function recordManifestAllowance(
    { repoRoot, taskModeEvidence, manifestEvidence, classification }: TaskScopeAdmissionInput,
    { protectedScope, protectionDrift }: ReturnType<typeof recordDirtyWorkspaceOwnership>
) {
    const { triggers } = classification.result;
    const dirtyWorkspaceBaseline = taskModeEvidence.dirty_workspace_baseline;
    if (dirtyWorkspaceBaseline) {
        triggers.dirty_workspace_baseline_changed_files = dirtyWorkspaceBaseline.changed_files;
        triggers.dirty_workspace_baseline_changed_files_sha256 = dirtyWorkspaceBaseline.changed_files_sha256;
        triggers.dirty_workspace_protected_files = protectedScope?.protected_files || [];
        triggers.dirty_workspace_protected_files_sha256 = protectedScope?.protected_files_sha256 || null;
        triggers.dirty_workspace_protected_file_hashes = protectedScope?.protected_file_hashes || {};
        triggers.dirty_workspace_protection_status = protectionDrift.status;
        triggers.dirty_workspace_protection_assessment = protectionDrift.assessment;
        triggers.dirty_workspace_protection_changed_files = protectionDrift.changed_files;
        if (protectionDrift.changes_of_other_tasks) {
            triggers.dirty_workspace_changes_of_other_tasks = protectionDrift.changes_of_other_tasks;
        }
    }
    const baselineAllowance = evaluateProtectedManifestBaselineAllowance({
        orchestratorWork: taskModeEvidence.orchestrator_work === true,
        manifestStatus: manifestEvidence.status,
        manifestChangedFiles: manifestEvidence.changed_files,
        dirtyWorkspaceProtectionStatus: protectionDrift.status,
        dirtyWorkspaceProtectedFiles: protectedScope?.protected_files || [],
        sourceCheckoutInheritedDrift: manifestEvidence.manifest?.is_source_checkout === true
            && gateHelpers.isOrchestratorSourceCheckout(repoRoot)
    });
    triggers.protected_control_plane_manifest_baseline_allowance_status = baselineAllowance.status;
    return assessProtectedManifest({
        evidence: manifestEvidence,
        baselineAllowanceStatus: baselineAllowance.status,
        orchestratorWork: taskModeEvidence.orchestrator_work === true
    });
}

/** Requires the task-entry rule pack and the startup events that every preflight builds on. */
function checkStartupEvidence(
    { repoRoot, orchestratorRoot, taskId, options }: TaskScopeAdmissionInput,
    failures: PreflightFailures
): void {
    const rulePackEvidence = getRulePackEvidence(repoRoot, taskId, 'TASK_ENTRY', {
        artifactPath: String(options.rulePackPath || ''),
        taskModePath: String(options.taskModePath || '')
    });
    failures.messages.push(...getRulePackEvidenceViolations(rulePackEvidence));

    const timelinePath = resolveGateFlowTimelinePath(repoRoot, taskId);
    const timelineReadiness = evaluateGateFlowTimelineReadiness({
        orchestratorRoot,
        repoRoot,
        taskId,
        timelinePath,
        requirements: [
            { eventType: 'TASK_MODE_ENTERED', recoveryInstruction: 'Run enter-task-mode before preflight.' },
            { eventType: 'RULE_PACK_LOADED', recoveryInstruction: 'Run load-rule-pack before preflight.' },
            { eventType: 'HANDSHAKE_DIAGNOSTICS_RECORDED', recoveryInstruction: 'Run handshake-diagnostics before preflight.' },
            { eventType: 'SHELL_SMOKE_PREFLIGHT_RECORDED', recoveryInstruction: 'Run shell-smoke-preflight before preflight.' }
        ]
    });
    failures.messages.push(...timelineReadiness.violations);
    if (failures.messages.length === 0) {
        failures.messages.push(...evaluateGateFlowStartupDiagnostics({
            repoRoot,
            taskId,
            taskModePath: options.taskModePath || '',
            timelinePath,
            preflightPath: resolveClassifyChangeOutputPath(repoRoot, taskId, options.outputPath)
        }));
    }
}

/** Without an explicit scope, files modified before task entry cannot be told apart from the task's own work. */
function refusePreTaskModifications(
    { repoRoot, taskModeEvidence, classification, options }: TaskScopeAdmissionInput,
    trustedWorkflowConfigBaselineFiles: string[],
    failures: PreflightFailures
): void {
    const { workspaceSnapshot, explicitChangedFilesProvided, includeUntracked } = classification;
    const dirtyWorkspaceBaseline = taskModeEvidence.dirty_workspace_baseline;
    const preTaskModifiedFiles = dirtyWorkspaceBaseline
        ? subtractPathList(dirtyWorkspaceBaseline.changed_files, trustedWorkflowConfigBaselineFiles)
        : listChangedFilesPredatingTaskMode(
            repoRoot,
            subtractPathList(workspaceSnapshot.changed_files, trustedWorkflowConfigBaselineFiles),
            taskModeEvidence.evidence_path
        );
    if (preTaskModifiedFiles.length === 0) {
        return;
    }
    failures.diagnostics = {
        reason_code: 'dirty_baseline_requires_explicit_scope',
        pre_task_modified_files: normalizePortablePathList(preTaskModifiedFiles),
        dirty_workspace_baseline_changed_files: normalizePortablePathList(dirtyWorkspaceBaseline?.changed_files),
        current_workspace_changed_files: normalizePortablePathList(workspaceSnapshot.changed_files),
        explicit_changed_files_provided: explicitChangedFilesProvided,
        use_staged: options.useStaged === true,
        include_untracked: includeUntracked
    };
    failures.messages.push(
        `Workspace already contained modified files before task-mode entry: ${preTaskModifiedFiles.join(', ')}. ` +
        'This run is invalid as a normal orchestrated task start because task-mode entry must happen before any edits. ' +
        'The optional start marker is a one-time orchestrator-mode UX marker, not a file-state claim. ' +
        'Clean/stash unrelated changes, or rerun classify-change with --use-staged or explicit --changed-file scope after entering task mode.'
    );
}

function checkProtectedManifest(
    { repoRoot, taskId, taskModeEvidence, currentTaskSummary, manifestEvidence, classification }: TaskScopeAdmissionInput,
    { protectedScope, protectionDrift }: ReturnType<typeof recordDirtyWorkspaceOwnership>,
    failures: PreflightFailures
): void {
    const { workspaceSnapshot } = classification;
    const taskOwnedManifestChangedFiles = getTaskOwnedManifestChangedFiles(
        workspaceSnapshot.changed_files,
        manifestEvidence.changed_files
    );
    const restartCommandHint = taskModeEvidence.orchestrator_work !== true
        ? buildClassifyChangeOrchestratorWorkRestartCommand({
            repoRoot,
            taskId,
            taskModeEvidence,
            taskSummary: currentTaskSummary,
            changedFiles: [...workspaceSnapshot.changed_files, ...taskOwnedManifestChangedFiles]
        })
        : undefined;
    const protectedManifestGuard = getProtectedManifestLifecycleGuard({
        repoRoot,
        orchestratorWork: taskModeEvidence.orchestrator_work === true,
        phaseLabel: 'preflight classification',
        manifestEvidence,
        dirtyWorkspaceProtectionStatus: protectionDrift.status,
        dirtyWorkspaceProtectedFiles: protectedScope?.protected_files || [],
        restartCommandHint
    });
    failures.messages.push(...protectedManifestGuard.violations);
}

/**
 * Checks that the task may own the classified scope: dirty baseline, workflow config, protected files, startup
 * evidence and the trusted manifest. Refusals go to `failures`; most later checks run only while there is none.
 */
export function admitTaskScope(input: TaskScopeAdmissionInput, failures: PreflightFailures) {
    const { repoRoot, taskModeEvidence, classification } = input;
    const dirtyWorkspace = recordDirtyWorkspaceOwnership(input, failures);
    failures.messages.push(...getTaskModeEvidenceViolations(taskModeEvidence));
    const { workflowConfigChanges, changedWorkflowConfigFiles, trustedWorkflowConfigBaselineFiles, changedProtectedFiles } =
        recordProtectedChanges(repoRoot, taskModeEvidence, classification.result);
    if (failures.messages.length === 0) {
        failures.messages.push(...getWorkflowConfigWorkViolations({
            repoRoot,
            changedFiles: changedWorkflowConfigFiles,
            taskModeEvidence,
            phaseLabel: 'preflight classification',
            baselineFileHashes: workflowConfigChanges.baseline_file_hashes,
            currentFileHashes: workflowConfigChanges.current_file_hashes
        }));
    }
    if (
        failures.messages.length === 0
        && changedProtectedFiles.length > 0
        && taskModeEvidence.orchestrator_work !== true
    ) {
        refuseUnauthorizedProtectedScope(input, changedProtectedFiles, failures);
    }
    const manifestAssessment = recordManifestAllowance(input, dirtyWorkspace);
    checkStartupEvidence(input, failures);
    const hasExplicitScopeIsolation = classification.explicitChangedFilesProvided || input.options.useStaged === true;
    if (failures.messages.length === 0 && !hasExplicitScopeIsolation) {
        refusePreTaskModifications(input, trustedWorkflowConfigBaselineFiles, failures);
    }
    if (failures.messages.length === 0 && hasExplicitScopeIsolation && dirtyWorkspace.protectionDrift.status === 'DRIFT_DETECTED') {
        failures.messages.push(...dirtyWorkspace.protectionDrift.violations);
    }
    if (failures.messages.length === 0) {
        checkProtectedManifest(input, dirtyWorkspace, failures);
    }
    return { manifestAssessment, protectionDrift: dirtyWorkspace.protectionDrift };
}
