import { redactSecretText } from '../../../../core/redaction';
import { formatTaskStubSignal, type TaskStubSignal } from '../../../../core/task-stub-signals';
import {
    formatCompileInfraRecoveryHintLine,
    type classifyCompileInfraRecoveryHint
} from '../../../../gates/compile/compile-infra-recovery-hints';
import type { RawOutputRetentionEvidence } from '../../../../gate-runtime/output-log-retention';
import * as gateHelpers from '../../../../gates/shared/helpers';
import type { PlanDriftResult } from '../../../../schemas/task-plan';
import type { CompileCarryOrigin } from './compile-flow-carried-pass';
import {
    formatCompileFailureLine,
    formatCompileOutputRetentionLine,
    type CompileCommandExecutionSummary,
    type CompileOutputPresentation
} from './compile-flow-execution-retention';

/** What a passed compile printed: in this gate run, or in the run whose pass it carries. */
export interface CompileOutputFacts {
    errorCount: number;
    warningCount: number;
    /** The kept log; null when the output was not kept. */
    outputPath: string | null;
    retention: RawOutputRetentionEvidence;
}

function formatFilteredOutput({ filteredOutput, telemetrySummary }: CompileOutputPresentation): string[] {
    if (filteredOutput.lines.length === 0) {
        return [];
    }
    if (telemetrySummary.parser_mode === 'FULL' || telemetrySummary.parser_mode === 'DEGRADED') {
        return [
            `CompileOutputCompactSummary: parser=${telemetrySummary.parser_name} mode=${telemetrySummary.parser_mode} strategy=${telemetrySummary.parser_strategy}`,
            ...filteredOutput.lines
        ];
    }
    return [
        telemetrySummary.filter_mode.startsWith('profile:') && telemetrySummary.fallback_mode === 'none'
            ? `CompileOutputFilteredLines: profile=${telemetrySummary.filter_mode}`
            : 'CompileOutputFilteredLines:',
        ...filteredOutput.lines
    ];
}

export function formatCompileFailureOutput(outcome: {
    durationMs: number;
    execution: CompileCommandExecutionSummary;
    presentation: CompileOutputPresentation;
    outputPath: string;
    exitCode: number;
    reason: string;
    infraRecoveryHint: ReturnType<typeof classifyCompileInfraRecoveryHint>;
}): string[] {
    const { execution, presentation } = outcome;
    const outputPath = gateHelpers.normalizePath(outcome.outputPath);
    const outputLines = [
        'COMPILE_GATE_FAILED',
        `CompileSummary: FAILED | duration_ms=${outcome.durationMs} | exit_code=${outcome.exitCode} | errors=${execution.errorCount} | warnings=${execution.warningCount}`,
        `CompileOutputPath: ${outputPath}`
    ];
    if (execution.selectedInvocationExecutable && execution.selectedInvocationIndex !== null) {
        outputLines.push(`CompileInvocation: command=${execution.selectedCommandIndex}; invocation=${execution.selectedInvocationIndex}; executable=${redactSecretText(JSON.stringify(execution.selectedInvocationExecutable))}`);
    }
    outputLines.push(formatCompileOutputRetentionLine(presentation.compileOutputRetention));
    outputLines.push(...formatFilteredOutput(presentation));
    if (presentation.visibleSavingsLine) {
        outputLines.push(presentation.visibleSavingsLine);
    }
    const infraRecoveryHintLine = formatCompileInfraRecoveryHintLine(outcome.infraRecoveryHint);
    if (infraRecoveryHintLine) {
        outputLines.push(infraRecoveryHintLine);
    }
    outputLines.push(`Reason: ${outcome.reason}`);
    // Keep the failed step and log path last so callers that show only the tail still see them.
    const failureLine = formatCompileFailureLine(execution.failureSummary, presentation.retainCompileOutput ? outputPath : null);
    if (failureLine) outputLines.push(failureLine);
    return outputLines;
}

export function formatCompileSuccessOutput(outcome: {
    durationMs: number;
    output: CompileOutputFacts;
    visibleSavingsLine: string | null;
    carriedFrom: CompileCarryOrigin | null;
    coverageWarning: string | null;
    stubSignals: TaskStubSignal[];
    planDrift: PlanDriftResult | null;
    /** Lines about files outside the task that changed again. */
    foreignChanges: string[];
}): string[] {
    const { output, visibleSavingsLine, carriedFrom, coverageWarning, stubSignals, planDrift } = outcome;
    const outputLines = [
        'COMPILE_GATE_PASSED',
        `CompileSummary: PASSED | duration_ms=${outcome.durationMs} | exit_code=0 | errors=${output.errorCount} | warnings=${output.warningCount}`
    ];
    if (carriedFrom) {
        outputLines.push(`CompileCarried: no file changed since the compile of ${carriedFrom.compiled_at_utc} `
            + `(duration_ms=${carriedFrom.duration_ms}), so its result stays valid and no command was run again.`);
    }
    outputLines.push(...outcome.foreignChanges);
    if (coverageWarning) outputLines.push('WARNING: ' + coverageWarning);
    if (stubSignals.length) {
        outputLines.push('Fix real stubs and rerun compile; intentional or ambiguous lines go to the independent review as listed.',
            ...stubSignals.map(signal => `StubSignal: ${formatTaskStubSignal(signal)}`));
    }
    if (planDrift) {
        outputLines.push(`PlanDrift: ${planDrift.status}`);
        if (planDrift.status === 'PLAN_DRIFT') {
            outputLines.push(`PlanDriftExtraFiles: ${planDrift.extra_files.join(', ')}`);
        }
    }
    if (output.outputPath) {
        outputLines.push(`CompileOutputPath: ${gateHelpers.normalizePath(output.outputPath)}`);
    }
    outputLines.push(formatCompileOutputRetentionLine(output.retention));
    if (visibleSavingsLine) {
        outputLines.push(visibleSavingsLine);
    }
    return outputLines;
}
