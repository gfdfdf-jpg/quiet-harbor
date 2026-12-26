import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { joinOrchestratorPath } from '../../../../core/orchestrator-paths';
import { readValidationFile, validationDigest } from '../../../../core/project-validation-identity';
import { isPlainRecord } from '../../../../core/records';
import { taskValidationProcessViolations } from '../../../../core/task-validation-plan';
import { validationPathKey } from '../../../../core/validation-relative-path';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { loadTaskFullSuiteConfig } from '../../../../gates/full-suite/task-full-suite-config';
import { refuseScopeExpansion, type RepairPathRoles } from './task-mode-agent-scope-candidates';
import { coherentEventHash } from './task-mode-coherent-scope-timeline';

type TimelineEvents = readonly Readonly<Record<string, unknown>>[];

const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;

/** A test file and the output the agent observed from it. Diagnoses cite one per added file, in the same order. */
export interface CitedCheck {
    test: string;
    observed: string;
}

export function isDiagnosticText(value: unknown): value is string {
    return typeof value === 'string' && /[\p{L}\p{N}]/u.test(value) && !/[\u0000-\u001f]/u.test(value);
}

/** Whether the latest intermediate validation failed on the classified bytes and its log shows every cited observation. */
export function intermediateFailureShowsChecks(input: {
    repoRoot: string; preflightPath: string; scopeContentSha256: string | null | undefined; eventsInCycle: TimelineEvents;
    addedFiles: string[]; citedChecks: readonly CitedCheck[]; roles: RepairPathRoles; isTaskOrTrackedFile: (file: string) => boolean;
}): boolean {
    const { repoRoot, scopeContentSha256, roles } = input;
    const intermediate = input.eventsInCycle.filter(event => event.event_type === 'INTERMEDIATE_COMMAND_RUN').at(-1);
    const validation = intermediate?.details;
    if (intermediate?.actor !== 'gate' || intermediate.outcome !== 'FAILED'
        || !isPlainRecord(validation) || validation.command_source !== 'validation'
        || typeof validation.exit_code !== 'number' || validation.exit_code === 0 || validation.output_truncated !== false
        || validation.preflight_sha256 !== fileSha256(input.preflightPath)
        || validation.scope_content_sha256_before !== scopeContentSha256
        || validation.scope_content_sha256_after !== scopeContentSha256
        || typeof validation.output_artifact_path !== 'string'
        || !input.addedFiles.every(roles.isTest)) return false;
    const log = readValidationFile(repoRoot, path.relative(repoRoot, validation.output_artifact_path).replace(/\\/gu, '/'),
        MAX_ARTIFACT_BYTES);
    const output = log.bytes.toString('utf8');
    return validation.output_artifact_sha256 === log.identity.sha256 && input.citedChecks.every(check =>
        roles.isTest(check.test) && roles.isCodeLike(check.test) && input.isTaskOrTrackedFile(check.test)
        && isDiagnosticText(check.observed) && output.includes(check.observed)
        && output.includes(path.parse(check.test).name));
}

function readCurrentTestFailure(input: { repoRoot: string; taskId: string; preflightPath: string;
    eventsInCycle: TimelineEvents; entryLine: string }) {
    const { repoRoot, taskId, eventsInCycle } = input;
    const compile = eventsInCycle.filter(event => ['COMPILE_GATE_PASSED', 'COMPILE_GATE_FAILED'].includes(String(event.event_type))).at(-1);
    const compileBoundary = compile ? eventsInCycle.indexOf(compile) : -1;
    const failure = eventsInCycle.filter(event => /^FULL_SUITE_VALIDATION_(?:PASSED|FAILED|WARNED|SKIPPED)$/u.test(String(event.event_type))).at(-1);
    const details = failure?.details;
    const failureEvent = coherentEventHash(failure);
    const selection = loadTaskFullSuiteConfig(repoRoot, taskId);
    const plan = selection.selection.plan;
    if (!compile || compile.event_type !== 'COMPILE_GATE_PASSED'
        || compile.actor !== 'gate' || compile.outcome !== 'PASS'
        || eventsInCycle.slice(compileBoundary + 1).some(event => [
            'REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE', 'COMPLETION_GATE_PASSED',
            'TASK_DONE', 'TASK_RESET', 'TASK_DISCARDED'
        ].includes(String(event.event_type)))
        || !failure || eventsInCycle.indexOf(failure) <= compileBoundary || failure.event_type !== 'FULL_SUITE_VALIDATION_FAILED'
        || failure.actor !== 'gate' || failure.outcome !== 'FAIL' || !failureEvent || !isPlainRecord(details)
        || !selection.config.enabled || selection.selection.status !== 'current' || !plan?.binding || !plan.targets.length
        || plan.binding.preflight_sha256 !== fileSha256(input.preflightPath)
        || plan.binding.task_mode_entry_sha256 !== validationDigest(input.entryLine)
        || !isPlainRecord(details.cycle_binding) || details.cycle_binding.task_id !== taskId
        || details.cycle_binding.preflight_sha256 !== plan.binding.preflight_sha256
        || details.cycle_binding.compile_gate_timestamp !== compile.timestamp_utc
        || !isPlainRecord(compile.details) || compile.details.preflight_hash_sha256 !== plan.binding.preflight_sha256)
        return refuseScopeExpansion('requires a current authenticated failed mandatory task test and matching compile and selection.');
    return { details, cycleBinding: details.cycle_binding, failureEvent, command: selection.selection.command, plan };
}

function readBoundFailureArtifact(repoRoot: string, taskId: string, current: ReturnType<typeof readCurrentTestFailure>) {
    const { details, cycleBinding, plan } = current;
    const processScope = validationDigest([cycleBinding.scope_binding, plan]);
    const failurePath = joinOrchestratorPath(repoRoot, 'runtime/reviews/' + taskId + '-full-suite-validation.json');
    if (typeof details.artifact_path !== 'string' || path.resolve(details.artifact_path) !== path.resolve(failurePath))
        return refuseScopeExpansion('requires the current native task-test failure artifact.');
    const retained = readValidationFile(repoRoot, path.relative(repoRoot, failurePath).replace(/\\/gu, '/'), MAX_ARTIFACT_BYTES);
    const artifact: unknown = JSON.parse(retained.bytes.toString('utf8'));
    if (!isPlainRecord(artifact) || details.artifact_sha256 !== retained.identity.sha256
        || artifact.status !== 'FAILED' || artifact.enabled !== true || artifact.required === false
        || artifact.command_executed === false || artifact.timed_out !== false
        || artifact.out_of_scope_failure_detected === true || artifact.harness_failure_detected === true
        || artifact.in_scope_failure_detected !== true || !isPlainRecord(artifact.failure_evidence)
        || artifact.failure_evidence.failure_kind !== 'assertion'
        || artifact.command !== current.command || details.command !== artifact.command
        || !isDeepStrictEqual(artifact.cycle_binding, cycleBinding)
        || !isDeepStrictEqual(artifact.task_test_validation_plan, plan)
        || taskValidationProcessViolations(plan, artifact.task_test_process_evidence, 'failure').length
        || !isPlainRecord(artifact.task_test_process_evidence)
        || !Array.isArray(artifact.task_test_process_evidence.invocations)
        || artifact.task_test_process_evidence.invocations.some(invocation => !isPlainRecord(invocation)
            || invocation.scope_before !== processScope))
        return refuseScopeExpansion('requires an executed selected test failure with the current task and workspace binding.');
    const invocations = artifact.task_test_process_evidence.invocations;
    return {
        sha256: retained.identity.sha256,
        topFailures: artifact.failure_evidence.top_failures,
        failedTests: new Set(plan.targets.filter(target => invocations[target.invocation]?.exit_code).map(target => target.path))
    };
}

/** Accept the added files only when each diagnosis cites an assertion failure of the current mandatory task test. */
export function readMandatoryTestFailure(input: { repoRoot: string; taskId: string; preflightPath: string;
    eventsInCycle: TimelineEvents; entryLine: string; addedFiles: string[]; citedChecks: readonly CitedCheck[]; roles: RepairPathRoles;
}): { failure_event_sha256: string; failure_artifact_sha256: string } {
    const { repoRoot, taskId, addedFiles, citedChecks, roles } = input;
    const current = readCurrentTestFailure(input);
    const { plan } = current;
    const { sha256, topFailures, failedTests } = readBoundFailureArtifact(repoRoot, taskId, current);
    if (!Array.isArray(topFailures) || citedChecks.some(check => !failedTests.has(check.test)
        || !topFailures.some(failure => isPlainRecord(failure) && failure.kind === 'assertion'
            && failure.source === 'main_output' && failure.test_name === check.observed
            && (typeof failure.file_path === 'string'
                ? validationPathKey(path.relative(repoRoot, path.resolve(repoRoot, failure.file_path))) === validationPathKey(check.test)
                : failedTests.size === 1))))
        return refuseScopeExpansion('each diagnosis must cite an exact selected test target and an observed assertion failure attributable to it.');

    const testsAndSupport = new Set([...plan.targets, ...plan.support, ...plan.inputs].map(item => validationPathKey(item.path)));
    for (const [i, file] of addedFiles.entries()) {
        if (failedTests.has(file) && citedChecks[i].test === file) continue;
        if (roles.isTestResource(file) && (!testsAndSupport.has(validationPathKey(file))
            || plan.support.some(item => item.path === file && item.role === 'fixture' && item.targets.includes(citedChecks[i].test)))) continue;
        if (!roles.isRuntimeSource(file) || roles.isTest(file)
            || testsAndSupport.has(validationPathKey(file)))
            return refuseScopeExpansion('candidate is not an unchanged ordinary tracked source: ' + file);
    }
    return { failure_event_sha256: current.failureEvent, failure_artifact_sha256: sha256 };
}
