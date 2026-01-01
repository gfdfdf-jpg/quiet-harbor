import { assertCurrentIntermediateSelection } from '../../../../core/intermediate-selected-cases';
import { validationPathKey } from '../../../../core/validation-relative-path';
import { classifyExpectedRedOutput } from '../../../../gates/full-suite/full-suite-validation-failure-evidence';
import { EXIT_SUCCESS } from '../../../exit-codes';
import type { IntermediateCommandArtifacts } from './intermediate-command-artifacts';
import type { ObservedIntermediateExecution } from './intermediate-command-execution';
import type { IntermediateCommandStatus } from './intermediate-command-record';
import type { AdmittedIntermediateCommand, IntermediateCommandRequest, IntermediateCommandSource } from './intermediate-command-request';
import { getCurrentIntermediateTestTargets } from './intermediate-command-scope';

const DEFAULT_FAILURE_TAIL_LINES = 50;

function boundedTail(lines: string[]): string[] {
    if (lines.length <= DEFAULT_FAILURE_TAIL_LINES) {
        return lines;
    }
    return lines.slice(lines.length - DEFAULT_FAILURE_TAIL_LINES);
}

function formatStatusLines(
    status: IntermediateCommandStatus,
    commandSource: IntermediateCommandSource,
    command: string,
    exitCode: number,
    durationMs: number,
    artifactPath: string,
    outputPath: string,
): string[] {
    const statusLabel = status === 'PENDING_REVIEW'
        ? 'TEST_FIRST_ASSERTION_SEMANTICS_PENDING'
        : status === 'EXPECTED_FAILURE'
        ? 'TEST_FIRST_EXPECTED_FAILURE_RECORDED'
        : status === 'UNEXPECTED_PASS'
            ? 'TEST_FIRST_EXPECTED_FAILURE_NOT_REPRODUCED'
            : `INTERMEDIATE_COMMAND_${status}`;
    return [
        statusLabel,
        `CommandSource: ${commandSource}`,
        `Command: ${command}`,
        `ExitCode: ${exitCode}`,
        `DurationMs: ${durationMs}`,
        `ArtifactPath: ${artifactPath}`,
        `OutputArtifact: ${outputPath}`,
    ];
}

export function formatRejectedLines(message: string, commandSource: IntermediateCommandSource, command: string): string[] {
    return [
        'INTERMEDIATE_COMMAND_REJECTED',
        `CommandSource: ${commandSource}`,
        `Command: ${command}`,
        `Reason: ${message}`,
    ];
}

export function formatTelemetryLine(telemetry: Record<string, unknown>): string {
    return [
        `raw_lines=${telemetry.raw_line_count ?? 0}`,
        `visible_lines=${telemetry.filtered_line_count ?? 0}`,
        `estimated_saved_chars=${telemetry.estimated_saved_chars ?? 0}`,
        `estimated_saved_tokens=${telemetry.estimated_saved_tokens ?? 0}`,
    ].join('; ');
}

/** Whether a failed run is one intact invocation of the admitted changed tests whose RED a review can judge. */
function isSemanticRedCandidate(
    { repoRoot, command, reportFiles, expectFailure }: IntermediateCommandRequest,
    nativeScope: AdmittedIntermediateCommand['nativeScope'],
    { result, selectionBinding, nativeScopeAfter }: ObservedIntermediateExecution,
    testFailure: ReturnType<typeof classifyExpectedRedOutput> | null
): boolean {
    if (!selectionBinding) return false;
    const redTargets = getCurrentIntermediateTestTargets(repoRoot, command, nativeScope.changed_files, selectionBinding.before);
    if (!expectFailure || redTargets.length === 0 || result.exitCode <= 0
        || result.timedOut || result.cancelled || result.invocations?.length !== 1
        || result.terminationSignal || result.outputTruncated || result.sinkError !== undefined
        || result.invocations[0].exitCode !== result.exitCode || result.invocations[0].executionError
        || nativeScopeAfter?.preflight_sha256 !== nativeScope.preflight_sha256
        || nativeScopeAfter?.scope_content_sha256 !== nativeScope.scope_content_sha256
        || testFailure === 'not-test-failure'
        || !selectionBinding.before.cases.every(claim => nativeScope.changed_files.includes(claim.source))) return false;
    const reportPaths = new Set(reportFiles.map(report => validationPathKey(report.path)));
    try {
        assertCurrentIntermediateSelection(repoRoot, selectionBinding, selectionBinding.before.sources
            .filter(source => !reportPaths.has(validationPathKey(source.path))).map(source => source.path));
        return true;
    } catch {
        // Changed source identities cannot become semantic review candidates.
        return false;
    }
}

function resolveCommandStatus(
    expectFailure: boolean,
    { result, reports }: ObservedIntermediateExecution,
    semanticCandidate: boolean
): IntermediateCommandStatus {
    if (reports?.violations.length || result.terminationSignal || result.sinkError !== undefined) return 'FAILED';
    if (!expectFailure) return result.exitCode === EXIT_SUCCESS ? 'PASSED' : 'FAILED';
    // A RED is read from its output, so an incomplete output cannot prove one.
    if (result.outputTruncated) return 'FAILED';
    if (result.timedOut || result.cancelled) return 'FAILED';
    if (result.exitCode === EXIT_SUCCESS) return 'UNEXPECTED_PASS';
    return semanticCandidate ? 'PENDING_REVIEW' : 'FAILED';
}

export interface IntermediateCommandOutcome {
    status: IntermediateCommandStatus;
    /** An expected RED failed before any test did. */
    stoppedBeforeTests: boolean;
}

export function evaluateIntermediateOutcome(
    request: IntermediateCommandRequest,
    nativeScope: AdmittedIntermediateCommand['nativeScope'],
    execution: ObservedIntermediateExecution
): IntermediateCommandOutcome {
    const { result } = execution;
    // RED is a failed test, never a build, compile, dependency or timeout stop.
    const testFailure = request.expectFailure && result.exitCode > 0 ? classifyExpectedRedOutput(result.outputLines) : null;
    const status = resolveCommandStatus(request.expectFailure, execution,
        isSemanticRedCandidate(request, nativeScope, execution, testFailure));
    return { status, stoppedBeforeTests: testFailure === 'not-test-failure' && status === 'FAILED' };
}

export function renderVisibleLines(
    request: IntermediateCommandRequest,
    { purpose, nativeScope, selection }: AdmittedIntermediateCommand,
    { status, stoppedBeforeTests }: IntermediateCommandOutcome,
    { result, durationMs, reports }: ObservedIntermediateExecution,
    artifacts: IntermediateCommandArtifacts,
    casesDeclared: boolean
): string[] {
    const { repoRoot, command, commandSource } = request;
    const statusLines = formatStatusLines(
        status,
        commandSource,
        command,
        result.exitCode,
        durationMs,
        artifacts.artifactPath,
        artifacts.outputPath,
    );
    if (commandSource === 'targeted-test' && status === 'FAILED' && !request.expectFailure) {
        statusLines.push('Diagnose this failure in the current task. Fix a regression or correct stale test data without weakening assertions. '
            + 'Resolve environment errors before retrying. A focused probe alone cannot establish an unrelated failure or create a DRAFT.');
    }
    if (purpose === 'test' && selection && !casesDeclared
        && getCurrentIntermediateTestTargets(repoRoot, command, nativeScope.changed_files, selection).length === 0) {
        statusLines.push('No changed test file matched the command. Add --selected-case <file> to identify the source '
            + 'and use a file-bearing selector or retained case evidence to establish what ran.');
    }
    if (status === 'PASSED' && result.outputTruncated) {
        statusLines.push('The command output was truncated at the capture limit. The exit code decides this result, but review '
            + 'evidence needs the complete output: rerun with less output to use the run as evidence.');
    }
    if (status === 'PASSED') return statusLines;
    const redRefusal = stoppedBeforeTests
        ? ['Reason: the tests did not run to a failed test, so this is not a RED. Fix the build (for example add -am for a '
            + 'Maven submodule so its dependencies are built; if the test does not compile because the class under test does not '
            + 'exist yet, add a minimal stub so the test compiles and fails on an assertion), make sure the command runs the task '
            + 'tests, and rerun it with --expect-failure.']
        : [];
    return [...statusLines, ...redRefusal, ...reports?.violations ?? [], ...boundedTail(result.outputLines)];
}
