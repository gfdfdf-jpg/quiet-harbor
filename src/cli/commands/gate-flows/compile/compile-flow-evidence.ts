import { inspectValidationCommand } from '../../../../core/validation-command-contract';
import type { TaskStubSignal } from '../../../../core/task-stub-signals';
import { getCompileCommandContractHints } from '../../../../gates/compile/compile-command-contract';
import type { classifyCompileInfraRecoveryHint } from '../../../../gates/compile/compile-infra-recovery-hints';
import type { CompileGeneratedProtectedArtifactEvidence } from '../../../../gates/protected-control-plane/compile-generated-protected-artifacts';
import { buildDomainScopeFingerprints } from '../../../../gates/scope/domain-scope-fingerprints';
import { normalizeOptionalPath } from '../../../gate-cli/gates-artifacts';
import type { CompileCommandSelection } from './compile-flow-command-selection';
import type { CompileCommandExecutionSummary, CompileOutputPresentation } from './compile-flow-execution-retention';
import type { CompileScopeFacts } from './compile-flow-scope-admission';

function buildPreflightEvidence({ preflightPath, preflightHash, preflightContext }: CompileScopeFacts): Record<string, unknown> {
    return {
        preflight_path: normalizeOptionalPath(preflightPath),
        preflight_hash_sha256: preflightHash,
        preflight_detection_source: preflightContext ? preflightContext.detection_source : null,
        preflight_include_untracked: preflightContext ? !!preflightContext.include_untracked : null,
        preflight_changed_files_count: preflightContext ? preflightContext.changed_files_count : null,
        preflight_changed_lines_total: preflightContext ? preflightContext.changed_lines_total : null,
        preflight_changed_files_sha256: preflightContext ? preflightContext.changed_files_sha256 : null,
        preflight_scope_sha256: preflightContext ? preflightContext.scope_sha256 : null,
        preflight_scope_content_sha256: preflightContext ? preflightContext.scope_content_sha256 : null
    };
}

function buildWorkspaceEvidence(repoRoot: string, workspaceSnapshot: CompileScopeFacts['workspaceSnapshot']): Record<string, unknown> {
    return {
        scope_detection_source: workspaceSnapshot ? workspaceSnapshot.detection_source : null,
        scope_use_staged: workspaceSnapshot ? !!workspaceSnapshot.use_staged : null,
        scope_include_untracked: workspaceSnapshot ? !!workspaceSnapshot.include_untracked : null,
        scope_authorized_files: workspaceSnapshot ? workspaceSnapshot.authorized_files : [],
        scope_authorized_files_count: workspaceSnapshot ? workspaceSnapshot.authorized_files_count : 0,
        scope_authorized_files_sha256: workspaceSnapshot ? workspaceSnapshot.authorized_files_sha256 : null,
        scope_changed_files: workspaceSnapshot ? workspaceSnapshot.changed_files : [],
        scope_changed_files_count: workspaceSnapshot ? workspaceSnapshot.changed_files_count : 0,
        scope_changed_lines_total: workspaceSnapshot ? workspaceSnapshot.changed_lines_total : 0,
        scope_changed_files_sha256: workspaceSnapshot ? workspaceSnapshot.changed_files_sha256 : null,
        scope_content_sha256: workspaceSnapshot ? workspaceSnapshot.scope_content_sha256 : null,
        scope_sha256: workspaceSnapshot ? workspaceSnapshot.scope_sha256 : null,
        scope_git_change_classification: workspaceSnapshot ? workspaceSnapshot.git_change_classification : null,
        domain_scope_fingerprints: workspaceSnapshot ? buildDomainScopeFingerprints({
            repoRoot,
            detectionSource: workspaceSnapshot.detection_source,
            includeUntracked: !!workspaceSnapshot.include_untracked,
            changedFiles: workspaceSnapshot.changed_files
        }) : null
    };
}

/** The context shared by the compile event, metrics and evidence artifact. Key order is part of the artifact. */
export function buildCompileGateContext(input: {
    repoRoot: string;
    scope: CompileScopeFacts;
    selection: CompileCommandSelection;
    execution: CompileCommandExecutionSummary;
    presentation: CompileOutputPresentation;
    inputFingerprint?: string;
    compileStartTaskSequence: number | null;
    generatedArtifacts: CompileGeneratedProtectedArtifactEvidence | null;
    stubSignals: TaskStubSignal[];
    infraRecoveryHint: ReturnType<typeof classifyCompileInfraRecoveryHint>;
    evidencePath: string;
    outputPath: string;
    outputFiltersPath: string;
    durationMs: number;
    exitCode: number;
}): Record<string, unknown> {
    const { scope, selection, execution, presentation, stubSignals } = input;
    const { effectiveProfile } = presentation;
    const manifestEvidence = scope.protectedManifestGuard?.manifest_evidence;
    return {
        commands_path: null,
        workflow_config_path: normalizeOptionalPath(selection.workflowConfigPath),
        compile_command_source: selection.source,
        ...(selection.declaration ? { compile_declaration: selection.declaration } : {}),
        compile_applicability: selection.applicability,
        compile_start_task_sequence: input.compileStartTaskSequence,
        ...(input.inputFingerprint ? { compile_inputs_sha256: input.inputFingerprint } : {}),
        compile_commands: selection.commands,
        compile_command: selection.commands.length > 0 ? selection.commands[0] : null,
        ...buildPreflightEvidence(scope),
        task_mode: scope.taskModeEvidence,
        rule_pack: scope.rulePackEvidence,
        post_preflight_sequence: scope.postPreflightSequence,
        ...buildWorkspaceEvidence(input.repoRoot, scope.workspaceSnapshot),
        dirty_workspace_protection: scope.dirtyWorkspaceDrift,
        protected_manifest: manifestEvidence ? {
            status: manifestEvidence.status,
            manifest_path: manifestEvidence.manifest_path,
            changed_files: manifestEvidence.changed_files
        } : null,
        compile_generated_protected_artifacts: input.generatedArtifacts,
        evidence_path: normalizeOptionalPath(input.evidencePath),
        compile_output_path: presentation.retainCompileOutput ? normalizeOptionalPath(input.outputPath) : null,
        compile_output_retention: presentation.compileOutputRetention,
        output_filters_path: normalizeOptionalPath(input.outputFiltersPath),
        command_kind: effectiveProfile.kind,
        command_descriptors: selection.commands.map(command => inspectValidationCommand(command, 'compile', { allowConjunction: true }).descriptor),
        command_admission_hints: selection.commands.map(command => getCompileCommandContractHints(command)),
        command_filter_strategy: effectiveProfile.strategy,
        command_profile_label: effectiveProfile.label,
        selected_output_profile: presentation.selectedOutputProfile,
        selected_budget_tier: presentation.filteredOutput.budget_tier ?? null,
        selected_command_index: execution.selectedCommandIndex,
        selected_invocation_index: execution.selectedInvocationIndex,
        selected_invocation_executable: execution.selectedInvocationExecutable,
        invocation_executions: execution.invocationExecutions.map(invocation => ({ command_index: invocation.commandIndex,
            invocation_index: invocation.invocationIndex, executable: invocation.executable, argv: invocation.argv,
            exit_code: invocation.exitCode, execution_error: invocation.executionError ?? null,
            timed_out: invocation.timedOut, cancelled: invocation.cancelled })),
        compile_output_lines: execution.outputLines.length,
        compile_output_warning_lines: execution.warningCount,
        compile_output_error_lines: execution.errorCount,
        ...(stubSignals.length ? { stub_signals: stubSignals } : {}),
        infra_recovery_hint: input.infraRecoveryHint,
        duration_ms: input.durationMs,
        exit_code: input.exitCode,
        command_policy_audits: execution.commandAudits,
        command_policy_warning_count: execution.commandAudits.reduce((sum, a) => sum + a.warning_count, 0),
        plan_drift: scope.planDrift,
        ...presentation.outputTelemetry
    };
}
