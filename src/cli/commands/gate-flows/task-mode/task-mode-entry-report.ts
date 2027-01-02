import { buildForeignChangesNote } from '../../../../core/onboarding-contract';
import { buildTaskPlanDiagnostics, formatTaskPlanDiagnostics } from '../../../../gates/diagnostics/task-plan-diagnostics';
import { normalizePath } from '../../../../gates/shared/helpers';
import type { TaskModeArtifact } from '../../../../gates/task-mode/task-mode-contracts';
import { selectFilesNamedInTaskRow } from '../../../../gates/task-mode/task-row-files';
import { normalizeOptionalPath, resolveDefaultMetricsPath, resolvePathForWrite } from '../../../gate-cli/gates-artifacts';
import { parseBooleanOption } from '../../../gate-cli/gates-parser';
import { requireResolvedPath } from '../../shared-command-utils';
import { appendMetricsIfEnabled } from '../compile/gate-flow-helpers';
import type { PreparedTaskModeEntry } from './task-mode-entry-preparation';
import { formatFastProfileSuggestion } from './task-mode-fast-profile-advice';
import type { EnterTaskModeCommandOptions } from './task-mode-flow';

function buildTaskModeEntryMetrics(artifact: TaskModeArtifact, artifactPath: string): Record<string, unknown> {
    return {
        timestamp_utc: artifact.timestamp_utc,
        event_type: 'task_mode_entered',
        status: artifact.status,
        task_id: artifact.task_id,
        artifact_path: normalizeOptionalPath(artifactPath),
        entry_mode: artifact.entry_mode,
        requested_depth: artifact.requested_depth,
        effective_depth: artifact.effective_depth,
        start_banner: artifact.start_banner,
        orchestrator_work: artifact.orchestrator_work,
        workflow_config_work: artifact.workflow_config_work,
        actor: artifact.actor,
        plan_guided: !!artifact.plan,
        markdown_working_plan_path: artifact.markdown_working_plan?.working_plan_path ?? null,
        markdown_working_plan_sha256: artifact.markdown_working_plan?.working_plan_sha256 ?? null,
        task_profile: artifact.task_profile,
        profile_selection_source: artifact.profile_selection_source,
        active_profile: artifact.active_profile,
        profile_source: artifact.profile_source,
        runtime_active_profile: artifact.runtime_active_profile,
        runtime_profile_source: artifact.runtime_profile_source,
        profile_policy_snapshot_required: artifact.profile_policy_snapshot_required,
        profile_policy_snapshot_hash: artifact.profile_policy_snapshot?.snapshot_hash ?? null,
        profile_policy_snapshot_config_hash: artifact.profile_policy_snapshot?.config_hash ?? null,
        dirty_workspace_baseline_count: artifact.dirty_workspace_baseline?.changed_files.length || 0,
        dirty_workspace_baseline_sha256: artifact.dirty_workspace_baseline?.changed_files_sha256 || null,
        workflow_config_file_hash_count: Object.keys(artifact.workflow_config_file_hashes || {}).length,
        workflow_config_compatibility_baseline_count: artifact.workflow_config_compatibility_baseline_files.length
    };
}

/** Resolve the metrics path now, so a bad path fails before the entry event. The returned function writes the record. */
export function prepareEntryMetrics(
    repoRoot: string, artifact: TaskModeArtifact, artifactPath: string,
    options: Pick<EnterTaskModeCommandOptions, 'metricsPath' | 'emitMetrics'>
): () => void {
    const metricsPath = options.metricsPath
        ? requireResolvedPath(resolvePathForWrite(options.metricsPath, repoRoot), 'MetricsPath')
        : resolveDefaultMetricsPath(repoRoot);
    return () => appendMetricsIfEnabled(repoRoot, metricsPath, buildTaskModeEntryMetrics(artifact, artifactPath),
        parseBooleanOption(options.emitMetrics, true));
}

/** The entry facts of a TASK_MODE_ENTERED event. The caller adds the artifact path and the approvals it was admitted with. */
export function buildTaskModeEnteredDetails(artifact: TaskModeArtifact, entry: {
    plannedSourceVisibilitySha256: string;
    planHasRequiredValidationCommands: boolean | undefined;
}): Record<string, unknown> {
    return {
        entry_mode: artifact.entry_mode,
        requested_depth: artifact.requested_depth,
        effective_depth: artifact.effective_depth,
        task_summary: artifact.task_summary,
        orchestrator_work: artifact.orchestrator_work,
        workflow_config_work: artifact.workflow_config_work,
        start_banner: artifact.start_banner,
        provider: artifact.provider,
        canonical_source_of_truth: artifact.canonical_source_of_truth,
        execution_provider_source: artifact.execution_provider_source,
        reviewer_capability_level: artifact.reviewer_capability_level,
        reviewer_expected_execution_mode: artifact.reviewer_expected_execution_mode,
        reviewer_fallback_allowed: artifact.reviewer_fallback_allowed,
        reviewer_fallback_reason_required: artifact.reviewer_fallback_reason_required,
        reviewer_subagent_launch_status: artifact.reviewer_subagent_launch_status,
        reviewer_subagent_launch_route: artifact.reviewer_subagent_launch_route,
        reviewer_subagent_launch_reason: artifact.reviewer_subagent_launch_reason,
        reviewer_subagent_launch_remediation: artifact.reviewer_subagent_launch_remediation,
        runtime_identity_status: artifact.runtime_identity_status,
        runtime_identity_violations: artifact.runtime_identity_violations,
        routed_to: artifact.routed_to,
        actor: artifact.actor,
        planned_source_visibility_sha256: entry.plannedSourceVisibilitySha256,
        plan_guided: !!artifact.plan,
        plan_path: artifact.plan?.plan_path ?? null,
        plan_sha256: artifact.plan?.plan_sha256 ?? null,
        ...(typeof entry.planHasRequiredValidationCommands === 'boolean'
            ? { plan_has_required_validation_commands: entry.planHasRequiredValidationCommands } : {}),
        markdown_working_plan_path: artifact.markdown_working_plan?.working_plan_path ?? null,
        markdown_working_plan_sha256: artifact.markdown_working_plan?.working_plan_sha256 ?? null,
        task_profile: artifact.task_profile,
        profile_selection_source: artifact.profile_selection_source,
        active_profile: artifact.active_profile,
        profile_source: artifact.profile_source,
        runtime_active_profile: artifact.runtime_active_profile,
        runtime_profile_source: artifact.runtime_profile_source,
        ...(artifact.profile_policy_snapshot
            ? {
                profile_policy_snapshot_required: true,
                profile_policy_snapshot_hash: artifact.profile_policy_snapshot.snapshot_hash,
                profile_policy_snapshot_config_hash: artifact.profile_policy_snapshot.config_hash
            }
            : {}),
        dirty_workspace_baseline_count: artifact.dirty_workspace_baseline?.changed_files.length || 0,
        dirty_workspace_baseline_sha256: artifact.dirty_workspace_baseline?.changed_files_sha256 || null,
        workflow_config_file_hash_count: Object.keys(artifact.workflow_config_file_hashes || {}).length,
        workflow_config_compatibility_baseline_count: artifact.workflow_config_compatibility_baseline_files.length
    };
}

export function buildEntryPlanCreatedDetails(artifact: TaskModeArtifact, artifactPath: string): Record<string, unknown> {
    return {
        artifact_path: normalizeOptionalPath(artifactPath),
        entry_mode: artifact.entry_mode,
        requested_depth: artifact.requested_depth,
        effective_depth: artifact.effective_depth,
        task_summary: artifact.task_summary,
        start_banner: artifact.start_banner,
        orchestrator_work: artifact.orchestrator_work,
        workflow_config_work: artifact.workflow_config_work,
        provider: artifact.provider,
        canonical_source_of_truth: artifact.canonical_source_of_truth,
        execution_provider_source: artifact.execution_provider_source,
        runtime_identity_status: artifact.runtime_identity_status,
        runtime_identity_violations: artifact.runtime_identity_violations,
        routed_to: artifact.routed_to,
        ...(artifact.profile_policy_snapshot
            ? {
                profile_policy_snapshot_hash: artifact.profile_policy_snapshot.snapshot_hash,
                profile_policy_snapshot_config_hash: artifact.profile_policy_snapshot.config_hash
            }
            : {}),
        plan_guided: !!artifact.plan,
        plan_path: artifact.plan?.plan_path ?? null,
        plan_sha256: artifact.plan?.plan_sha256 ?? null,
        markdown_working_plan_path: artifact.markdown_working_plan?.working_plan_path ?? null,
        markdown_working_plan_sha256: artifact.markdown_working_plan?.working_plan_sha256 ?? null,
        dirty_workspace_baseline_count: artifact.dirty_workspace_baseline?.changed_files.length || 0,
        dirty_workspace_baseline_sha256: artifact.dirty_workspace_baseline?.changed_files_sha256 || null,
        workflow_config_compatibility_baseline_count: artifact.workflow_config_compatibility_baseline_files.length
    };
}

interface TaskModeEntryAdvice {
    foreignChanges: string[];
    profileSuggestion: string[];
}

/** For a first entry: one line for the user about changed files outside the task, and a lighter profile that may suit it. */
function buildTaskModeEntryAdvice(entry: PreparedTaskModeEntry): TaskModeEntryAdvice {
    const { artifact, workspace } = entry;
    const { taskQueueEntry, scope } = entry.admission;
    if (entry.admission.preserveOwnershipBaseline) return { foreignChanges: [], profileSuggestion: [] };
    const adviceFiles = [...new Set([...scope.plannedChangedFiles, ...(artifact.plan?.scope_files ?? [])])];
    const ownFiles = new Set([...adviceFiles, ...selectFilesNamedInTaskRow(workspace.changed_files, taskQueueEntry ?? null)]);
    // Orchestrator work that names no files takes every changed file into its scope, so none is left alone.
    const foreignFiles = artifact.orchestrator_work && adviceFiles.length === 0 ? []
        : workspace.changed_files.filter(file => !ownFiles.has(file));
    const suggestsProfile = !artifact.orchestrator_work && !artifact.workflow_config_work
        && !workspace.changed_files.some(file => adviceFiles.includes(file))
        && artifact.profile_selection_source === 'workspace_active' && artifact.active_profile !== 'fast';
    return {
        foreignChanges: foreignFiles.length > 0 ? [buildForeignChangesNote(foreignFiles.length)] : [],
        profileSuggestion: suggestsProfile && artifact.profile_policy_snapshot
            ? formatFastProfileSuggestion(entry.repoRoot, entry.orchestratorRoot, artifact.task_id, artifact.profile_policy_snapshot,
                adviceFiles, [artifact.task_summary, taskQueueEntry?.title, taskQueueEntry?.notes].filter(Boolean).join('\n'))
            : []
    };
}

/** Says why the unfinished tasks did not stop this one, and which files Garda could not know. */
function formatUnfinishedTasksNote({ besideUnfinishedTasks, artifact }: PreparedTaskModeEntry): string[] {
    const start = besideUnfinishedTasks?.separateFiles;
    if (!start) return [];
    const unknown = start.unknown_scope.join(', ');
    return [`UnfinishedTasksAlongside: ${Object.keys(start.unfinished_tasks).join(', ')}. `
        + (artifact.orchestrator_work || artifact.workflow_config_work
            ? 'The files are separate, so these tasks needed no approval; the operator confirmed only the protected work of this one. '
            : besideUnfinishedTasks.approval
                ? 'Started automatically; the earlier approval for the files shared with '
                    + `${Object.keys(besideUnfinishedTasks.approval.owners).join(', ')} still holds. `
                : 'Started automatically without a known file conflict; no operator approval was needed or recorded. ')
        + 'Leave the changes of these tasks as they are. Reserve each additional file before editing it.'
        + (unknown ? ` The scope of ${unknown} is unknown, so every file changed since its entry and claimed by no task may be its work.` : '')];
}

export function formatTaskModeEntryOutput(entry: PreparedTaskModeEntry, startupReused: boolean): string[] {
    const { repoRoot, artifactPath, artifact } = entry;
    const { routingDecision, scope, planSelection } = entry.admission;
    const advice = buildTaskModeEntryAdvice(entry);
    return [
        'TASK_MODE_ENTERED',
        ...advice.foreignChanges,
        ...(startupReused ? ['StartupEvidence: reused current TASK_ENTRY rules. Handshake and shell smoke run live.'] : []),
        `TaskModeArtifactPath: ${normalizePath(artifactPath)}`,
        ...formatUnfinishedTasksNote(entry),
        `EntryMode: ${artifact.entry_mode}`,
        `RequestedDepth: ${artifact.requested_depth}`,
        `EffectiveDepth: ${artifact.effective_depth}`,
        ...(artifact.start_banner ? [`StartBanner: ${artifact.start_banner}`] : []),
        `OrchestratorWork: ${artifact.orchestrator_work}`,
        `WorkflowConfigWork: ${artifact.workflow_config_work}`,
        ...(routingDecision.provider ? [`Provider: ${routingDecision.provider}`] : []),
        ...(routingDecision.canonicalSourceOfTruth ? [`CanonicalSourceOfTruth: ${routingDecision.canonicalSourceOfTruth}`] : []),
        ...(routingDecision.executionProviderSource ? [`ExecutionProviderSource: ${routingDecision.executionProviderSource}`] : []),
        ...(routingDecision.identityStatus ? [`RuntimeIdentityStatus: ${routingDecision.identityStatus}`] : []),
        ...(routingDecision.routedTo ? [`RoutedTo: ${routingDecision.routedTo}`] : []),
        'ReviewerSubagentLaunchStatus: unknown',
        ...(routingDecision.reviewerSubagentLaunchRoute ? [`ReviewerSubagentLaunchRoute: ${routingDecision.reviewerSubagentLaunchRoute}`] : []),
        planSelection.diagnostic,
        ...(artifact.plan ? [`PlanGuided: true`, `PlanPath: ${artifact.plan.plan_path}`] : [`PlanGuided: false`]),
        ...(artifact.markdown_working_plan
            ? [
                `MarkdownWorkingPlanPath: ${artifact.markdown_working_plan.working_plan_path}`,
                `MarkdownWorkingPlanSha256: ${artifact.markdown_working_plan.working_plan_sha256}`
            ]
            : []),
        ...formatTaskPlanDiagnostics(buildTaskPlanDiagnostics(repoRoot, artifact.task_id, artifact)),
        ...(artifact.profile_selection_source
            ? [`TaskProfile: ${artifact.task_profile || 'default'} (${artifact.profile_selection_source})`]
            : []),
        ...(artifact.active_profile ? [`ActiveProfile: ${artifact.active_profile} (${artifact.profile_source || 'unknown'})`] : []),
        ...advice.profileSuggestion,
        ...(artifact.runtime_active_profile
            ? [`RuntimeActiveProfile: ${artifact.runtime_active_profile} (${artifact.runtime_profile_source || 'unknown'})`]
            : []),
        ...(artifact.profile_policy_snapshot
            ? [`ProfilePolicySnapshotHash: ${artifact.profile_policy_snapshot.snapshot_hash}`]
            : []),
        ...(scope.plannedChangedFiles.length > 0 ? [`PlannedChangedFilesCount: ${scope.plannedChangedFiles.length}`] : []),
        ...(scope.protectedPlannedFiles.length > 0 ? [`PlannedProtectedFilesCount: ${scope.protectedPlannedFiles.length}`] : []),
        `DirtyWorkspaceBaselineCount: ${artifact.dirty_workspace_baseline?.changed_files.length || 0}`,
        `WorkflowConfigCompatibilityBaselineCount: ${artifact.workflow_config_compatibility_baseline_files.length}`
    ];
}
