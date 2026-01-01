import * as fs from 'node:fs';
import type { NextStepResult } from '../../../../gates/next-step';
import * as path from 'node:path';
import type { TaskValidationPlan } from '../../../../core/task-validation-plan';
import { readTaskTimelineJsonlEntries } from '../../../../gate-runtime/task-events';
import { UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND } from '../../../../core/constants';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    buildFullSuiteTimeoutForecast,
    buildDocsOnlyNotRequiredResult,
    buildSkippedResult,
    buildZeroDiffNoReviewableNotRequiredResult,
    formatFullSuiteValidationResult,
    isFullSuiteNotRequiredForDocsOnlyScope,
    isFullSuiteNotRequiredForZeroDiffNoReviewableScope,
    type FullSuiteCommandProvenance,
    type FullSuiteValidationConfig,
    type FullSuiteValidationResult
} from '../../../../gates/full-suite/full-suite-validation';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import type {
    FullSuiteValidationCommandOptions,
    FullSuiteValidationCommandResult,
    TaskTestEvidenceTarget
} from './full-suite-validation-flow-types';
import { readAuthenticatedReboundResult } from './full-suite-validation-cycle-binding';
import { executeTaskTestAttempts } from './full-suite-validation-execution';
import { restoreRetainedFullSuitePass } from './full-suite-validation-lifecycle';
import {
    bindSelectionAfterRun,
    buildExecutedTaskTestRefusal,
    buildExecutedTaskTestResult,
    completeExecutedTaskTestResult,
    finishTaskTestRun,
    retainExecutedOutput
} from './full-suite-validation-outcome';
import { readTaskTestOrderRefusal } from './full-suite-validation-order-refusal';
import { normalizeSuccessfulFullSuiteOutputRetention, resolveOutputArtifactPath } from './full-suite-validation-output-retention';
import {
    publishExecutedTaskTest,
    publishExecutedTaskTestRefusal,
    publishReboundTaskTest,
    publishTaskTestNotRequired,
    publishTaskTestRefusal
} from './full-suite-validation-publication';
import { loadTaskFullSuiteConfig, MISSING_TASK_TEST_SELECTION, STALE_TASK_TEST_SELECTION } from '../../../../gates/full-suite/task-full-suite-config';
import { readReusableTaskTestPrefix } from '../../../../gates/full-suite/task-test-intermediate-reuse';
import { validateFullSuiteCommandContract } from './full-suite-command-contract';
import { evaluateBaselineChecks } from '../../../../gates/full-suite/baseline-checks';
import { buildWorkflowConfigWorkBlockedResult, inspectWorkflowConfigAuthority } from './full-suite-validation-workflow-config';
import {
    clearFullSuiteValidationRunMarker,
    writeFullSuiteValidationRunMarker
} from '../../../../gates/full-suite/full-suite-validation-run-marker';
import {
    runFullSuiteValidationPreflightPipeline, type FullSuiteValidationPreflightPipelineOutput
} from './full-suite-validation-preflight-pipeline';

export { shouldOmitSuccessfulFullSuiteOutput } from './full-suite-validation-output-retention';
export type {
    FullSuiteValidationCommandOptions,
    FullSuiteValidationCommandResult
} from './full-suite-validation-flow-types';

type TaskFullSuiteConfig = ReturnType<typeof loadTaskFullSuiteConfig>;
type SelectedTaskTestResult = FullSuiteValidationCommandResult & { workflowConfigRefused?: true };

function resolveEffectiveFullSuiteValidationConfig(
    repoRoot: string,
    config: FullSuiteValidationConfig
): FullSuiteValidationConfig {
    const timeoutForecast = buildFullSuiteTimeoutForecast(repoRoot, config);
    const effectiveTimeoutMs = Math.max(config.timeout_ms, timeoutForecast.recommended_timeout_seconds * 1000);
    return effectiveTimeoutMs === config.timeout_ms
        ? config
        : { ...config, timeout_ms: effectiveTimeoutMs };
}

function buildUnexecutedFailure(
    config: FullSuiteValidationConfig,
    cycleBinding: FullSuiteValidationResult['cycle_binding'],
    summary: string,
    violations: readonly string[],
    provenance?: FullSuiteCommandProvenance
): FullSuiteValidationResult {
    return {
        status: 'FAILED',
        enabled: true,
        command: config.command,
        placement: config.placement,
        exit_code: null,
        command_executed: false,
        timed_out: false,
        output_artifact_path: null,
        compact_summary: [summary],
        failure_chunks: [],
        out_of_scope_failure_policy: config.out_of_scope_failure_policy,
        out_of_scope_failure_detected: false,
        out_of_scope_audit_verdict: 'NOT_APPLICABLE',
        violations: [...violations],
        warnings: [],
        ...(provenance ? { command_provenance: provenance } : {}),
        cycle_binding: cycleBinding
    };
}

/**
 * Task test validation, then the declared baseline checks on the current tree. A check that is this task's failure
 * fails the gate even when the selected task tests passed; the result is recorded for next-step and completion.
 */
export async function runFullSuiteValidationCommand(
    options: FullSuiteValidationCommandOptions,
    currentTestRoute?: NextStepResult
): Promise<FullSuiteValidationCommandResult> {
    const refusal = readTaskTestOrderRefusal(options, currentTestRoute);
    if (refusal) return refusal;
    const preflight = runFullSuiteValidationPreflightPipeline(options);
    const { workflowConfigRefused, ...result } = await runSelectedTaskTestValidation(preflight);
    // A refused workflow-config authority check stops before any declared command runs.
    if (workflowConfigRefused) return result;
    const checks = await evaluateBaselineChecks(path.resolve(String(options.repoRoot || '.')), String(options.taskId || '').trim());
    if (!checks.lines.length) return result;
    return {
        outputText: `${result.outputText}${checks.lines.join('\n')}\n`,
        exitCode: result.exitCode === 0 && checks.failed ? EXIT_GATE_FAILURE : result.exitCode
    };
}

function buildNotRequiredResult(
    preflight: Record<string, unknown>,
    config: FullSuiteValidationConfig,
    cycleBinding: TaskTestEvidenceTarget['cycleBinding']
): FullSuiteValidationResult | null {
    if (!config.enabled) return buildSkippedResult(config, cycleBinding);
    if (isFullSuiteNotRequiredForDocsOnlyScope(preflight)) return buildDocsOnlyNotRequiredResult(config, cycleBinding);
    if (isFullSuiteNotRequiredForZeroDiffNoReviewableScope(preflight)) {
        return buildZeroDiffNoReviewableNotRequiredResult(config, cycleBinding);
    }
    return null;
}

/** Only a supported command with a current task selection yields a plan to execute. */
function admitTaskTestCommand({ config, selection }: TaskFullSuiteConfig): {
    plan: TaskValidationPlan | null; provenance: FullSuiteCommandProvenance; violation: string | null;
} {
    const { supported, provenance, violation } = validateFullSuiteCommandContract(config.command);
    if (selection.status === 'current') {
        provenance.source = 'task_scoped_test_selection';
    }
    if (!supported) return { plan: null, provenance, violation };
    if (selection.status === 'current' && selection.plan) return { plan: selection.plan, provenance, violation };
    provenance.validation_status = 'REJECTED';
    return { plan: null, provenance, violation: selection.status === 'stale'
        ? selection.reason || STALE_TASK_TEST_SELECTION : MISSING_TASK_TEST_SELECTION };
}

async function runSelectedTaskTestValidation(
    pipeline: FullSuiteValidationPreflightPipelineOutput
): Promise<SelectedTaskTestResult> {
    const { repoRoot, taskId, preflight, cycleBinding, taskModeEvidence, timelineReadiness } = pipeline;
    const taskConfig = loadTaskFullSuiteConfig(repoRoot, taskId);
    const { config, selection } = taskConfig;
    const reviewsRoot = gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    const eventsRoot = gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    const target: TaskTestEvidenceTarget = { repoRoot, taskId, reviewsRoot, eventsRoot, cycleBinding,
        artifactPath: path.join(reviewsRoot, `${taskId}-full-suite-validation.json`) };
    fs.mkdirSync(reviewsRoot, { recursive: true });
    const timelineEntries = readTaskTimelineJsonlEntries(path.join(eventsRoot, `${taskId}.jsonl`));
    const outputArtifactPath = resolveOutputArtifactPath(target, timelineEntries);
    const changedFiles = Array.isArray(preflight.changed_files)
        ? preflight.changed_files.map((entry) => String(entry || '').trim()).filter(Boolean)
        : [];
    const authority = inspectWorkflowConfigAuthority(
        repoRoot, taskModeEvidence, taskModeEvidence.workflow_config_file_hashes, 'task-test validation'
    );
    if (authority.violations.length > 0) {
        const blockedResult = buildWorkflowConfigWorkBlockedResult(config, cycleBinding, authority.violations, authority.scanError);
        blockedResult.command_executed = false;
        return { ...await publishTaskTestRefusal(target, blockedResult), workflowConfigRefused: true };
    }

    const notRequired = buildNotRequiredResult(preflight, config, cycleBinding);
    if (notRequired) return publishTaskTestNotRequired(target, notRequired);

    if (String(config.command || '').trim() === UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND) {
        const unconfigured = buildUnexecutedFailure(config, cycleBinding, 'Task-test validation command is not configured.', [
            'Task-test validation command is not configured. Run agent-init to seed a project-appropriate default or set workflow-config.full_suite_validation.command explicitly.'
        ]);
        return publishTaskTestRefusal(target, unconfigured, { out_of_scope_audit_verdict: unconfigured.out_of_scope_audit_verdict });
    }
    const { plan, provenance, violation } = admitTaskTestCommand(taskConfig);
    if (!plan) {
        return publishTaskTestRefusal(target, buildUnexecutedFailure(config, cycleBinding,
            'Task-test validation command violates the direct argv execution contract.', violation ? [violation] : [], provenance));
    }
    if (!timelineReadiness.compileEvidenceCurrent) {
        return publishTaskTestRefusal(target, buildUnexecutedFailure(config, cycleBinding,
            'Task-test validation requires current compile evidence.', timelineReadiness.violations));
    }
    const latestTerminal = [...timelineEntries].reverse()
        .find(entry => /^FULL_SUITE_VALIDATION_(?:PASSED|WARNED|FAILED|SKIPPED)$/u.test(String(entry.record?.event_type)))?.record;
    const rebound = readAuthenticatedReboundResult(target, config, plan, latestTerminal);
    if (rebound) {
        const retained = normalizeSuccessfulFullSuiteOutputRetention(repoRoot, outputArtifactPath, rebound);
        retained.command_provenance = provenance;
        return publishReboundTaskTest(target, retained);
    }

    const executionConfig = resolveEffectiveFullSuiteValidationConfig(repoRoot, config);
    const startedAtMs = Date.now();
    const reused = readReusableTaskTestPrefix({ repoRoot, taskId, reviewsRoot, eventsRoot, config, plan, cycleBinding });
    // Failed admission must never enter another run's terminal cleanup.
    const runMarkerOwner = writeFullSuiteValidationRunMarker({
        repoRoot,
        taskId,
        command: config.command,
        cwd: repoRoot,
        timeoutMs: executionConfig.timeout_ms,
        cycleBinding
    });
    try {
        const restored = latestTerminal?.event_type === 'FULL_SUITE_VALIDATION_PASSED'
            ? restoreRetainedFullSuitePass({ repoRoot, taskId, cycleBinding }) : null;
        if (restored) return {
            outputText: `${formatFullSuiteValidationResult(restored)}\nRestored authenticated task-test results.\n`,
            exitCode: 0
        };
        const selectedTargets = selection.targets;
        const run = finishTaskTestRun(await executeTaskTestAttempts({
            target, config: executionConfig, plan, selectedTargets, changedFiles, reused, runMarkerOwner
        }), startedAtMs, outputArtifactPath);
        const result = buildExecutedTaskTestResult({
            target, config: executionConfig, plan, provenance, changedFiles, selectedTargets, run, reusedRuns: reused.runs
        });
        retainExecutedOutput(target, run, result);
        const finalAuthority = inspectWorkflowConfigAuthority(
            repoRoot, taskModeEvidence, authority.baseline, 'task-test validation output validation'
        );
        const selectionViolation = bindSelectionAfterRun(target, config.command, result);
        if (selectionViolation) finalAuthority.violations.push(selectionViolation);
        // The final authority check refused (for example a selected test changed workflow config): no declared check runs.
        if (finalAuthority.violations.length > 0) {
            const refusal = buildExecutedTaskTestRefusal(target, config, run, result, finalAuthority);
            return { ...await publishExecutedTaskTestRefusal(target, refusal), workflowConfigRefused: true };
        }
        completeExecutedTaskTestResult(target, config, run, result, reused.runs.length > 0);
        return await publishExecutedTaskTest(target, result, run.outputLines, run.outputTruncated);
    } finally {
        clearFullSuiteValidationRunMarker(repoRoot, taskId, runMarkerOwner);
    }
}
