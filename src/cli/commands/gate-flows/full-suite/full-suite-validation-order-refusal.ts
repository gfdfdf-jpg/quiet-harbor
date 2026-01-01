import * as path from 'node:path';
import { isFullSuiteNotRequiredForDocsOnlyScope } from '../../../../gates/full-suite/full-suite-validation';
import { loadTaskFullSuiteConfig } from '../../../../gates/full-suite/task-full-suite-config';
import type { NextStepResult } from '../../../../gates/next-step';
import { readNextStepCommandExecution } from '../../../../gates/next-step/next-step-command-execution';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import { readOutOfOrderTaskTestRefusal } from '../support/out-of-order-gate-guard';
import { readCurrentSuccessfulFullSuiteTerminalEvidence } from './full-suite-interrupted-run-evidence';
import type { FullSuiteValidationCommandOptions, FullSuiteValidationCommandResult } from './full-suite-validation-flow-types';
import { runFullSuiteValidationPreflightPipeline } from './full-suite-validation-preflight-pipeline';

/** The answer given instead of a run while next-step routes the current cycle elsewhere; null when the tests may run. */
export function readTaskTestOrderRefusal(
    options: FullSuiteValidationCommandOptions,
    currentTestRoute?: NextStepResult
): FullSuiteValidationCommandResult | null {
    const taskId = String(options.taskId || '').trim();
    const selected = currentTestRoute?.commands.length === 1
        ? readNextStepCommandExecution(currentTestRoute.commands[0])?.operation : undefined;
    const routedHere = currentTestRoute?.task_id === taskId && currentTestRoute.next_gate === 'full-suite-validation'
        && currentTestRoute.status === 'READY' && selected?.operation_id === 'task-test-validation'
        && selected.arguments.task_id === taskId && selected.arguments.preflight_path === options.preflightPath;
    const refusal = taskId && !routedHere && readOutOfOrderTaskTestRefusal(path.resolve(String(options.repoRoot || '.')), taskId, 'task-test-validation');
    if (!refusal) return null;
    return refusal.stillValidAnswer && hasCurrentTaskTestResult(options)
        ? { outputText: refusal.stillValidAnswer + '\n', exitCode: 0 }
        : { outputText: refusal.refusal + '\n', exitCode: EXIT_GATE_FAILURE };
}

/** The requested preflight is the current one and a result that counts is recorded for exactly this preflight and compile. */
function hasCurrentTaskTestResult(options: FullSuiteValidationCommandOptions): boolean {
    try {
        const { repoRoot, taskId, preflight, preflightPath, cycleBinding, timelineReadiness } = runFullSuiteValidationPreflightPipeline(options);
        const { config } = loadTaskFullSuiteConfig(repoRoot, taskId);
        return timelineReadiness.compileEvidenceCurrent && config.enabled
            && readCurrentSuccessfulFullSuiteTerminalEvidence({
                repoRoot, taskId, preflightPath, preflightSha256: cycleBinding.preflight_sha256,
                compileGateTimestamp: cycleBinding.compile_gate_timestamp ?? null
            }, config.command, { docsOnlyNotRequired: isFullSuiteNotRequiredForDocsOnlyScope(preflight) }) !== null;
    } catch {
        return false; // An unreadable or foreign preflight proves nothing.
    }
}
