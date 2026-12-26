import { normalizeOrchestratorStartBanner } from '../../core/orchestrator-start-banner';
import { validateTaskProfilePolicySnapshot } from '../../policy/task-profile-policy-snapshot';
import { normalizePath } from '../shared/helpers';
import { normalizeWorkflowConfigFileHashes } from '../workflow-config/workflow-config-work';
import { normalizeDirtyWorkspaceBaseline } from '../workspace/dirty-worktree-protection';
import { normalizeTaskModePathList } from './task-mode-artifact';
import type {
    TaskModeEvidenceResult,
    TaskModeMarkdownWorkingPlanMetadata,
    TaskModePlanMetadata
} from './task-mode-contracts';

/** The plan attachment recorded by a TASK_MODE_ENTERED event. */
export interface TaskModePlanBinding {
    guided: unknown;
    path: unknown;
    sha256: unknown;
    has_required_validation_commands?: boolean;
}

const RUNTIME_IDENTITY_FIELDS = [
    'canonical_source_of_truth',
    'execution_provider_source',
    'reviewer_capability_level',
    'reviewer_expected_execution_mode',
    'reviewer_fallback_allowed',
    'reviewer_fallback_reason_required',
    'reviewer_subagent_launch_status',
    'reviewer_subagent_launch_route',
    'reviewer_subagent_launch_reason',
    'reviewer_subagent_launch_remediation',
    'runtime_identity_status',
    'runtime_identity_violations'
];

export function declaresRuntimeIdentityMetadata(record: Readonly<Record<string, unknown>>): boolean {
    return RUNTIME_IDENTITY_FIELDS.some((key) => Object.prototype.hasOwnProperty.call(record, key));
}

function optionalText(value: unknown): string | null {
    return String(value || '').trim() || null;
}

function optionalBoolean(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

function optionalRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function createEmptyTaskModeEvidence(taskId: string | null): TaskModeEvidenceResult {
    return {
        task_id: taskId,
        evidence_path: null,
        timeline_artifact_path: null,
        timeline_declares_runtime_identity_metadata: false,
        timeline_declares_start_banner: false,
        timeline_start_banner: null,
        evidence_hash: null,
        declares_runtime_identity_metadata: false,
        identity_backfilled_from_legacy: false,
        evidence_status: 'UNKNOWN',
        evidence_outcome: null,
        evidence_task_id: null,
        evidence_source: null,
        entry_mode: null,
        requested_depth: null,
        effective_depth: null,
        requested_depth_source: null,
        effective_depth_source: null,
        task_summary: null,
        orchestrator_work: null,
        workflow_config_work: null,
        start_banner: null,
        provider: null,
        canonical_source_of_truth: null,
        execution_provider_source: null,
        reviewer_capability_level: null,
        reviewer_expected_execution_mode: null,
        reviewer_fallback_allowed: null,
        reviewer_fallback_reason_required: null,
        reviewer_subagent_launch_status: null,
        reviewer_subagent_launch_route: null,
        reviewer_subagent_launch_reason: null,
        reviewer_subagent_launch_remediation: null,
        runtime_identity_status: null,
        runtime_identity_violations: [],
        routed_to: null,
        plan: null,
        markdown_working_plan: null,
        planned_changed_files: [],
        task_profile: null,
        profile_selection_source: null,
        active_profile: null,
        profile_source: null,
        runtime_active_profile: null,
        runtime_profile_source: null,
        profile_policy_snapshot_required: null,
        profile_policy_snapshot: null,
        profile_policy_snapshot_status: 'MISSING',
        profile_policy_snapshot_hash: null,
        profile_policy_snapshot_config_hash: null,
        profile_policy_snapshot_violations: [],
        timeline_declares_profile_policy_snapshot: false,
        timeline_profile_policy_snapshot_hash: null,
        dirty_workspace_baseline: null,
        workflow_config_file_hashes: null,
        workflow_config_compatibility_baseline_files: []
    };
}

/** Copy who entered the task and how. Older entries lack parts of this and are backfilled by the caller. */
export function applyArtifactIdentity(result: TaskModeEvidenceResult, artifact: Record<string, unknown>): void {
    result.declares_runtime_identity_metadata = declaresRuntimeIdentityMetadata(artifact);
    result.evidence_status = String(artifact.status || '').trim().toUpperCase();
    result.evidence_outcome = String(artifact.outcome || '').trim().toUpperCase();
    result.evidence_task_id = optionalText(artifact.task_id);
    result.evidence_source = optionalText(artifact.event_source);
    result.entry_mode = optionalText(artifact.entry_mode);
    result.task_summary = optionalText(artifact.task_summary);
    result.orchestrator_work = optionalBoolean(artifact.orchestrator_work);
    result.workflow_config_work = optionalBoolean(artifact.workflow_config_work);
    result.start_banner = normalizeOrchestratorStartBanner(artifact.start_banner);
    result.provider = optionalText(artifact.provider);
    result.canonical_source_of_truth = optionalText(artifact.canonical_source_of_truth);
    result.execution_provider_source = optionalText(artifact.execution_provider_source);
    result.reviewer_capability_level = optionalText(artifact.reviewer_capability_level);
    result.reviewer_expected_execution_mode = optionalText(artifact.reviewer_expected_execution_mode);
    result.reviewer_fallback_allowed = optionalBoolean(artifact.reviewer_fallback_allowed);
    result.reviewer_fallback_reason_required = optionalBoolean(artifact.reviewer_fallback_reason_required);
    result.reviewer_subagent_launch_status = optionalText(artifact.reviewer_subagent_launch_status);
    result.reviewer_subagent_launch_route = optionalText(artifact.reviewer_subagent_launch_route);
    result.reviewer_subagent_launch_reason = optionalText(artifact.reviewer_subagent_launch_reason);
    result.reviewer_subagent_launch_remediation = optionalText(artifact.reviewer_subagent_launch_remediation);
    result.runtime_identity_status = optionalText(artifact.runtime_identity_status);
    result.runtime_identity_violations = Array.isArray(artifact.runtime_identity_violations)
        ? artifact.runtime_identity_violations.map((entry) => String(entry || '').trim()).filter(Boolean)
        : [];
    result.routed_to = optionalText(artifact.routed_to);
}

function readPlanAttachment(rawPlan: unknown): TaskModePlanMetadata | null {
    const plan = optionalRecord(rawPlan);
    const planPath = String(plan?.plan_path || '').trim();
    const planSha256 = String(plan?.plan_sha256 || '').trim();
    const planSummary = String(plan?.plan_summary || '').trim();
    if (!plan || !planPath || !planSha256 || !planSummary) return null;
    return { plan_path: planPath, plan_sha256: planSha256, plan_summary: planSummary,
        ...(Array.isArray(plan.scope_files) && plan.scope_files.every(file => typeof file === 'string')
            ? { scope_files: [...plan.scope_files] as string[] } : {}) };
}

/** Attach the artifact's plan when the entry event recorded the same one. Returns the evidence status of a failure. */
export function applyBoundPlan(
    result: TaskModeEvidenceResult, rawPlan: unknown, binding: TaskModePlanBinding | null
): string | null {
    result.plan = readPlanAttachment(rawPlan);
    if (rawPlan != null && !result.plan) return 'EVIDENCE_PLAN_METADATA_INVALID';
    if (!binding) return result.plan ? 'EVIDENCE_PLAN_BINDING_MISSING' : null;
    const bindingMatches = binding.guided === true
        ? !!result.plan && typeof binding.path === 'string' && typeof binding.sha256 === 'string'
            && /^[a-f0-9]{64}$/u.test(binding.sha256)
            && normalizePath(result.plan.plan_path) === normalizePath(binding.path)
            && result.plan.plan_sha256 === binding.sha256
        : binding.guided === false && rawPlan == null
            && binding.path == null && binding.sha256 == null;
    if (!bindingMatches) return 'EVIDENCE_PLAN_BINDING_MISMATCH';
    if (result.plan && binding.has_required_validation_commands !== undefined) {
        result.plan.has_required_validation_commands = binding.has_required_validation_commands;
    }
    return null;
}

function readMarkdownWorkingPlan(rawPlan: unknown): TaskModeMarkdownWorkingPlanMetadata | null {
    const plan = optionalRecord(rawPlan);
    const format = String(plan?.format || '').trim();
    const workingPlanPath = String(plan?.working_plan_path || '').trim();
    const workingPlanSha256 = String(plan?.working_plan_sha256 || '').trim();
    if (!plan || format !== 'markdown' || !workingPlanPath || !workingPlanSha256) return null;
    const byteCount = Number(plan.byte_count);
    return {
        format,
        working_plan_path: workingPlanPath,
        working_plan_sha256: workingPlanSha256,
        byte_count: Number.isFinite(byteCount) ? Math.max(0, Math.trunc(byteCount)) : 0
    };
}

function applyArtifactProfile(result: TaskModeEvidenceResult, artifact: Record<string, unknown>): void {
    result.task_profile = optionalText(artifact.task_profile);
    result.profile_selection_source = optionalText(artifact.profile_selection_source);
    result.active_profile = optionalText(artifact.active_profile);
    result.profile_source = optionalText(artifact.profile_source);
    result.runtime_active_profile = optionalText(artifact.runtime_active_profile);
    result.runtime_profile_source = optionalText(artifact.runtime_profile_source);
    result.profile_policy_snapshot_required = optionalBoolean(artifact.profile_policy_snapshot_required);
    const snapshotValidation = validateTaskProfilePolicySnapshot(artifact.profile_policy_snapshot);
    result.profile_policy_snapshot_status = snapshotValidation.status;
    result.profile_policy_snapshot = snapshotValidation.snapshot;
    result.profile_policy_snapshot_hash = snapshotValidation.snapshot?.snapshot_hash || null;
    result.profile_policy_snapshot_config_hash = snapshotValidation.snapshot?.config_hash || null;
    result.profile_policy_snapshot_violations = snapshotValidation.violations;
}

function applyArtifactDepth(result: TaskModeEvidenceResult, artifact: Record<string, unknown>): void {
    const { requested_depth: requestedDepth, effective_depth: effectiveDepth } = artifact;
    if (typeof requestedDepth === 'number' && Number.isInteger(requestedDepth)) {
        result.requested_depth = requestedDepth;
    }
    if (typeof effectiveDepth === 'number' && Number.isInteger(effectiveDepth)) {
        result.effective_depth = effectiveDepth;
    }
    const requestedDepthSource = String(artifact.requested_depth_source || '').trim();
    if (
        requestedDepthSource === 'explicit'
        || requestedDepthSource === 'profile_default'
        || requestedDepthSource === 'legacy_default'
    ) {
        result.requested_depth_source = requestedDepthSource;
    }
    const effectiveDepthSource = String(artifact.effective_depth_source || '').trim();
    if (effectiveDepthSource === 'explicit' || effectiveDepthSource === 'requested_depth') {
        result.effective_depth_source = effectiveDepthSource;
    }
}

/** Copy the scope, profile and workspace baseline the entry pinned. */
export function applyArtifactScope(result: TaskModeEvidenceResult, artifact: Record<string, unknown>, repoRoot: string): void {
    result.markdown_working_plan = readMarkdownWorkingPlan(artifact.markdown_working_plan);
    result.planned_changed_files = normalizeTaskModePathList(artifact.planned_changed_files);
    applyArtifactProfile(result, artifact);
    result.dirty_workspace_baseline = normalizeDirtyWorkspaceBaseline(artifact.dirty_workspace_baseline, repoRoot);
    result.workflow_config_file_hashes = normalizeWorkflowConfigFileHashes(artifact.workflow_config_file_hashes);
    result.workflow_config_compatibility_baseline_files = normalizeTaskModePathList(artifact.workflow_config_compatibility_baseline_files);
    applyArtifactDepth(result, artifact);
}
