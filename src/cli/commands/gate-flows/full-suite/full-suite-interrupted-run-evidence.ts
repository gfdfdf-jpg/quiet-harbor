import * as fs from 'node:fs';
import * as path from 'node:path';

import { redactSecretText } from '../../../../core/redaction';
import {
    buildRawOutputRetentionEvidence,
    serializeCapturedOutputLines
} from '../../../../gate-runtime/output-log-retention';
import { buildFullSuiteTimeoutPolicyEvidence } from '../../../../gates/full-suite/full-suite-timeout-policy';
import {
    buildFullSuiteTimeoutForecast,
    buildFullSuiteValidationOutputTelemetry,
    formatFullSuiteTimeoutForecast,
    persistFullSuiteFailureEvidence,
    recordFullSuiteValidationDuration,
    resolveFullSuiteDurationHistoryPath,
    type FullSuiteValidationConfig,
    type FullSuiteValidationCycleBinding,
    type FullSuiteValidationResult
} from '../../../../gates/full-suite/full-suite-validation';
import type { FullSuiteValidationInterruptedRunSummary } from '../../../../gates/full-suite/full-suite-validation-run-marker';
import { loadTaskFullSuiteConfig } from '../../../../gates/full-suite/task-full-suite-config';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { readFullSuiteScopeBinding } from './full-suite-validation-cycle-binding';
import { writeArtifactThenEmitMandatoryFullSuiteEvent } from './full-suite-validation-lifecycle';

export interface RunMarkerRecoveryCycle {
    readonly repoRoot: string;
    readonly taskId: string;
    readonly preflightPath: string;
    readonly preflightSha256: string;
    readonly compileGateTimestamp: string | null;
}

export interface CurrentSuccessfulFullSuiteTerminalEvidence {
    status: 'PRESERVED_CURRENT_TERMINAL';
    artifact_path: string;
    full_suite_status: 'PASSED' | 'WARNED' | 'SKIPPED';
    cycle_binding: FullSuiteValidationCycleBinding;
}

export function readCurrentSuccessfulFullSuiteTerminalEvidence(
    options: RunMarkerRecoveryCycle,
    configCommand: string,
    scope: { docsOnlyNotRequired: boolean } = { docsOnlyNotRequired: false }
): CurrentSuccessfulFullSuiteTerminalEvidence | null {
    const artifactPath = gateHelpers.joinOrchestratorPath(
        options.repoRoot,
        path.join('runtime', 'reviews', `${options.taskId}-full-suite-validation.json`)
    );
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        return null;
    }

    try {
        const raw = JSON.parse(fs.readFileSync(artifactPath, 'utf8')) as Record<string, unknown>;
        const status = String(raw.status || '').trim().toUpperCase();
        const notRequired = scope.docsOnlyNotRequired && status === 'SKIPPED' && raw.required === false
            && raw.skip_reason === 'DOCS_ONLY_SCOPE_NOT_REQUIRED';
        if (status !== 'PASSED' && status !== 'WARNED' && !notRequired) {
            return null;
        }
        if (raw.enabled !== true || String(raw.command || '').trim() !== configCommand) {
            return null;
        }
        const cycleBinding = raw.cycle_binding;
        if (!cycleBinding || typeof cycleBinding !== 'object' || Array.isArray(cycleBinding)) {
            return null;
        }
        const cycle = cycleBinding as Record<string, unknown>;
        const expectedPreflightPath = gateHelpers.normalizePath(options.preflightPath);
        const actualPreflightPath = gateHelpers.normalizePath(String(cycle.preflight_path || ''));
        const actualPreflightSha256 = String(cycle.preflight_sha256 || '').trim().toLowerCase();
        const actualCompileGateTimestamp = String(cycle.compile_gate_timestamp || '').trim() || null;
        if (
            String(cycle.task_id || '').trim() !== options.taskId
            || actualPreflightPath !== expectedPreflightPath
            || actualPreflightSha256 !== options.preflightSha256
            || actualCompileGateTimestamp !== options.compileGateTimestamp
        ) {
            return null;
        }

        return {
            status: 'PRESERVED_CURRENT_TERMINAL',
            artifact_path: gateHelpers.normalizePath(artifactPath),
            full_suite_status: status as CurrentSuccessfulFullSuiteTerminalEvidence['full_suite_status'],
            cycle_binding: cycleBinding as FullSuiteValidationCycleBinding
        };
    } catch {
        return null;
    }
}

function readInterruptedCycleBinding(cycle: RunMarkerRecoveryCycle): FullSuiteValidationCycleBinding {
    const preflight = JSON.parse(fs.readFileSync(cycle.preflightPath, 'utf8')) as Record<string, unknown>;
    return {
        task_id: cycle.taskId,
        preflight_path: gateHelpers.normalizePath(cycle.preflightPath),
        preflight_sha256: cycle.preflightSha256,
        compile_gate_timestamp: cycle.compileGateTimestamp,
        scope_binding: readFullSuiteScopeBinding(cycle.repoRoot, cycle.taskId, preflight)
    };
}

/** Add the interrupted run to the duration history. The returned function puts the previous history back. */
function recordInterruptedDuration(
    repoRoot: string,
    taskId: string,
    config: FullSuiteValidationConfig,
    durationMs: number
): () => void {
    const historyPath = resolveFullSuiteDurationHistoryPath(repoRoot);
    const previousHistoryText = fs.existsSync(historyPath) && fs.statSync(historyPath).isFile()
        ? fs.readFileSync(historyPath, 'utf8')
        : null;
    recordFullSuiteValidationDuration(repoRoot, config, {
        timestamp_utc: new Date().toISOString(),
        task_id: taskId,
        status: 'FAILED',
        duration_ms: durationMs,
        timed_out: true,
        cancelled: true,
        exit_code: null
    });
    return () => {
        if (previousHistoryText === null) {
            fs.rmSync(historyPath, { force: true });
        } else {
            fs.writeFileSync(historyPath, previousHistoryText, 'utf8');
        }
    };
}

export async function materializeInterruptedFullSuiteTimeoutEvidence(options: RunMarkerRecoveryCycle & {
    recoveryArtifactPath: string;
    markerPath: string;
    summary: FullSuiteValidationInterruptedRunSummary | null;
    cleanupCommand: string;
    nextRecoveryCommand: string;
}): Promise<void> {
    const reviewsRoot = gateHelpers.joinOrchestratorPath(options.repoRoot, path.join('runtime', 'reviews'));
    const eventsRoot = gateHelpers.joinOrchestratorPath(options.repoRoot, path.join('runtime', 'task-events'));
    const artifactPath = path.join(reviewsRoot, `${options.taskId}-full-suite-validation.json`);
    const outputArtifactPath = path.join(reviewsRoot, `${options.taskId}-full-suite-output.log`);
    const config = loadTaskFullSuiteConfig(options.repoRoot, options.taskId).config;
    const timeoutMs = options.summary?.timeoutMs || config.timeout_ms;
    const cycleBinding = readInterruptedCycleBinding(options);
    const timeoutPolicy = buildFullSuiteTimeoutPolicyEvidence({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        cycleBinding,
        config,
        timedOut: true,
        attempts: [{
            attempt: 1,
            exit_code: null,
            timed_out: true,
            cancelled: true
        }]
    });
    const startedAtMs = Date.parse(options.summary?.startedAtUtc || '');
    const durationMs = Number.isFinite(startedAtMs)
        ? Math.max(1, Date.now() - startedAtMs)
        : timeoutMs;
    const restoreDurationHistory = recordInterruptedDuration(options.repoRoot, options.taskId, config, durationMs);
    const timeoutForecast = buildFullSuiteTimeoutForecast(options.repoRoot, config);
    const outputLines = [
        'FULL_SUITE_INTERRUPTED_TIMEOUT_RECOVERY',
        `TaskId: ${options.taskId}`,
        'Status: FAILED',
        'TimedOut: true',
        `Reason: interrupted task-test run marker was dead before terminal evidence was materialized`,
        `MarkerPath: ${gateHelpers.normalizePath(options.markerPath)}`,
        `RecoveryArtifact: ${gateHelpers.normalizePath(options.recoveryArtifactPath)}`,
        `CleanupCommand: ${redactSecretText(options.cleanupCommand)}`,
        `InterruptedCommand: ${redactSecretText(options.summary?.command || config.command)}`,
        `InterruptedTimeoutMs: ${timeoutMs}`,
        `TimeoutForecast: ${formatFullSuiteTimeoutForecast(timeoutForecast)}`,
        `NextRecoveryCommand: ${redactSecretText(options.nextRecoveryCommand)}`
    ];
    const rawOutputText = serializeCapturedOutputLines(outputLines);
    fs.mkdirSync(reviewsRoot, { recursive: true });
    fs.writeFileSync(outputArtifactPath, rawOutputText, 'utf8');

    const result: FullSuiteValidationResult = {
        status: 'FAILED',
        enabled: true,
        command: config.command,
        placement: config.placement,
        exit_code: null,
        timed_out: true,
        output_artifact_path: gateHelpers.normalizePath(outputArtifactPath),
        output_retention: buildRawOutputRetentionEvidence(rawOutputText, true),
        compact_summary: outputLines,
        failure_chunks: [outputLines],
        out_of_scope_failure_policy: config.out_of_scope_failure_policy,
        out_of_scope_failure_detected: false,
        out_of_scope_audit_verdict: 'NOT_APPLICABLE',
        violations: [
            `Task-test validation was interrupted after the forecast-derived timeout window without terminal gate evidence; recovery materialized this FAILED timeout artifact from ${gateHelpers.normalizePath(options.recoveryArtifactPath)}.`
        ],
        warnings: [
            'Dead run marker had no live child or descendant process evidence; no generic Node process cleanup was required.'
        ],
        timeout_policy: timeoutPolicy,
        cycle_binding: cycleBinding,
        duration_ms: durationMs,
        timeout_forecast: timeoutForecast
    };
    result.failure_evidence = persistFullSuiteFailureEvidence({
        repoRoot: options.repoRoot,
        reviewsRoot,
        taskId: options.taskId,
        result,
        outputLines
    });
    result.output_telemetry = buildFullSuiteValidationOutputTelemetry(outputLines, result);
    try {
        await writeArtifactThenEmitMandatoryFullSuiteEvent(options.repoRoot, eventsRoot, options.taskId, artifactPath, result.status, result, {
            status: result.status,
            enabled: result.enabled,
            command: result.command,
            exit_code: result.exit_code,
            timed_out: result.timed_out,
            preflight_path: cycleBinding.preflight_path,
            artifact_path: gateHelpers.normalizePath(artifactPath),
            output_artifact_path: result.output_artifact_path,
            duration_ms: result.duration_ms,
            timeout_forecast: result.timeout_forecast,
            cycle_binding: result.cycle_binding,
            violations: result.violations,
            warnings: result.warnings,
            output_telemetry: result.output_telemetry,
            output_retention: result.output_retention,
            timeout_policy: result.timeout_policy,
            failure_evidence: result.failure_evidence,
            recovery_artifact_path: gateHelpers.normalizePath(options.recoveryArtifactPath)
        });
    } catch (error) {
        restoreDurationHistory();
        throw error;
    }
}
