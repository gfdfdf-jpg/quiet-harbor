import { splitValidationConjunction } from '../../core/validation-command-contract';
import { readPassedPlanValidations } from './next-step-required-task-validation';
import { isPlainRecord } from '../../core/records';
import { isValidationEnvironmentFailure } from '../../core/validation-environment-failure';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import type { NextStepResolutionContext } from './next-step-resolution-context';

/** A real failed check can require a fix in any domain. It never counts as a pass. */
export function failedCheckAllowsRepair(event: Readonly<Record<string, unknown>>, preflight: string,
    required: ReadonlySet<string> = new Set()): boolean {
    const data = event.details;
    if (!preflight || event.actor !== 'gate' || !isPlainRecord(data)
        || typeof data.exit_code !== 'number' || data.exit_code === 0 || data.command_executed === false
        || data.cancelled || data.timed_out || data.expected_failure || data.authority_refused
        || (data.out_of_scope_failure_detected && !data.in_scope_failure_detected)
        || (!data.in_scope_failure_detected && (data.environment_failure ?? isValidationEnvironmentFailure(data.timed_out, [
            ...(Array.isArray(data.failure_chunks) ? data.failure_chunks.flat(1) : []),
            ...(Array.isArray(data.violations) ? data.violations : [])
        ])))) return false;
    if (event.event_type === 'INTERMEDIATE_COMMAND_RUN') {
        return event.outcome === 'FAILED' && data.command_source === 'validation' && data.preflight_sha256 === preflight
            && data.command_executed === true && !data.termination_signal && required.has(String(data.command).trim());
    }
    if (event.outcome !== 'FAIL') return false;
    if (event.event_type === 'COMPILE_GATE_FAILED') {
        return data.preflight_hash_sha256 === preflight && !data.infra_recovery_hint
            && Array.isArray(data.invocation_executions) && data.invocation_executions.some(run => isPlainRecord(run)
                && typeof run.exit_code === 'number' && run.exit_code !== 0 && !run.execution_error && !run.timed_out && !run.cancelled);
    }
    return event.event_type === 'FULL_SUITE_VALIDATION_FAILED' && data.status === 'FAILED'
        && isPlainRecord(data.cycle_binding) && data.cycle_binding.preflight_sha256 === preflight;
}

const boundaries = new Set(['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED', 'PREFLIGHT_CLASSIFIED',
    'COMPLETION_GATE_PASSED', 'REVIEW_CYCLE_RESTARTED', 'REWORK_STARTED', 'PREFLIGHT_FAILED']);

export function hasCurrentValidationRepair(context: NextStepResolutionContext): boolean {
    const { taskEventsPath, taskId, preflightSha256 } = context;
    if (!preflightSha256) return false;
    const failed = new Set<string>();
    const launches = new Map<string, unknown>();
    let required = new Set<string>();
    try { required = new Set(readPassedPlanValidations(context).flatMap(command => [command, ...splitValidationConjunction(command)])); }
    catch { /* Without a valid plan, only native compile and task tests can establish a repair. */ }
    const inspection = inspectTaskEventFile(taskEventsPath, taskId, {
        onIntegrityEvent(event) {
            const type = String(event.event_type);
            if (boundaries.has(type)) { failed.clear(); launches.clear(); }
            if (event.actor !== 'gate' || !isPlainRecord(event.details)) return;
            const command = 'command:' + String(event.details.command).trim();
            if (type === 'INTERMEDIATE_COMMAND_STARTED') launches.set(command, event.details.execution_id);
            if (type === 'IMPLEMENTATION_STARTED' && isPlainRecord(event.integrity)) launches.set('compile', event.integrity.task_sequence);
            const key = type === 'INTERMEDIATE_COMMAND_RUN' ? command
                : type.startsWith('FULL_SUITE_VALIDATION_') ? 'tests' : type.startsWith('COMPILE_GATE_') ? 'compile' : null;
            if (!key || event.details.command_executed === false || event.details.authority_refused) return;
            const launch = key === 'compile' ? event.details.compile_start_task_sequence : event.details.execution_id;
            if (launch && launches.has(key) && launches.get(key) !== launch) return;
            if (failedCheckAllowsRepair(event, preflightSha256, required)) failed.add(key);
            if ((type === 'INTERMEDIATE_COMMAND_RUN' && event.outcome === 'PASSED')
                || (type === 'FULL_SUITE_VALIDATION_WARNED' && event.outcome === 'WARN' && typeof event.details.exit_code === 'number')
                || (type.endsWith('_PASSED') && event.outcome === 'PASS')) failed.delete(key);
        }
    });
    return failed.size > 0 && isAuthenticatedTaskHistoryStatus(inspection.status);
}
