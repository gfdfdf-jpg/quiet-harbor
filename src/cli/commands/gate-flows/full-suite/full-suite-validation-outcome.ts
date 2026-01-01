import * as fs from 'node:fs';
import { redactSecretText } from '../../../../core/redaction';
import { validationDigest } from '../../../../core/project-validation-identity';
import type { TaskValidationPlan } from '../../../../core/task-validation-plan';
import {
    buildRawOutputRetentionEvidence,
    serializeCapturedOutputLines
} from '../../../../gate-runtime/output-log-retention';
import { getFullSuiteTestSelectionViolations } from '../../../../gates/full-suite/full-suite-test-selection';
import { buildFullSuiteTimeoutPolicyEvidence } from '../../../../gates/full-suite/full-suite-timeout-policy';
import {
    buildFullSuiteDurationHistoryComparison,
    buildFullSuiteTimeoutForecast,
    buildFullSuiteValidationOutputTelemetry,
    buildValidationResult,
    persistFullSuiteFailureEvidence,
    recordFullSuiteValidationDuration,
    type FullSuiteCommandProvenance,
    type FullSuiteValidationConfig,
    type FullSuiteValidationResult
} from '../../../../gates/full-suite/full-suite-validation';
import { loadTaskFullSuiteConfig, STALE_TASK_TEST_SELECTION } from '../../../../gates/full-suite/task-full-suite-config';
import type { ReusedIntermediateTaskTestExecution } from '../../../../gates/full-suite/task-test-intermediate-reuse';
import * as gateHelpers from '../../../../gates/shared/helpers';
import type { TaskTestExecution } from './full-suite-validation-execution';
import type { TaskTestEvidenceTarget } from './full-suite-validation-flow-types';
import { shouldOmitSuccessfulFullSuiteOutput } from './full-suite-validation-output-retention';
import { buildWorkflowConfigWorkBlockedResult } from './full-suite-validation-workflow-config';

/** A finished execution with its redacted output, bound to the file that retains it. */
export interface FinishedTaskTestRun extends TaskTestExecution {
    durationMs: number;
    rawOutputText: string;
    outputArtifactPath: string;
}

export function finishTaskTestRun(
    execution: TaskTestExecution,
    startedAtMs: number,
    outputArtifactPath: string
): FinishedTaskTestRun {
    const durationMs = Math.max(1, Date.now() - startedAtMs);
    const outputLines = execution.outputLines.map((line) => redactSecretText(line));
    return { ...execution, durationMs, outputLines, rawOutputText: serializeCapturedOutputLines(outputLines), outputArtifactPath };
}

/** Judge the process outcome. Adapter observations and declared reports are warnings and never revoke a PASS. */
export function buildExecutedTaskTestResult(input: {
    target: TaskTestEvidenceTarget;
    config: FullSuiteValidationConfig;
    plan: TaskValidationPlan;
    provenance: FullSuiteCommandProvenance;
    changedFiles: string[];
    selectedTargets: string[];
    run: FinishedTaskTestRun;
    reusedRuns: ReusedIntermediateTaskTestExecution[];
}): FullSuiteValidationResult {
    const { target: { repoRoot, taskId, cycleBinding }, config, plan, changedFiles, run, reusedRuns } = input;
    const result = buildValidationResult(
        config,
        run.exitCode,
        run.timedOut,
        run.outputLines,
        run.outputArtifactPath,
        [...new Set([...changedFiles, ...input.selectedTargets])],
        cycleBinding,
        repoRoot
    );
    result.command_provenance = input.provenance;
    if (run.launchFailed) result.command_executed = false;
    if (run.cancelled) result.cancelled = true;
    if (run.exitCode !== 0 || run.timedOut || run.cancelled) {
        result.status = 'FAILED';
        if (!result.violations.length) result.violations.push('The selected task test process failed, timed out or was cancelled. Fix the task tests or retain a broad failure through audited narrowing.');
    }
    result.warnings.push(...run.adapterFindings);
    result.warnings.push(...getFullSuiteTestSelectionViolations(repoRoot, config.command, changedFiles)
        .map(reason => `Selection adapter finding for independent review: ${reason}`));
    result.task_test_validation_plan = plan;
    result.task_test_process_evidence = { schema_version: 1,
        selection_sha256: validationDigest(plan), invocations: run.processes };
    if (reusedRuns.length && plan.descriptor.invocations.length === 1) result.reused_intermediate_execution = reusedRuns[0];
    else if (reusedRuns.length) result.reused_intermediate_executions = reusedRuns;
    const reports = run.proofs.flatMap(proof => proof.reports);
    if (reports.length) result.task_test_execution_proof = reports;
    for (const proof of run.proofs) result.warnings.push(...proof.violations);
    if (config.report_files?.length) {
        result.report_attempts = run.reportAttempts;
        const reportViolations = run.reportAttempts.at(-1)?.violations ?? ['Declared full-suite report observation did not complete.'];
        result.warnings.push(...reportViolations.map(reason => `Optional report adapter finding: ${reason}`));
    }
    result.timeout_policy = buildFullSuiteTimeoutPolicyEvidence({
        repoRoot, taskId, cycleBinding, config, timedOut: run.timedOut, attempts: run.attempts
    });
    if (result.timeout_policy.repair_task_proposal) {
        result.violations.push(
            'Task-test timeout blocker exhausted the configured retry policy; materialize the proposed repair follow-up before reviewer launch.'
        );
    }
    if (result.timeout_policy.repeated_blocker_analysis) {
        result.violations.push(
            'Repeated task-test blocker fingerprint matches a repair ancestor; do not create another automatic nested repair child. '
            + 'Record a true multi-child decomposition or an explicit recovery decision.'
        );
    }
    return result;
}

/** Write the raw output before any evidence refers to it. */
export function retainExecutedOutput(
    { repoRoot, reviewsRoot, taskId }: TaskTestEvidenceTarget,
    run: FinishedTaskTestRun,
    result: FullSuiteValidationResult
): void {
    const { outputLines } = run;
    fs.writeFileSync(run.outputArtifactPath, run.rawOutputText, 'utf8');
    result.output_retention = buildRawOutputRetentionEvidence(run.rawOutputText, true);
    result.failure_evidence = persistFullSuiteFailureEvidence({ repoRoot, reviewsRoot, taskId, result, outputLines });
    result.warnings.push(...run.lockCleanupObservations);
    result.duration_ms = run.durationMs;
    result.output_telemetry = buildFullSuiteValidationOutputTelemetry(outputLines, result);
}

/** The processes must end on the selection they started with. Returns the reason when it is no longer current. */
export function bindSelectionAfterRun(
    { repoRoot, taskId, cycleBinding }: TaskTestEvidenceTarget,
    command: string,
    result: FullSuiteValidationResult
): string | null {
    const after = loadTaskFullSuiteConfig(repoRoot, taskId);
    const scopeAfter = validationDigest([cycleBinding.scope_binding, after.selection.plan]);
    for (const process of result.task_test_process_evidence?.invocations ?? []) process.scope_after = scopeAfter;
    return after.selection.status !== 'current' || after.config.command !== command
        ? after.selection.reason || STALE_TASK_TEST_SELECTION : null;
}

function recordRunDuration(
    { repoRoot, taskId }: TaskTestEvidenceTarget,
    config: FullSuiteValidationConfig,
    run: FinishedTaskTestRun,
    status: 'PASSED' | 'FAILED' | 'WARNED'
): void {
    recordFullSuiteValidationDuration(repoRoot, config, {
        timestamp_utc: new Date().toISOString(),
        task_id: taskId,
        status,
        duration_ms: run.durationMs,
        timed_out: run.timedOut,
        cancelled: run.cancelled,
        retry_contaminated: run.attempts.some((attempt) => attempt.timed_out || attempt.cancelled === true),
        exit_code: run.exitCode
    });
}

/** The run executed but may not count: keep what it proved and refuse it for the authority violations. */
export function buildExecutedTaskTestRefusal(
    target: TaskTestEvidenceTarget,
    config: FullSuiteValidationConfig,
    run: FinishedTaskTestRun,
    result: FullSuiteValidationResult,
    authority: { violations: string[]; scanError: string | null }
): FullSuiteValidationResult {
    const { repoRoot, reviewsRoot, taskId, cycleBinding } = target;
    const { outputLines, durationMs } = run;
    const refusal = buildWorkflowConfigWorkBlockedResult(config, cycleBinding, authority.violations, authority.scanError);
    refusal.exit_code = result.exit_code;
    refusal.out_of_scope_failure_detected = result.out_of_scope_failure_detected;
    if (result.in_scope_failure_detected) refusal.in_scope_failure_detected = true;
    refusal.out_of_scope_failure_refs = result.out_of_scope_failure_refs;
    refusal.out_of_scope_failed_tests = result.out_of_scope_failed_tests;
    refusal.out_of_scope_audit_verdict = result.out_of_scope_audit_verdict;
    if (result.command_executed === false) refusal.command_executed = false;
    if (result.cancelled) refusal.cancelled = true;
    // A follow-up of this executed run must still reconstruct its target and support mappings.
    refusal.task_test_validation_plan = result.task_test_validation_plan;
    refusal.command_provenance = result.command_provenance;
    refusal.task_test_process_evidence = result.task_test_process_evidence;
    if (result.report_attempts) refusal.report_attempts = result.report_attempts;
    refusal.output_artifact_path = gateHelpers.normalizePath(run.outputArtifactPath);
    refusal.output_retention = buildRawOutputRetentionEvidence(run.rawOutputText, true);
    refusal.duration_ms = durationMs;
    refusal.duration_history_comparison = buildFullSuiteDurationHistoryComparison(repoRoot, config, durationMs);
    refusal.failure_evidence = persistFullSuiteFailureEvidence({ repoRoot, reviewsRoot, taskId, result: refusal, outputLines });
    recordRunDuration(target, config, run, 'FAILED');
    refusal.timeout_forecast = buildFullSuiteTimeoutForecast(repoRoot, config);
    refusal.output_telemetry = buildFullSuiteValidationOutputTelemetry(outputLines, refusal);
    return refusal;
}

export function completeExecutedTaskTestResult(
    target: TaskTestEvidenceTarget,
    config: FullSuiteValidationConfig,
    run: FinishedTaskTestRun,
    result: FullSuiteValidationResult,
    reused: boolean
): void {
    const { repoRoot } = target;
    // A reused run did not execute here; its gate time must not shorten the duration forecast.
    if (result.status !== 'SKIPPED' && !reused) {
        result.duration_history_comparison = buildFullSuiteDurationHistoryComparison(repoRoot, config, run.durationMs);
        recordRunDuration(target, config, run, result.status);
    }
    if (shouldOmitSuccessfulFullSuiteOutput(result)) {
        fs.rmSync(run.outputArtifactPath, { force: true });
        result.output_artifact_path = null;
        result.output_retention = buildRawOutputRetentionEvidence(run.rawOutputText, false);
    }
    result.timeout_forecast = buildFullSuiteTimeoutForecast(repoRoot, config);
    result.output_telemetry = buildFullSuiteValidationOutputTelemetry(run.outputLines, result);
}
