import type {
    FullSuiteValidationConfig,
    FullSuiteValidationCycleBinding,
    FullSuiteValidationResult
} from '../../../../gates/full-suite/full-suite-validation';
import type { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import {
    getCurrentWorkflowConfigChanges,
    getWorkflowConfigWorkViolations
} from '../../../../gates/workflow-config/workflow-config-work';

type TaskModeEvidence = ReturnType<typeof getTaskModeEvidence>;

/** Compare the current workflow config with `baseline`; a later check of the same run continues from the returned one. */
export function inspectWorkflowConfigAuthority(
    repoRoot: string,
    taskModeEvidence: TaskModeEvidence,
    baseline: TaskModeEvidence['workflow_config_file_hashes'],
    phaseLabel: string
) {
    const changes = getCurrentWorkflowConfigChanges(repoRoot, baseline, { allowProtectedManifestFallback: false });
    return {
        baseline: changes.baseline_file_hashes,
        scanError: changes.scan_error,
        violations: getWorkflowConfigWorkViolations({
            repoRoot,
            changedFiles: changes.changed_files,
            taskModeEvidence,
            phaseLabel,
            baselineFileHashes: changes.baseline_file_hashes,
            currentFileHashes: changes.current_file_hashes
        })
    };
}

export function buildWorkflowConfigWorkBlockedResult(
    config: FullSuiteValidationConfig,
    cycleBinding: FullSuiteValidationCycleBinding,
    violations: string[],
    scanError: string | null
): FullSuiteValidationResult {
    return {
        status: 'FAILED',
        enabled: config.enabled,
        command: config.command,
        placement: config.placement,
        exit_code: null,
        timed_out: false,
        output_artifact_path: null,
        compact_summary: ['Workflow config change is not authorized for this task mode.'],
        failure_chunks: [],
        out_of_scope_failure_policy: config.out_of_scope_failure_policy,
        out_of_scope_failure_detected: false,
        out_of_scope_audit_verdict: 'NOT_APPLICABLE',
        violations,
        warnings: scanError ? [`Workflow config workspace scan warning: ${scanError}`] : [],
        cycle_binding: cycleBinding
    };
}
