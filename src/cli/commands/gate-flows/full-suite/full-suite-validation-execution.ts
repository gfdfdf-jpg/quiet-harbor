import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validationDigest } from '../../../../core/project-validation-identity';
import type { TaskValidationPlan, TaskValidationProcess } from '../../../../core/task-validation-plan';
import type { ValidationReportFile } from '../../../../core/validation-report-contract';
import { inspectValidationCommand } from '../../../../core/validation-command-contract';
import { VALIDATION_REPO_ROOT_ENV, VALIDATION_TASK_ID_ENV } from '../../../../core/validation-output-retention';
import { redactSecretText } from '../../../../core/redaction';
import { serializeCapturedOutputLines } from '../../../../gate-runtime/output-log-retention';
import { startFullSuiteReports, completeFullSuiteReports, type FullSuiteReportAttempt } from '../../../../gates/full-suite/full-suite-report-evidence';
import { resolveFullSuiteMaxAttempts } from '../../../../gates/full-suite/full-suite-timeout-policy';
import type { FullSuiteTimeoutAttemptEvidence, FullSuiteValidationConfig } from '../../../../gates/full-suite/full-suite-validation';
import {
    updateFullSuiteValidationRunMarkerChildProcess,
    type FullSuiteValidationRunMarker
} from '../../../../gates/full-suite/full-suite-validation-run-marker';
import { observeTaskCaseReports, taskCaseReports } from '../../../../gates/full-suite/task-test-case-reports';
import { startTaskTestExecutionProof, completeTaskTestExecutionProof, discardDisprovedReportGuesses } from '../../../../gates/full-suite/task-test-execution-proof';
import type { ReusableTaskTestPrefix } from '../../../../gates/full-suite/task-test-intermediate-reuse';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { executeCommandAsync } from '../../../gate-cli/gates-subprocess';
import { EXIT_GENERAL_FAILURE } from '../../../exit-codes';
import type { TaskTestEvidenceTarget } from './full-suite-validation-flow-types';
import {
    cleanupGeneratedLocksAfterTimedOutFullSuite,
    formatGeneratedLockCleanupObservation
} from './full-suite-validation-lock-cleanup';

const BUILD_SCRIPTS_PROCESS_TIMEOUT_MS_ENV = 'GARDA_BUILD_SCRIPTS_PROCESS_TIMEOUT_MS';
const NODE_FOUNDATION_TEST_SHARD_TIMEOUT_MS_ENV = 'GARDA_NODE_FOUNDATION_TEST_SHARD_TIMEOUT_MS';

type TaskTestProof = ReturnType<typeof completeTaskTestExecutionProof>;
type ValidationInvocation = TaskValidationPlan['descriptor']['invocations'][number];

export interface TaskTestExecutionRequest {
    target: TaskTestEvidenceTarget;
    config: FullSuiteValidationConfig;
    plan: TaskValidationPlan;
    selectedTargets: readonly string[];
    changedFiles: readonly string[];
    reused: ReusableTaskTestPrefix;
    runMarkerOwner: FullSuiteValidationRunMarker;
}

export interface TaskTestExecution {
    exitCode: number;
    timedOut: boolean;
    cancelled: boolean;
    /** No test process was observed in any attempt. */
    launchFailed: boolean;
    outputLines: string[];
    /** A part of some process output was omitted, so its text cannot prove that tests ran. */
    outputTruncated: boolean;
    attempts: FullSuiteTimeoutAttemptEvidence[];
    processes: TaskValidationProcess[];
    proofs: TaskTestProof[];
    reportAttempts: FullSuiteReportAttempt[];
    adapterFindings: string[];
    lockCleanupObservations: string[];
}

function readPositiveIntegerEnv(name: string): number | null {
    const rawValue = String(process.env[name] || '').trim();
    if (!rawValue) {
        return null;
    }
    const parsedValue = Number(rawValue);
    return Number.isSafeInteger(parsedValue) && parsedValue > 0 ? parsedValue : null;
}

function resolvePropagatedMinimumTimeoutEnvValue(name: string, timeoutMs: number): string {
    const inheritedTimeoutMs = readPositiveIntegerEnv(name);
    return String(Math.max(timeoutMs, inheritedTimeoutMs || 0));
}

function buildFullSuiteValidationCommandEnv(timeoutMs: number): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        GARDA_NODE_FOUNDATION_REUSE_PUBLISH_RUNTIME: '1',
        GARDA_NODE_FOUNDATION_TEST_PREBUILT: '1',
        [BUILD_SCRIPTS_PROCESS_TIMEOUT_MS_ENV]: resolvePropagatedMinimumTimeoutEnvValue(
            BUILD_SCRIPTS_PROCESS_TIMEOUT_MS_ENV,
            timeoutMs
        )
    };
    const inheritedShardTimeoutMs = readPositiveIntegerEnv(NODE_FOUNDATION_TEST_SHARD_TIMEOUT_MS_ENV);
    if (inheritedShardTimeoutMs !== null) {
        env[NODE_FOUNDATION_TEST_SHARD_TIMEOUT_MS_ENV] = String(inheritedShardTimeoutMs);
    }
    return env;
}

/** `observedExecutionIds` receives the id as soon as the process was observed, even if completing its proof throws. */
async function runInvocation(
    request: TaskTestExecutionRequest,
    index: number,
    invocation: ValidationInvocation,
    observedReports: ValidationReportFile[],
    observedExecutionIds: string[]
): Promise<{ process: TaskValidationProcess; proofs: TaskTestProof[]; outputLines: string[]; outputTruncated: boolean }> {
    const { target: { repoRoot, taskId, cycleBinding }, config, plan, selectedTargets } = request;
    const executionId = randomUUID();
    const attemptedAt = new Date().toISOString();
    let processWindow: { started_at: string; completed_at: string } | undefined;
    const command = [invocation.executable, ...invocation.argv].map(token => JSON.stringify(token)).join(' ');
    const targets = plan.targets.filter(target => target.invocation === index).map(target => target.path);
    const proofStart = startTaskTestExecutionProof(repoRoot, command, targets, taskId);
    const collect = observeTaskCaseReports(repoRoot, taskId, observedReports, [...request.changedFiles, ...selectedTargets]);
    const outcome = await executeCommandAsync(command, {
        cwd: plan.binding?.workspace_root ?? repoRoot,
        env: {
            ...buildFullSuiteValidationCommandEnv(config.timeout_ms),
            [VALIDATION_REPO_ROOT_ENV]: path.resolve(repoRoot),
            [VALIDATION_TASK_ID_ENV]: taskId
        },
        timeoutMs: config.timeout_ms,
        onSpawn: (child) => updateFullSuiteValidationRunMarkerChildProcess(repoRoot, taskId, child, request.runMarkerOwner),
        onExit: (started_at, completed_at) => { processWindow = { started_at, completed_at }; }
    });
    const proofs: TaskTestProof[] = [];
    if (processWindow) {
        observedExecutionIds.push(executionId);
        const passed = outcome.exitCode === 0 && !outcome.timedOut && !outcome.cancelled;
        proofs.push(completeTaskTestExecutionProof(repoRoot, proofStart, [executionId]));
        if (passed) proofs.push(collect(executionId));
    }
    const scope = validationDigest([cycleBinding.scope_binding, plan]);
    return {
        process: { execution_id: executionId, invocation: index, ...invocation,
            cwd: plan.binding?.workspace_root ?? repoRoot,
            ...(processWindow ?? { started_at: attemptedAt, completed_at: new Date().toISOString() }),
            exit_code: outcome.exitCode,
            timed_out: outcome.timedOut, cancelled: outcome.cancelled,
            output_sha256: gateHelpers.stringSha256(serializeCapturedOutputLines(outcome.outputLines.map(line => redactSecretText(line))))!,
            scope_before: scope, scope_after: scope },
        proofs,
        outputLines: outcome.outputLines,
        outputTruncated: outcome.outputTruncated === true
    };
}

async function runPendingInvocations(
    request: TaskTestExecutionRequest,
    execution: TaskTestExecution,
    proofsByExecution: Map<string, TaskTestProof[]>,
    observedExecutionIds: string[]
): Promise<string[]> {
    const invocations = inspectValidationCommand(request.config.command, 'test', { allowConjunction: true }).descriptor!.invocations;
    // A timeout in a later invocation does not repeat successful task commands.
    execution.processes = execution.processes.filter(process => process.exit_code === 0 && !process.timed_out && !process.cancelled);
    const caseReports = taskCaseReports(request.plan, request.target.taskId, request.target.repoRoot);
    const outputLines: string[] = [];
    let last: Pick<TaskValidationProcess, 'exit_code' | 'timed_out' | 'cancelled'> = { exit_code: 0, timed_out: false, cancelled: false };
    for (const [index, invocation] of invocations.entries()) {
        if (index < execution.processes.length) continue;
        const run = await runInvocation(request, index, invocation, caseReports[index]?.observed ?? [], observedExecutionIds);
        proofsByExecution.set(run.process.execution_id, run.proofs);
        execution.processes.push(run.process);
        for (const line of run.outputLines) outputLines.push(line);
        execution.outputTruncated ||= run.outputTruncated;
        last = run.process;
        if (last.exit_code !== 0 || last.timed_out || last.cancelled) break;
    }
    execution.exitCode = last.exit_code;
    execution.timedOut = last.timed_out;
    execution.cancelled = last.cancelled;
    return outputLines;
}

async function startOptionalReports(request: TaskTestExecutionRequest, attempt: number, adapterFindings: string[]) {
    const { target: { repoRoot, taskId, reviewsRoot, eventsRoot }, config, changedFiles } = request;
    try {
        return await startFullSuiteReports({ repoRoot, taskId, reviewsRoot, eventsRoot, command: config.command,
            declarations: config.report_files, attempt, changedFiles });
    } catch (error) {
        adapterFindings.push(`Optional report adapter finding: capture unavailable (${String(error)}).`);
        return null;
    }
}

/** Run the selected command, retrying a timeout, after the already accepted prefix of earlier executions. */
export async function executeTaskTestAttempts(request: TaskTestExecutionRequest): Promise<TaskTestExecution> {
    const { target: { repoRoot }, config, plan, reused } = request;
    const execution: TaskTestExecution = {
        exitCode: EXIT_GENERAL_FAILURE, timedOut: false, cancelled: false, launchFailed: false,
        outputLines: reused.outputLines, outputTruncated: false, attempts: [], processes: reused.processes, proofs: [],
        reportAttempts: [], adapterFindings: [], lockCleanupObservations: []
    };
    if (reused.runs.length && reused.runs.length === plan.descriptor.invocations.length) {
        execution.exitCode = 0;
        execution.attempts.push({ attempt: 1, exit_code: 0, timed_out: false, cancelled: false });
        return execution;
    }
    const maxAttempts = resolveFullSuiteMaxAttempts(config);
    const proofsByExecution = new Map<string, TaskTestProof[]>();
    // A test process was observed in some attempt; `command_executed: false` only when none ever was.
    let childObserved = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const reportStart = await startOptionalReports(request, attempt, execution.adapterFindings);
        const executionIds: string[] = [];
        let retryNotStarted = false;
        let attemptLines: string[];
        try {
            attemptLines = await runPendingInvocations(request, execution, proofsByExecution, executionIds);
        } catch (error: unknown) {
            attemptLines = [error instanceof Error ? error.message : String(error)];
            execution.launchFailed = !childObserved && !executionIds.length;
            // A retry that could not start keeps the earlier executed attempt's outcome and stops retrying.
            retryNotStarted = childObserved && !executionIds.length;
            if (!retryNotStarted) {
                execution.exitCode = EXIT_GENERAL_FAILURE;
                execution.timedOut = false;
                execution.cancelled = false;
            }
        }
        childObserved ||= executionIds.length > 0;
        execution.outputLines = [
            ...execution.outputLines,
            ...(maxAttempts > 1 && (attempt > 1 || execution.timedOut) ? [`FULL_SUITE_ATTEMPT ${attempt}/${maxAttempts}`] : []),
            ...attemptLines
        ];
        try {
            const reportAttempt = completeFullSuiteReports(reportStart, executionIds);
            if (reportAttempt) execution.reportAttempts.push(reportAttempt);
        } catch (error) {
            execution.adapterFindings.push(`Optional report adapter finding: capture incomplete (${String(error)}).`);
        }
        const last = execution.processes.at(-1);
        execution.attempts.push(retryNotStarted
            ? { attempt, exit_code: EXIT_GENERAL_FAILURE, timed_out: false, cancelled: false }
            : { attempt, exit_code: execution.exitCode, timed_out: execution.timedOut, cancelled: execution.cancelled,
                ...(execution.timedOut && last?.timed_out ? { timed_out_invocation: last.invocation,
                    timed_out_duration_ms: Math.max(0, Date.parse(last.completed_at) - Date.parse(last.started_at)) } : {}) });
        if (!execution.timedOut || retryNotStarted) break;

        const cleanup = cleanupGeneratedLocksAfterTimedOutFullSuite(repoRoot).map(formatGeneratedLockCleanupObservation);
        execution.lockCleanupObservations.push(...cleanup);
        execution.outputLines.push(...cleanup);
        if (attempt < maxAttempts) {
            execution.outputLines.push(
                `FULL_SUITE_TIMEOUT_RETRY attempt=${attempt} next_attempt=${attempt + 1} max_attempts=${maxAttempts} timeout_ms=${config.timeout_ms}`
            );
        }
    }
    // A retry replaces the timed-out invocation but retains the successful prefix.
    execution.proofs = discardDisprovedReportGuesses(repoRoot, plan,
        execution.processes.flatMap(process => proofsByExecution.get(process.execution_id) ?? []));
    return execution;
}
