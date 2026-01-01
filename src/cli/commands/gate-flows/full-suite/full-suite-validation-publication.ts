import { isValidationEnvironmentFailure } from '../../../../core/validation-environment-failure';
import {
    formatFullSuiteValidationResult,
    reportsZeroTests,
    type FullSuiteValidationResult
} from '../../../../gates/full-suite/full-suite-validation';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import type { FullSuiteValidationCommandResult, TaskTestEvidenceTarget } from './full-suite-validation-flow-types';
import { writeArtifactThenEmitMandatoryFullSuiteEvent } from './full-suite-validation-lifecycle';

async function publish(
    target: TaskTestEvidenceTarget,
    result: FullSuiteValidationResult,
    details: Record<string, unknown>
): Promise<void> {
    if (result.cancelled) details.cancelled = true;
    await writeArtifactThenEmitMandatoryFullSuiteEvent(
        target.repoRoot, target.eventsRoot, target.taskId, target.artifactPath, result.status, result, details
    );
}

function unexecutedEventDetails(
    target: TaskTestEvidenceTarget,
    result: FullSuiteValidationResult,
    auditDetails: Pick<FullSuiteValidationResult, 'out_of_scope_audit_verdict'> | null
): Record<string, unknown> {
    return {
        status: result.status,
        enabled: result.enabled,
        command: result.command,
        placement: result.placement,
        exit_code: result.exit_code,
        timed_out: result.timed_out,
        preflight_path: target.cycleBinding.preflight_path,
        artifact_path: gateHelpers.normalizePath(target.artifactPath),
        cycle_binding: result.cycle_binding,
        ...auditDetails,
        violations: result.violations,
        warnings: result.warnings
    };
}

/** Publish a FAILED result for a command that was not executed. */
export async function publishTaskTestRefusal(
    target: TaskTestEvidenceTarget,
    result: FullSuiteValidationResult,
    auditDetails: Pick<FullSuiteValidationResult, 'out_of_scope_audit_verdict'> | null = null
): Promise<FullSuiteValidationCommandResult> {
    await publish(target, result, unexecutedEventDetails(target, result, auditDetails));
    return { outputText: `${formatFullSuiteValidationResult(result)}\n`, exitCode: EXIT_GATE_FAILURE };
}

export async function publishTaskTestNotRequired(
    target: TaskTestEvidenceTarget,
    result: FullSuiteValidationResult
): Promise<FullSuiteValidationCommandResult> {
    await publish(target, result, {
        status: result.status,
        enabled: result.enabled,
        command: result.command,
        placement: result.placement,
        required: result.required,
        skip_reason: result.skip_reason,
        preflight_path: target.cycleBinding.preflight_path,
        artifact_path: gateHelpers.normalizePath(target.artifactPath),
        cycle_binding: result.cycle_binding
    });
    return { outputText: `${formatFullSuiteValidationResult(result)}\n`, exitCode: 0 };
}

export async function publishReboundTaskTest(
    target: TaskTestEvidenceTarget,
    result: FullSuiteValidationResult
): Promise<FullSuiteValidationCommandResult> {
    await publish(target, result, {
        ...unexecutedEventDetails(target, result, { out_of_scope_audit_verdict: result.out_of_scope_audit_verdict }),
        output_retention: result.output_retention,
        reused_existing_evidence: true
    });
    return {
        outputText:
            `${formatFullSuiteValidationResult(result)}\n`
            + 'Rebound existing task-test evidence to the current compile/preflight cycle without rerunning the configured command.\n',
        exitCode: 0
    };
}

/** Publish the refusal of an executed run whose final authority check failed. */
export async function publishExecutedTaskTestRefusal(
    target: TaskTestEvidenceTarget,
    result: FullSuiteValidationResult
): Promise<FullSuiteValidationCommandResult> {
    await publish(target, result, {
        status: result.status,
        enabled: result.enabled,
        command: result.command,
        placement: result.placement,
        exit_code: result.exit_code,
        timed_out: result.timed_out,
        preflight_path: target.cycleBinding.preflight_path,
        artifact_path: gateHelpers.normalizePath(target.artifactPath),
        output_artifact_path: result.output_artifact_path,
        duration_ms: result.duration_ms,
        duration_history_comparison: result.duration_history_comparison,
        timeout_forecast: result.timeout_forecast,
        cycle_binding: result.cycle_binding,
        authority_refused: true,
        out_of_scope_failure_detected: result.out_of_scope_failure_detected,
        out_of_scope_audit_verdict: result.out_of_scope_audit_verdict,
        out_of_scope_failure_refs: result.out_of_scope_failure_refs,
        violations: result.violations,
        warnings: result.warnings,
        output_telemetry: result.output_telemetry,
        output_retention: result.output_retention,
        timeout_policy: result.timeout_policy,
        failure_evidence: result.failure_evidence
    });
    return { outputText: `${formatFullSuiteValidationResult(result)}\n`, exitCode: EXIT_GATE_FAILURE };
}

export async function publishExecutedTaskTest(
    target: TaskTestEvidenceTarget,
    result: FullSuiteValidationResult,
    outputLines: readonly string[],
    outputTruncated: boolean
): Promise<FullSuiteValidationCommandResult> {
    await publish(target, result, {
        status: result.status,
        enabled: result.enabled,
        command: result.command,
        placement: result.placement,
        exit_code: result.exit_code,
        ...(result.status === 'PASSED' && reportsZeroTests(outputLines) ? { reported_zero_tests: true } : {}),
        ...(outputTruncated ? { output_truncated: true } : {}),
        timed_out: result.timed_out,
        preflight_path: target.cycleBinding.preflight_path,
        artifact_path: gateHelpers.normalizePath(target.artifactPath),
        output_artifact_path: result.output_artifact_path,
        duration_ms: result.duration_ms,
        duration_history_comparison: result.duration_history_comparison,
        timeout_forecast: result.timeout_forecast,
        cycle_binding: result.cycle_binding,
        out_of_scope_audit_verdict: result.out_of_scope_audit_verdict,
        ...(result.in_scope_failure_detected ? { in_scope_failure_detected: true } : {}),
        ...(result.status === 'FAILED' ? { environment_failure: !result.in_scope_failure_detected
            && isValidationEnvironmentFailure(result.timed_out, [...result.failure_chunks.flat(), ...result.violations]) } : {}),
        out_of_scope_failure_detected: result.out_of_scope_failure_detected,
        out_of_scope_failure_policy: result.out_of_scope_failure_policy,
        out_of_scope_failure_refs: result.out_of_scope_failure_refs,
        violations: result.violations,
        warnings: result.warnings,
        output_telemetry: result.output_telemetry,
        output_retention: result.output_retention,
        timeout_policy: result.timeout_policy,
        failure_evidence: result.failure_evidence,
        ...(result.reused_intermediate_executions ? { reused_intermediate_executions: result.reused_intermediate_executions } : {}),
        ...(result.reused_intermediate_execution ? { reused_intermediate_execution: result.reused_intermediate_execution } : {})
    });
    const reused = result.reused_intermediate_executions
        ?? (result.reused_intermediate_execution ? [result.reused_intermediate_execution] : []);
    return {
        outputText: `${formatFullSuiteValidationResult(result)}\n`
            + reused.map(run => `Reused the passing intermediate run ${run.artifact_path} `
                + `(sha256 ${run.artifact_sha256}) of the selected command instead of executing it again.\n`).join(''),
        exitCode: result.status === 'FAILED' ? EXIT_GATE_FAILURE : 0
    };
}
