import { getCurrentIntermediateTestTargets } from './intermediate-command-scope';
import { isValidationEnvironmentFailure } from '../../../../core/validation-environment-failure';
import { createHash } from 'node:crypto';
import { authenticateLocalCommitWorkflowAudit, resolveLocalCommitAvailability } from '../../../../core/auth/local-commit-availability';
import type { IntermediateExecutionPreflightCapture } from '../../../../core/intermediate-execution-preflight-identity';
import type { IntermediateSelectionBinding } from '../../../../core/intermediate-selected-cases';
import type { ValidationCommandDescriptor } from '../../../../core/validation-command-contract';
import type { ValidationReportEvidenceBinding } from '../../../../core/validation-report-contract';
import type { appendMandatoryTaskEvent, appendTaskEventAsync } from '../../../../gate-runtime/task-events-io';
import type { buildOutputTelemetry } from '../../../../gate-runtime/token-telemetry';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { EXIT_SUCCESS } from '../../../exit-codes';
import type { CommandInvocationExecution } from '../../../gate-cli/gates-subprocess';
import type { ObservedIntermediateExecution } from './intermediate-command-execution';
import type { AdmittedIntermediateCommand, IntermediateCommandRequest, IntermediateCommandSource } from './intermediate-command-request';
import {
    compositionAuthenticationError,
    observeCompositionAuthority,
    type IntermediateCompositionAuthority,
    type IntermediateSourceComposition
} from './intermediate-source-composition';

export type IntermediateCommandStatus = 'PASSED' | 'FAILED' | 'EXPECTED_FAILURE' | 'UNEXPECTED_PASS' | 'PENDING_REVIEW';

export interface IntermediateCommandRecord {
    command_descriptor: ValidationCommandDescriptor;
    schema_version: 1;
    event_source: 'native-intermediate-command';
    generated_utc: string;
    task_id: string;
    command_source: IntermediateCommandSource;
    command: string;
    status: IntermediateCommandStatus;
    exit_code: number;
    expected_failure?: true;
    expected_failure_targets?: string[];
    test_scope_sha256?: string;
    timed_out?: boolean;
    cancelled?: boolean;
    termination_signal?: NodeJS.Signals;
    output_truncated?: boolean;
    output_sink_error?: string;
    timeout_ms?: number;
    duration_ms: number;
    output_artifact: string;
    output_artifact_sha256: string;
    output_artifact_size_bytes: number;
    output_encoding?: 'base64-streams';
    report_evidence?: ValidationReportEvidenceBinding;
    report_violations?: string[];
    preflight_path?: string;
    preflight_sha256?: string;
    execution_preflight?: IntermediateExecutionPreflightCapture;
    coverage_contract_sha256?: string;
    output_telemetry: ReturnType<typeof buildOutputTelemetry>;
    source_composition: IntermediateSourceComposition;
    local_commit_authentication?: Record<string, string>;
    source_authentication_error?: string;
    scope_content_sha256_before?: string;
    scope_content_sha256_after?: string | null;
    scope_observation_error?: string;
    execution_id?: string;
    validation_inputs_sha256?: string;
    environment_failure?: boolean;
    selected_case_binding?: IntermediateSelectionBinding;
    invocations?: CommandInvocationExecution[];
}

export function buildIntermediateCommandRecord(input: {
    request: IntermediateCommandRequest;
    admission: AdmittedIntermediateCommand;
    execution: ObservedIntermediateExecution;
    status: IntermediateCommandStatus;
    output: { path: string; sha256: string; sizeBytes: number };
    telemetry: ReturnType<typeof buildOutputTelemetry>;
}): IntermediateCommandRecord {
    const { request, admission: { descriptor, nativeScope }, execution, output } = input;
    const { result, reports, reportEvidence, selectionBinding, nativeScopeAfter } = execution;
    return {
        schema_version: 1,
        event_source: 'native-intermediate-command',
        generated_utc: new Date().toISOString(),
        task_id: request.taskId,
        command_source: request.commandSource,
        command: request.command,
        command_descriptor: descriptor,
        status: input.status,
        exit_code: result.exitCode,
        timed_out: result.timedOut,
        cancelled: result.cancelled,
        ...(result.terminationSignal ? { termination_signal: result.terminationSignal } : {}),
        output_truncated: result.outputTruncated === true,
        ...(result.sinkError !== undefined ? { output_sink_error: result.sinkError } : {}),
        invocations: result.invocations,
        ...(result.exitCode !== 0 && isValidationEnvironmentFailure(result.timedOut, result.outputLines) ? { environment_failure: true } : {}),
        ...(execution.validationInputs ? { validation_inputs_sha256: execution.validationInputs } : {}),
        ...(selectionBinding ? { execution_id: execution.executionId, selected_case_binding: selectionBinding } : {}),
        ...(request.expectFailure ? {
            expected_failure: true as const,
            expected_failure_targets: selectionBinding && input.status === 'PENDING_REVIEW'
                ? getCurrentIntermediateTestTargets(request.repoRoot, request.command, nativeScope.changed_files, selectionBinding.before)
                : undefined,
            test_scope_sha256: request.testScopeSha256,
        } : {}),
        ...(result.timedOut ? { timeout_ms: request.timeoutMs } : {}),
        duration_ms: execution.durationMs,
        output_artifact: output.path,
        output_artifact_sha256: output.sha256,
        output_artifact_size_bytes: output.sizeBytes,
        ...(reportEvidence ? { output_encoding: 'base64-streams' as const,
            report_evidence: reportEvidence, report_violations: reports!.violations } : {}),
        ...(request.preflightPath ? { preflight_path: gateHelpers.normalizePath(request.preflightPath) } : {}),
        ...(request.preflightSha256 ? { preflight_sha256: request.preflightSha256 } : {}),
        ...(nativeScope.execution_preflight ? { execution_preflight: { schema_version: 1 as const,
            before: nativeScope.execution_preflight, after: nativeScopeAfter?.execution_preflight ?? null } } : {}),
        ...(request.coverageContractSha256 ? { coverage_contract_sha256: request.coverageContractSha256 } : {}),
        output_telemetry: input.telemetry,
        source_composition: execution.sourceComposition,
        ...(nativeScope.scope_content_sha256 ? {
            scope_content_sha256_before: nativeScope.scope_content_sha256,
            scope_content_sha256_after: execution.keptPreflight
                ? nativeScopeAfter?.scope_content_sha256 ?? null : null,
            ...(nativeScopeAfter?.error ? { scope_observation_error: nativeScopeAfter.error } : {})
        } : {}),
    };
}

export function authenticateSuccessfulCompositionRecord(
    repoRoot: string, record: IntermediateCommandRecord, actualOutput: string, before: IntermediateCompositionAuthority
): IntermediateCommandRecord {
    if (record.status !== 'PASSED' || record.exit_code !== EXIT_SUCCESS || record.expected_failure === true
        || record.timed_out !== false || record.cancelled !== false
        || record.source_composition.status !== 'STABLE_CLEAN'
        || record.output_artifact_sha256 !== createHash('sha256').update(actualOutput).digest('hex')
        || record.output_artifact_size_bytes !== Buffer.byteLength(actualOutput)) return record;
    if (!before.stamp) return before.error ? { ...record, source_authentication_error: before.error } : record;
    try {
        if (!resolveLocalCommitAvailability(repoRoot).enabled) return record;
        const authenticated = authenticateLocalCommitWorkflowAudit(repoRoot, { ...record }, false);
        const after = observeCompositionAuthority(repoRoot);
        if (after.stamp !== before.stamp) {
            return after.error ? { ...record, source_authentication_error: after.error } : record;
        }
        return authenticated;
    } catch (error: unknown) {
        // Optional proof authentication never changes the actual command outcome.
        return { ...record, source_authentication_error: compositionAuthenticationError(error) };
    }
}

export async function persistCommandEvent(
    repoRoot: string,
    record: IntermediateCommandRecord,
    artifact: { path: string; sha256: string },
    eventsRoot: string | undefined,
    append: typeof appendTaskEventAsync | typeof appendMandatoryTaskEvent,
): Promise<void> {
    const { command_source: commandSource, command, status } = record;
    const expectedFailure = record.expected_failure === true;
    const eventType = expectedFailure
        ? 'TEST_FIRST_EXPECTED_FAILURE_RECORDED'
        : 'INTERMEDIATE_COMMAND_RUN';
    const outcome = expectedFailure
        ? (status === 'PENDING_REVIEW' ? 'PENDING' : status === 'EXPECTED_FAILURE' ? 'PASS' : 'FAIL')
        : status;
    await append(
        gateHelpers.joinOrchestratorPath(repoRoot, ''),
        record.task_id,
        eventType,
        outcome,
        expectedFailure
            ? status === 'PENDING_REVIEW' ? 'Test-first execution retained; the ordinary post-implementation review must verify assertion semantics alongside current GREEN.'
                : `Test-first ${commandSource} expected failure ${status === 'EXPECTED_FAILURE' ? 'recorded' : 'not reproduced'}.`
            : `Intermediate ${commandSource} command ${status.toLowerCase()}.`,
        {
            command_source: commandSource,
            command,
            artifact_path: artifact.path,
            artifact_sha256: artifact.sha256,
            output_artifact_path: record.output_artifact,
            output_artifact_sha256: record.output_artifact_sha256,
            output_artifact_size_bytes: record.output_artifact_size_bytes,
            ...(record.report_evidence ? { output_encoding: record.output_encoding,
                report_evidence: record.report_evidence, report_violations: record.report_violations } : {}),
            ...(record.preflight_path ? { preflight_path: record.preflight_path } : {}),
            ...(record.preflight_sha256 ? { preflight_sha256: record.preflight_sha256 } : {}),
            ...(record.execution_preflight ? { execution_preflight: record.execution_preflight } : {}),
            ...(record.coverage_contract_sha256 ? { coverage_contract_sha256: record.coverage_contract_sha256 } : {}),
            ...(record.scope_content_sha256_before ? {
                scope_content_sha256_before: record.scope_content_sha256_before,
                scope_content_sha256_after: record.scope_content_sha256_after
            } : {}),
            output_telemetry: record.output_telemetry,
            exit_code: record.exit_code,
            ...(record.termination_signal ? { termination_signal: record.termination_signal } : {}),
            output_truncated: record.output_truncated === true,
            ...(record.output_sink_error !== undefined ? { output_sink_error: record.output_sink_error } : {}),
            duration_ms: record.duration_ms,
            source_composition_sha256: createHash('sha256').update(JSON.stringify(record.source_composition)).digest('hex'),
            ...(status === 'FAILED' ? { timed_out: record.timed_out, cancelled: record.cancelled,
                environment_failure: record.environment_failure === true,
                command_executed: !!record.invocations?.some(run => !run.executionError && !run.cancelled && !run.timedOut
                    && typeof run.exitCode === 'number' && run.exitCode !== 0) } : {}),
            ...(record.validation_inputs_sha256 ? { validation_inputs_sha256: record.validation_inputs_sha256 } : {}),
            ...(record.selected_case_binding ? { execution_id: record.execution_id,
                selected_case_binding: record.selected_case_binding } : {}),
            ...(expectedFailure ? {
                expected_failure: true,
                recorded_status: status,
                expected_failure_targets: record.expected_failure_targets,
                test_scope_sha256: record.test_scope_sha256,
                timed_out: record.timed_out === true,
                cancelled: record.cancelled === true
            } : {}),
        },
        {
            actor: 'gate',
            eventsRoot,
        },
    );
}
