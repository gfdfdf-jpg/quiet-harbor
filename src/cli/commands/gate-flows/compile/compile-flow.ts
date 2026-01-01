import * as path from 'node:path';
import {
    EXIT_GATE_FAILURE
} from '../../../exit-codes';
import {
    appendMandatoryTaskEventAsync,
    assertValidTaskId
} from '../../../../gate-runtime/task-events';
import { classifyCompileInfraRecoveryHint } from '../../../../gates/compile/compile-infra-recovery-hints';
import { uncoveredCompileRoots } from '../../../../gates/compile/compile-root-coverage';
import {
    removeArtifactIfExists,
    resolveDefaultMetricsPath,
    resolveDefaultReviewsPath,
    resolvePathForWrite,
    writeCompileEvidence,
    writeTextArtifact
} from '../../../gate-cli/gates-artifacts';
import {
    parseBooleanOption,
    parseIntOption
} from '../../../gate-cli/gates-parser';
import { requireResolvedPath } from '../../shared-command-utils';
import {
    getErrorMessage,
    resolveOrchestratorRoot,
    appendMetricsIfEnabled
} from './gate-flow-helpers';
import { resolveOutputFiltersPath } from './output-budget-filter';
import { buildCompileGateContext } from './compile-flow-evidence';
import { buildCompileOutputPresentation } from './compile-flow-execution-retention';
import { formatNewForeignChanges } from './compile-flow-foreign-changes';
import { formatCompileFailureOutput, formatCompileSuccessOutput } from './compile-flow-output';
import { performCompile, unstartedCompileRun } from './compile-flow-run';
import { readInitialCompileScopeFacts, type CompileScopeRequest } from './compile-flow-scope-admission';
import { appendNextStepRecoveryHint } from './compile-flow-shared-evidence';

export { runClassifyChangeCommand } from './compile-flow-classify';
export type { ClassifyChangeCommandOptions, ClassifyChangeCommandResult } from './compile-flow-classify';
export { formatClassifyChangeConsoleOutput } from './compile-flow-classify-summary';

export interface CompileGateCommandOptions {
    repoRoot?: string;
    taskId?: unknown;
    taskModePath?: string;
    rulePackPath?: string;
    failTailLines?: unknown;
    metricsPath?: string;
    outputFiltersPath?: string;
    compileEvidencePath?: string;
    compileOutputPath?: string;
    commandsPath?: string;
    preflightPath?: string;
    emitMetrics?: unknown;
    allowPlanDrift?: unknown;
    allowPlanDriftReason?: string;
    allowFullTestCompileCommand?: unknown;
    allowFullTestCompileCommandReason?: string;
    compileCommand?: string;
    compileNotApplicableReason?: string;
}

function resolveCompileGateOptions(options: CompileGateCommandOptions) {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const failTailLines = parseIntOption(options.failTailLines, 50, 1);
    const metricsPath = options.metricsPath
        ? requireResolvedPath(resolvePathForWrite(options.metricsPath, repoRoot), 'MetricsPath')
        : resolveDefaultMetricsPath(repoRoot);
    const outputFiltersPath = resolveOutputFiltersPath(repoRoot, options.outputFiltersPath || '');
    const evidencePath = options.compileEvidencePath
        ? requireResolvedPath(resolvePathForWrite(options.compileEvidencePath, repoRoot), 'CompileEvidencePath')
        : resolveDefaultReviewsPath(repoRoot, `${taskId}-compile-gate.json`);
    const outputPath = options.compileOutputPath
        ? requireResolvedPath(resolvePathForWrite(options.compileOutputPath, repoRoot), 'CompileOutputPath')
        : resolveDefaultReviewsPath(repoRoot, `${taskId}-compile-output.log`);
    const allowFullTestCompileCommand = parseBooleanOption(options.allowFullTestCompileCommand, false);
    const allowFullTestCompileCommandReason = String(options.allowFullTestCompileCommandReason || '').trim();
    if (allowFullTestCompileCommand && !allowFullTestCompileCommandReason) {
        throw new Error('--allow-full-test-compile-command requires --allow-full-test-compile-command-reason.');
    }
    const request: CompileScopeRequest = {
        repoRoot, orchestratorRoot, taskId,
        taskModePath: String(options.taskModePath || ''),
        rulePackPath: String(options.rulePackPath || '')
    };
    return {
        request, failTailLines, metricsPath, outputFiltersPath, evidencePath, outputPath,
        fullTestCompileApproval: { allowFullTestCompileCommand, allowFullTestCompileCommandReason }
    };
}

/**
 * Publishes the result as metrics, then the mandatory task event, then the evidence artifact.
 * Returns the reason recorded for a failed gate, or null when the gate passed.
 */
async function publishCompileOutcome(
    { orchestratorRoot, repoRoot, taskId }: CompileScopeRequest,
    paths: { metricsPath: string; evidencePath: string },
    emitMetrics: unknown,
    gateContext: Record<string, unknown>,
    failure: string | null
): Promise<string | null> {
    const event = {
        timestamp_utc: new Date().toISOString(),
        event_type: 'compile_gate_check',
        status: failure ? 'FAILED' : 'PASSED',
        task_id: taskId,
        ...(failure ? { error: failure } : {}),
        ...gateContext
    };
    appendMetricsIfEnabled(repoRoot, paths.metricsPath, event, parseBooleanOption(emitMetrics, true));
    let reason = failure;
    try {
        if (failure) {
            await appendMandatoryTaskEventAsync(orchestratorRoot, taskId, 'COMPILE_GATE_FAILED', 'FAIL', 'Compile gate failed.', event);
        } else {
            await appendMandatoryTaskEventAsync(orchestratorRoot, taskId, 'COMPILE_GATE_PASSED', 'PASS', 'Compile gate passed.', event);
        }
    } catch (error: unknown) {
        reason = failure
            ? `Compile gate failed and mandatory lifecycle event 'COMPILE_GATE_FAILED' could not be appended. Original gate error: ${failure} | Event append error: ${getErrorMessage(error)}`
            : `Compile gate succeeded but mandatory lifecycle event 'COMPILE_GATE_PASSED' could not be appended. ${getErrorMessage(error)}`;
    }
    writeCompileEvidence(paths.evidencePath, taskId, gateContext, reason ? 'FAILED' : 'PASSED', reason ? 'FAIL' : 'PASS', reason);
    return reason;
}

export async function runCompileGateCommand(options: CompileGateCommandOptions): Promise<{ outputLines: string[]; exitCode: number }> {
    const { request, failTailLines, outputFiltersPath, outputPath, fullTestCompileApproval, ...paths } = resolveCompileGateOptions(options);
    const { repoRoot, taskId } = request;
    const startedAt = Date.now();
    const scope = readInitialCompileScopeFacts(request);
    const run = unstartedCompileRun();
    let failure: string | null;
    try {
        failure = await performCompile(run, scope, request, options, fullTestCompileApproval);
    } catch (error) {
        failure = getErrorMessage(error);
    }
    const { selection, execution, carried, stubSignals } = run;
    if (failure) failure = appendNextStepRecoveryHint(failure, repoRoot, taskId);
    const infraRecoveryHint = failure
        ? classifyCompileInfraRecoveryHint({ outputLines: execution.outputLines, errorMessage: failure })
        : null;

    const durationMs = Math.max(0, Date.now() - startedAt);
    const presentation = buildCompileOutputPresentation({
        ...execution,
        budgetTokensForOutputFilters: scope.outputBudgetTokens,
        compileCommands: selection.commands,
        exceptionMessage: failure,
        failTailLines,
        outputFiltersPath
    });
    if (run.commandsStarted) {
        if (presentation.retainCompileOutput) {
            writeTextArtifact(outputPath, presentation.compileOutputText);
        } else {
            removeArtifactIfExists(outputPath);
        }
    }

    const failureExitCode = execution.exceptionMessage ? execution.exitCode : EXIT_GATE_FAILURE;
    const currentContext = buildCompileGateContext({
        repoRoot, scope, selection, execution, presentation, stubSignals, infraRecoveryHint, outputPath, outputFiltersPath, durationMs,
        inputFingerprint: run.inputFingerprint, compileStartTaskSequence: run.startTaskSequence, generatedArtifacts: run.generatedArtifacts, evidencePath: paths.evidencePath,
        exitCode: failure ? failureExitCode : 0
    });
    const gateContext = carried && !failure ? { ...currentContext, ...carried.execution, carried_from: carried.origin } : currentContext;
    const reason = await publishCompileOutcome(request, paths, options.emitMetrics, gateContext, failure);
    if (failure && reason) {
        return {
            outputLines: formatCompileFailureOutput({
                durationMs, execution, presentation, outputPath, exitCode: failureExitCode, reason, infraRecoveryHint
            }),
            exitCode: EXIT_GATE_FAILURE
        };
    }
    const output = carried?.output ?? { errorCount: execution.errorCount, warningCount: execution.warningCount,
        outputPath: presentation.retainCompileOutput ? outputPath : null, retention: presentation.compileOutputRetention };
    if (reason) {
        return {
            outputLines: [
                'COMPILE_GATE_FAILED',
                `CompileSummary: FAILED | duration_ms=${durationMs} | exit_code=0 | errors=${output.errorCount} | warnings=${output.warningCount}`,
                `Reason: ${reason}`
            ],
            exitCode: EXIT_GATE_FAILURE
        };
    }
    const coverageWarning = uncoveredCompileRoots(selection.configuredCommand, scope.workspaceSnapshot?.changed_files ?? [], repoRoot,
        scope.workspaceSnapshot?.git_change_classification?.file_classifications,
        selection.source === 'task_local' ? selection.commands : []);
    return {
        outputLines: formatCompileSuccessOutput({
            durationMs, output, visibleSavingsLine: presentation.visibleSavingsLine, carriedFrom: carried?.origin ?? null,
            coverageWarning, stubSignals, planDrift: scope.planDrift,
            foreignChanges: formatNewForeignChanges({
                repoRoot, taskId, taskModeEvidence: scope.taskModeEvidence, preflightPath: scope.preflightPath,
                rulePackPath: request.rulePackPath, detectionSource: scope.preflightContext?.detection_source ?? '',
                authorizedFiles: scope.workspaceSnapshot?.authorized_files ?? []
            }, scope.newForeignChanges)
        }),
        exitCode: 0
    };
}
