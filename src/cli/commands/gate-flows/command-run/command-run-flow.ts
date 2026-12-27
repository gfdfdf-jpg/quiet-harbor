import * as fs from 'node:fs';
import { resolveGardaCliPrefix } from '../../../../core/garda-cli-prefix';
import { appendMandatoryTaskEvent, appendTaskEventAsync } from '../../../../gate-runtime/task-events-io';
import { buildOutputTelemetry, formatVisibleSavingsLine } from '../../../../gate-runtime/token-telemetry';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { EXIT_GATE_FAILURE, EXIT_SUCCESS } from '../../../exit-codes';
import {
    closeReservedIntermediateArtifacts,
    reserveIntermediateArtifacts,
    resolveArtifacts,
    writeReservedIntermediateFile,
    type IntermediateCommandArtifacts,
    type ReservedIntermediateArtifacts
} from './intermediate-command-artifacts';
import { executeObservedIntermediateCommand, type ObservedIntermediateExecution } from './intermediate-command-execution';
import { evaluateIntermediateOutcome, formatRejectedLines, formatTelemetryLine, renderVisibleLines } from './intermediate-command-outcome';
import {
    authenticateSuccessfulCompositionRecord,
    buildIntermediateCommandRecord,
    persistCommandEvent,
    type IntermediateCommandStatus
} from './intermediate-command-record';
import {
    admitIntermediateCommand,
    normalizeOptionalString,
    readIntermediateCommandRequest,
    type AdmittedIntermediateCommand,
    type IntermediateCommandRequest,
    type RunIntermediateCommandOptions
} from './intermediate-command-request';
import { runIntermediateGroups } from './intermediate-groups';
import { runRecipeCommand } from './recipe-command-flow';

export type { RunIntermediateCommandOptions } from './intermediate-command-request';

interface IntermediateCommandResult {
    exitCode: number;
    outputLines: string[];
}

function requireEvidenceSha256(filePath: string, label: string): string {
    const sha256 = gateHelpers.fileSha256(filePath);
    if (!sha256) throw new Error(`Unable to hash intermediate command ${label} '${filePath}'.`);
    return sha256;
}

function encodeCommandOutput({ result, reports }: ObservedIntermediateExecution): string {
    const streamOutput = `${result.outputLines.join('\n')}\n`;
    return reports ? JSON.stringify({ stdout_base64: Buffer.from(streamOutput).toString('base64'),
        stderr_base64: '', report_capture: reports }) : streamOutput;
}

function buildFailedValidationHint(repoRoot: string, taskId: string): string {
    if (!gateHelpers.isOrchestratorSourceCheckout(repoRoot)) {
        return 'Before editing, add related project files yourself. Repeat the path flag for each addition. '
            + `${resolveGardaCliPrefix(repoRoot)} gate restart-coherent-cycle --task-id "${taskId}" --repo-root "." `
            + '--planned-changed-file "<related path>"';
    }
    return 'If the log identifies a failing test, request unchanged tracked tests and test resources together before editing: '
        + `${resolveGardaCliPrefix(repoRoot)} gate restart-coherent-cycle --task-id "${taskId}" --repo-root "." `
        + '--planned-changed-file "<path>" --allow-plan-drift-reason "<JSON>"\n'
        + 'Pass the JSON as one argument. Repeat the path flag and JSON entry only for files to add. Cite the failing test even if it needs no edits. '
        + 'Omit --changed-file and --allow-plan-drift.\n'
        + '{"<path>":{"test":"<failing test path>","observed":"<exact log text>","reason":"<why>","change":"<fix>"}}';
}

function resolveIntermediateExitCode(
    status: IntermediateCommandStatus,
    { result, reports }: ObservedIntermediateExecution,
    expectFailure: boolean,
    grouped: boolean
): number {
    if (grouped && status !== 'PASSED' || reports?.violations.length) return EXIT_GATE_FAILURE;
    if (expectFailure) return status === 'PENDING_REVIEW' ? EXIT_SUCCESS : EXIT_GATE_FAILURE;
    return result.exitCode;
}

export async function runIntermediateCommandCommand(
    options: RunIntermediateCommandOptions,
): Promise<IntermediateCommandResult> {
    // Grouped children share one timeline lock. Serialize only event writes using the existing synchronous writer.
    if (options.groups !== undefined) return runIntermediateGroups(options, args => runOneIntermediateCommand(args, true));
    return runOneIntermediateCommand(options, false);
}

async function runOneIntermediateCommand(options: RunIntermediateCommandOptions, grouped: boolean): Promise<IntermediateCommandResult> {
    if (options.recipeId !== undefined) return runRecipeCommand(options);
    const request = readIntermediateCommandRequest(options);
    const { repoRoot, taskId, command, commandSource } = request;
    const admission = admitIntermediateCommand(request, options.selectedCases);
    if ('refusal' in admission) {
        return { exitCode: EXIT_GATE_FAILURE, outputLines: formatRejectedLines(admission.refusal, commandSource, command) };
    }
    const artifacts = resolveArtifacts(
        repoRoot,
        taskId,
        commandSource,
        command,
        normalizeOptionalString(options.artifactPath),
        normalizeOptionalString(options.outputPath),
    );
    const reserved = reserveIntermediateArtifacts(repoRoot, artifacts);
    try {
        return await runReservedCommand(options, grouped, request, admission, artifacts, reserved);
    } finally {
        closeReservedIntermediateArtifacts(reserved);
    }
}

async function runReservedCommand(
    options: RunIntermediateCommandOptions,
    grouped: boolean,
    request: IntermediateCommandRequest,
    admission: AdmittedIntermediateCommand,
    artifacts: IntermediateCommandArtifacts,
    reserved: ReservedIntermediateArtifacts
): Promise<IntermediateCommandResult> {
    const { repoRoot, taskId, commandSource, expectFailure } = request;
    const eventsRoot = normalizeOptionalString(options.eventsRoot);
    const execution = await executeObservedIntermediateCommand({
        request, admission, artifacts, eventsRoot, signal: options.signal, declaredFailure: options.expectFailure === true, grouped
    });
    const { result } = execution;
    const actualOutput = encodeCommandOutput(execution);
    writeReservedIntermediateFile(reserved.output, actualOutput);
    const output = { path: artifacts.outputPath, sha256: requireEvidenceSha256(artifacts.outputPath, 'output artifact'),
        sizeBytes: fs.statSync(artifacts.outputPath).size };
    const outcome = evaluateIntermediateOutcome(request, admission.nativeScope, execution);
    const { status } = outcome;
    const visibleLines = renderVisibleLines(request, admission, outcome, execution, artifacts, options.selectedCases !== undefined);
    const telemetry = buildOutputTelemetry(result.outputLines, visibleLines, {
        filterMode: 'compact_summary',
        parserName: 'intermediate-command',
        parserStrategy: status === 'PASSED'
            ? 'status_summary'
            : status === 'PENDING_REVIEW'
                ? 'bounded_expected_failure_tail'
                : 'bounded_failure_tail',
    });
    const record = authenticateSuccessfulCompositionRecord(repoRoot,
        buildIntermediateCommandRecord({ request, admission, execution, status, output, telemetry }),
        actualOutput, execution.authorityBefore);
    writeReservedIntermediateFile(reserved.artifact, `${JSON.stringify(record, null, 2)}\n`);
    await persistCommandEvent(
        repoRoot,
        record,
        { path: artifacts.artifactPath, sha256: requireEvidenceSha256(artifacts.artifactPath, 'artifact') },
        eventsRoot,
        grouped ? appendMandatoryTaskEvent : appendTaskEventAsync,
    );

    const savingsLine = formatVisibleSavingsLine(telemetry, {
        label: 'intermediate-command',
        minimumSavedChars: 0,
        minimumSavedTokens: 0,
    });
    const outputLines = [...visibleLines, `OutputTelemetry: ${formatTelemetryLine(telemetry)}`];
    if (commandSource === 'validation' && status === 'FAILED' && result.exitCode && !result.outputTruncated) {
        outputLines.push(buildFailedValidationHint(repoRoot, taskId));
    }
    return {
        exitCode: resolveIntermediateExitCode(status, execution, expectFailure, grouped),
        outputLines: savingsLine ? [...outputLines, savingsLine] : outputLines,
    };
}
