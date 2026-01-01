import { isPlainRecord } from '../../core/records';
import { allocateNextParentDerivedTaskId } from '../../core/task-id-allocation';
import { readTaskQueueEntries } from '../../core/task-queue-read';
import { normalizePath } from '../shared/helpers';
import { detectHarnessTimeoutFailure, inspectFailureScope, type FailureScope } from './full-suite-failure-scope';
import { compactGreenSummary, compactRedFailureChunks } from './full-suite-output-compaction';
import {
    type FullSuiteValidationConfig,
    type FullSuiteValidationCycleBinding,
    type FullSuiteTimeoutRepairTaskProposal,
    type FullSuiteValidationResult
} from './full-suite-validation-types';

export { collectMavenFailedTests } from './full-suite-failure-references';
export { detectOutOfScopeFailures } from './full-suite-failure-scope';
export { compactGreenSummary, compactRedFailureChunks, reportsZeroTests } from './full-suite-output-compaction';

function hasTrueFlag(record: Record<string, unknown>, key: string): boolean {
    return record[key] === true;
}

function hasRequiredReview(preflight: Record<string, unknown>): boolean {
    const requiredReviews = isPlainRecord(preflight.required_reviews) ? preflight.required_reviews : {};
    return Object.values(requiredReviews).some((value) => value === true);
}

export function isFullSuiteNotRequiredForDocsOnlyScope(preflight: Record<string, unknown>): boolean {
    const scopeCategory = String(preflight.scope_category || '').trim().toLowerCase();
    if (scopeCategory !== 'docs-only') {
        return false;
    }

    const changedFiles = Array.isArray(preflight.changed_files)
        ? preflight.changed_files.map((entry) => String(entry || '').trim()).filter(Boolean)
        : [];
    if (changedFiles.length === 0) {
        return false;
    }

    const triggers = isPlainRecord(preflight.triggers) ? preflight.triggers : {};
    const executionTriggers = [
        'runtime_code_changed',
        'test',
        'infra',
        'performance'
    ];
    if (executionTriggers.some((key) => hasTrueFlag(triggers, key))) {
        return false;
    }

    return true;
}

export function isFullSuiteNotRequiredForZeroDiffNoReviewableScope(preflight: Record<string, unknown>): boolean {
    const zeroDiffGuard = isPlainRecord(preflight.zero_diff_guard) ? preflight.zero_diff_guard : {};
    const profileGuardrails = isPlainRecord(preflight.profile_guardrails) ? preflight.profile_guardrails : {};
    const triggers = isPlainRecord(preflight.triggers) ? preflight.triggers : {};
    return triggers.recorded_failure_recheck !== true
        && zeroDiffGuard.zero_diff_detected === true
        && String(zeroDiffGuard.status || '').trim() === 'BASELINE_ONLY'
        && zeroDiffGuard.completion_requires_audited_no_op === true
        && profileGuardrails.zero_diff_no_reviewable_scope === true
        && !hasRequiredReview(preflight);
}

export function buildFullSuiteTimeoutRepairTaskProposal(taskId: string, repoRoot: string): FullSuiteTimeoutRepairTaskProposal {
    // Preview the grouped child. The queue transaction checks availability again before inserting it.
    let existingTaskIds: Iterable<string> = [];
    let unavailable = false;
    try {
        existingTaskIds = readTaskQueueEntries(repoRoot).keys();
    } catch {
        unavailable = true;
        // A temporarily unreadable queue must not prevent persistence of the timeout result.
    }
    return {
        ...(unavailable ? { preview_unavailable: true } : {}),
        suggested_task_id: allocateNextParentDerivedTaskId({ parentTaskId: taskId, kind: 'child', existingTaskIds }),
        title: 'Fix task-test timeout blocker',
        area: 'workflow/full-suite-timeout',
        rationale:
            `Task-test validation for ${taskId} timed out after exhausting the configured timeout retry policy. ` +
            'Materialize this audited follow-up before launching reviewers or continuing task closeout.'
    };
}

function buildUnexecutedResult(
    config: FullSuiteValidationConfig,
    skipped: { enabled: boolean; reason: string; summary: string },
    cycleBinding?: FullSuiteValidationCycleBinding
): FullSuiteValidationResult {
    return {
        status: 'SKIPPED',
        enabled: skipped.enabled,
        command: config.command,
        placement: config.placement,
        required: false,
        skip_reason: skipped.reason,
        exit_code: null,
        timed_out: false,
        output_artifact_path: null,
        compact_summary: [skipped.summary],
        failure_chunks: [],
        out_of_scope_failure_policy: config.out_of_scope_failure_policy,
        out_of_scope_failure_detected: false,
        out_of_scope_audit_verdict: 'NOT_APPLICABLE',
        violations: [],
        warnings: [],
        cycle_binding: cycleBinding
    };
}

export function buildSkippedResult(
    config: FullSuiteValidationConfig,
    cycleBinding?: FullSuiteValidationCycleBinding
): FullSuiteValidationResult {
    return buildUnexecutedResult(config, {
        enabled: false,
        reason: 'CONFIG_DISABLED',
        summary: 'Task-test validation is disabled.'
    }, cycleBinding);
}

export function buildDocsOnlyNotRequiredResult(
    config: FullSuiteValidationConfig,
    cycleBinding?: FullSuiteValidationCycleBinding
): FullSuiteValidationResult {
    return buildUnexecutedResult(config, {
        enabled: config.enabled,
        reason: 'DOCS_ONLY_SCOPE_NOT_REQUIRED',
        summary: 'Task-test validation is not required for this docs-only scope.'
    }, cycleBinding);
}

export function buildZeroDiffNoReviewableNotRequiredResult(
    config: FullSuiteValidationConfig,
    cycleBinding?: FullSuiteValidationCycleBinding
): FullSuiteValidationResult {
    return buildUnexecutedResult(config, {
        enabled: config.enabled,
        reason: 'ZERO_DIFF_NO_REVIEWABLE_SCOPE_NOT_REQUIRED',
        summary: 'Task-test validation is not required for this zero-diff no-reviewable scope.'
    }, cycleBinding);
}

export function buildValidationResult(
    config: FullSuiteValidationConfig,
    exitCode: number,
    timedOut: boolean,
    outputLines: string[],
    outputArtifactPath: string | null,
    taskChangedFiles: string[],
    cycleBinding?: FullSuiteValidationCycleBinding,
    repoRoot?: string
): FullSuiteValidationResult {
    if (exitCode === 0 && !timedOut) {
        return {
            status: 'PASSED',
            enabled: true,
            command: config.command,
            placement: config.placement,
            exit_code: exitCode,
            timed_out: false,
            output_artifact_path: outputArtifactPath ? normalizePath(outputArtifactPath) : null,
            compact_summary: compactGreenSummary(outputLines, config.green_summary_max_lines),
            failure_chunks: [],
            out_of_scope_failure_policy: config.out_of_scope_failure_policy,
            out_of_scope_failure_detected: false,
            out_of_scope_audit_verdict: 'NOT_APPLICABLE',
            violations: [],
            warnings: [],
            cycle_binding: cycleBinding
        };
    }

    const failureChunks = compactRedFailureChunks(outputLines, config.red_failure_chunk_lines);
    const failureScope = inspectFailureScope(outputLines, taskChangedFiles, repoRoot);
    const harnessFailure = detectHarnessTimeoutFailure(outputLines, taskChangedFiles, timedOut, failureScope);
    const warnOnOutsideFailure = config.out_of_scope_failure_policy === 'AUDIT_AND_WARN';
    const auditVerdict = !failureScope.outside
        ? 'NOT_APPLICABLE'
        : harnessFailure.detected || warnOnOutsideFailure ? 'WARNED' : 'BLOCKED';
    const nonBlocking = timedOut && config.timeout_blocker === false
        || harnessFailure.detected
        || warnOnOutsideFailure && !timedOut
            && failureScope.outside && !failureScope.inside && !failureScope.unresolved;

    return {
        status: nonBlocking ? 'WARNED' : 'FAILED',
        enabled: true,
        command: config.command,
        placement: config.placement,
        exit_code: exitCode,
        timed_out: timedOut,
        output_artifact_path: outputArtifactPath ? normalizePath(outputArtifactPath) : null,
        compact_summary: failureChunks.length > 0 ? failureChunks[0].slice(0, config.green_summary_max_lines) : [],
        failure_chunks: failureChunks,
        out_of_scope_failure_policy: config.out_of_scope_failure_policy,
        out_of_scope_failure_detected: failureScope.outside,
        ...(failureScope.inside ? { in_scope_failure_detected: true } : {}),
        out_of_scope_failure_refs: failureScope.outsideRefs,
        ...(failureScope.outside && !failureScope.inside && !failureScope.unresolved ? { all_failures_outside_scope: true } : {}),
        ...(failureScope.outsideTests.length ? { out_of_scope_failed_tests: failureScope.outsideTests } : {}),
        out_of_scope_audit_verdict: auditVerdict,
        harness_failure_detected: harnessFailure.detected,
        harness_failure_audit_verdict: harnessFailure.detected ? 'WARNED' : 'NOT_APPLICABLE',
        harness_failure_reason: harnessFailure.reason,
        violations: nonBlocking ? [] : describeBlockingFailure(config, exitCode, timedOut, failureScope, auditVerdict),
        warnings: nonBlocking ? describeNonBlockingFailure(config, exitCode, timedOut, harnessFailure) : [],
        cycle_binding: cycleBinding
    };
}

function describeBlockingFailure(
    config: FullSuiteValidationConfig,
    exitCode: number,
    timedOut: boolean,
    failureScope: Pick<FailureScope, 'inside'>,
    auditVerdict: FullSuiteValidationResult['out_of_scope_audit_verdict']
): string[] {
    const violations = [timedOut
        ? `Task-test validation timed out after ${config.timeout_ms}ms.`
        : `Task-test validation failed with exit code ${exitCode}.`];
    if (failureScope.inside && !timedOut) {
        violations.push('Fix the failure in the current task before narrowing any broader command. Keep every required test.');
    } else if (auditVerdict === 'BLOCKED') {
        violations.push(
            'Out-of-scope test failures detected. Policy AUDIT_AND_BLOCK requires passing task validation before DONE. Narrow the task test selection and record outside failures in the grouped follow-up, or use the linked repair handoff or operator-approved scope widening. ' +
            'Review the full output artifact for details.'
        );
    }
    return violations;
}

function describeNonBlockingFailure(
    config: FullSuiteValidationConfig,
    exitCode: number,
    timedOut: boolean,
    harnessFailure: ReturnType<typeof detectHarnessTimeoutFailure>
): string[] {
    if (timedOut && config.timeout_blocker === false) {
        return [
            'Task-test validation timed out, but workflow-config.full_suite_validation.timeout_blocker=false. ' +
            'Recorded as WARNED so task progress can continue with explicit timeout-warning evidence.',
            `Task-test command exited with code ${exitCode} after timeout ${config.timeout_ms}ms.`
        ];
    }
    if (harnessFailure.detected) {
        return [
            'Task-test command timed out in an out-of-scope test harness or lock surface. ' +
            'Recorded as WARNED so unrelated reviewed tasks are not blocked indefinitely. ' +
            'Review the full output artifact and fix the harness separately.',
            `Harness failure reason: ${harnessFailure.reason}`,
            `Task-test command exited with code ${exitCode} after timeout ${config.timeout_ms}ms.`
        ];
    }
    return [
        'Out-of-scope test failures detected. Policy AUDIT_AND_WARN records the finding but does not block completion. ' +
        'Review the full output artifact for details.',
        `Task-test command exited with code ${exitCode} (non-blocking under AUDIT_AND_WARN).`
    ];
}
