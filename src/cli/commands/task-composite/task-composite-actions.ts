import * as path from 'node:path';
import { executeNextStepEffects, type NextStepResult } from '../../../gates/next-step';
import type {
    NextStepBuildReviewContextArguments, NextStepBuildScopedDiffArguments, NextStepClassifyChangeArguments, NextStepCommandOperation,
    NextStepEnterTaskModeArguments, NextStepExecuteEffectsArguments, NextStepMaterializeReviewFollowUpArguments,
    NextStepRequiredReviewsCheckArguments, NextStepRunIntermediateCommandArguments
} from '../../../gates/next-step/next-step-command-execution';
import { readFreshEntryPlanScopeFiles } from '../../../gates/task-mode/task-mode-plan-protection';
import { captureDirtyWorkspaceBaseline } from '../../../gates/workspace/dirty-worktree-protection';
import {
    formatClassifyChangeConsoleOutput,
    runBindRulePackToPreflightCommand,
    runBuildReviewContextCommand,
    runCompileGateCommand,
    runFullSuiteValidationCommand,
    runHandshakeDiagnosticsCommand,
    runIntermediateCommandCommand,
    runProjectMemoryImpactCommand,
    runRequiredReviewsCheckCommand,
    runQualityChecklistCommand,
    runShellSmokePreflightCommand
} from '../gates';
import { runEnterTaskModeGate } from '../gate-task-handlers';
import { runClassifyChangeWithRulePackRebind } from '../gate-flows/compile/classify-change-rule-pack-rebind';
import { runMaterializeFollowUpTasksGateCommand } from '../gate-flows/review/review-follow-up-task-flow';
import { captureHandlerOutput, splitOutputText, type TaskCompositeOperationOutcome } from './task-composite-handler-output';
import { runReviewerBookkeeping, runReviewRouting } from './task-composite-reviewer-operations';

export { COMPOSITE_MECHANICAL_EFFECT_KINDS, selectTaskCompositeAction } from '../../../gates/next-step/next-step-composite-action';
export type { TaskCompositeMode, TaskCompositeEntryInputs, TaskCompositeStopKind, TaskCompositeAction } from '../../../gates/next-step/next-step-composite-action';
export type { TaskCompositeOperationOutcome } from './task-composite-handler-output';
import type {
    TaskCompositeCloseoutInputs, TaskCompositeEntryInputs, TaskCompositeReviewerInputs
} from '../../../gates/next-step/next-step-composite-action';

const OBSERVATION_REFUSAL_GATE = 'git-observation';

/** Files already changed before entry, unless planned files or the approved saved plan name the ones of the task. */
export function readUnnamedChangedFiles(repoRoot: string, taskId: string, entryInputs: TaskCompositeEntryInputs): string[] {
    if (entryInputs.plannedChangedFiles.length > 0 || readFreshEntryPlanScopeFiles(repoRoot, taskId).length > 0) return [];
    return [...captureDirtyWorkspaceBaseline(repoRoot).changed_files];
}

export interface TaskCompositeOperationContext {
    readonly currentTestRoute?: NextStepResult;
    repoRoot: string;
    entryInputs: TaskCompositeEntryInputs | null;
    canLaunchSubagents?: string | null;
    reviewerInputs?: TaskCompositeReviewerInputs | null;
    closeoutInputs?: TaskCompositeCloseoutInputs | null;
}

function gateOutcome(result: { exitCode: number; outputLines: string[] }): TaskCompositeOperationOutcome {
    return { passed: result.exitCode === 0, outputLines: result.outputLines };
}

async function runCloseoutHandler(
    gate: 'completion-gate' | 'task-audit-summary',
    gateArgv: string[]
): Promise<TaskCompositeOperationOutcome> {
    return captureHandlerOutput(async () => {
        const handlers = await import('../gate-task-handlers');
        if (gate === 'completion-gate') await handlers.handleCompletionGate(gateArgv);
        else await handlers.handleTaskAuditSummary(gateArgv);
    }, { captureStdout: true, ownExitCode: true });
}

async function enterTaskMode(
    args: NextStepEnterTaskModeArguments, repoRoot: string, inputs: TaskCompositeEntryInputs | null
): Promise<TaskCompositeOperationOutcome> {
    if (!inputs) throw new Error('Task-mode entry requires explicit agent inputs.');
    const plannedChangedFiles = inputs.plannedChangedFiles.length ? inputs.plannedChangedFiles : args.planned_changed_files ?? [];
    return gateOutcome(await runEnterTaskModeGate({
        repoRoot,
        taskId: args.task_id,
        entryMode: args.entry_mode,
        claimTodo: args.claim_todo,
        requestedDepth: inputs.requestedDepth ?? args.requested_depth,
        taskSummary: inputs.taskSummary ?? args.task_summary,
        provider: inputs.provider,
        ...(inputs.routedTo ? { routedTo: inputs.routedTo } : {}),
        ...(plannedChangedFiles.length ? { plannedChangedFiles: [...plannedChangedFiles] } : {}),
        ...(inputs.orchestratorWork ? { orchestratorWork: true } : {}),
        ...(inputs.workflowConfigWork ? { workflowConfigWork: true } : {}),
        ...(inputs.operatorConfirmed ? { operatorConfirmed: inputs.operatorConfirmed } : {}),
        ...(inputs.operatorConfirmedAtUtc ? { operatorConfirmedAtUtc: inputs.operatorConfirmedAtUtc } : {})
    }));
}

function classifyChange(args: NextStepClassifyChangeArguments, repoRoot: string): TaskCompositeOperationOutcome {
    const result = runClassifyChangeWithRulePackRebind({
        repoRoot,
        taskId: args.task_id,
        taskIntent: args.task_intent,
        ...(args.changed_files.length ? { changedFiles: [...args.changed_files] } : {}),
        ...(args.detection_source ? { detectionSource: args.detection_source } : {}),
        ...(args.use_staged ? { useStaged: true } : {}),
        ...(args.task_mode_path ? { taskModePath: args.task_mode_path } : {}),
        ...(args.rule_pack_path ? { rulePackPath: args.rule_pack_path } : {}),
        outputPath: args.output_path
    });
    // A failed inline rebinding fails the step; the navigator then routes the rule-pack binding again.
    return { passed: result.rulePackRebind?.passed !== false, outputLines: [
        ...splitOutputText(formatClassifyChangeConsoleOutput(result.outputText, result.preflightPath, result.foreignChanges)),
        ...(result.rulePackRebind?.outputLines ?? [])
    ] };
}

async function buildScopedDiff(args: NextStepBuildScopedDiffArguments, repoRoot: string): Promise<TaskCompositeOperationOutcome> {
    // The gate command's own handler resolves and checks every path inside the repo before it writes.
    return captureHandlerOutput(async () => (await import('../gate-build-handlers')).handleBuildScopedDiff([
        `--review-type=${args.review_type}`, `--preflight-path=${args.preflight_path}`,
        `--output-path=${args.output_path}`, `--metadata-path=${args.metadata_path}`, `--repo-root=${repoRoot}`,
        `--expected-preflight-sha256=${args.preflight_sha256}`
    ]), { ownExitCode: true });
}

async function buildReviewContext(
    args: NextStepBuildReviewContextArguments, repoRoot: string
): Promise<TaskCompositeOperationOutcome> {
    // Like the gate command, a refused context throws; the runner reports it as the failed step.
    const result = await runBuildReviewContextCommand({
        repoRoot,
        reviewType: args.review_type,
        depth: String(args.depth),
        preflightPath: args.preflight_path,
        ...(args.task_mode_path ? { taskModePath: args.task_mode_path } : {})
    });
    return { passed: true, outputLines: result.outputLines };
}

async function runIntermediateCommand(
    args: NextStepRunIntermediateCommandArguments, repoRoot: string
): Promise<TaskCompositeOperationOutcome> {
    return gateOutcome(await runIntermediateCommandCommand(args.groups
        ? { repoRoot, taskId: args.task_id, groups: args.groups, preflightPath: args.preflight_path ?? undefined }
        : args.recipe_id !== null
        ? { repoRoot, taskId: args.task_id, recipeId: args.recipe_id }
        : {
            repoRoot,
            taskId: args.task_id,
            command: args.command,
            commandSource: args.command_source,
            ...(args.preflight_path ? { preflightPath: args.preflight_path } : {}),
            ...(args.selected_cases.length ? { selectedCases: [...args.selected_cases] } : {}),
            ...(args.report_files.length ? { reportFiles: [...args.report_files] } : {})
        }));
}

function checkRequiredReviews(
    args: NextStepRequiredReviewsCheckArguments, repoRoot: string, statedAttestationJson: string | null | undefined
): TaskCompositeOperationOutcome {
    // The agent's explicit statement wins; otherwise the attestation Garda derived from its own evidence.
    const attestation = statedAttestationJson ?? args.review_authorship_attestation_json;
    return gateOutcome(runRequiredReviewsCheckCommand({
        repoRoot,
        taskId: args.task_id,
        preflightPath: args.preflight_path,
        ...(args.task_mode_path ? { taskModePath: args.task_mode_path } : {}),
        ...(args.rule_pack_path ? { rulePackPath: args.rule_pack_path } : {}),
        ...(attestation ? { reviewAuthorshipAttestationJson: attestation } : {})
    }));
}

async function materializeFollowUpTasks(
    args: NextStepMaterializeReviewFollowUpArguments, repoRoot: string
): Promise<TaskCompositeOperationOutcome> {
    return gateOutcome(await runMaterializeFollowUpTasksGateCommand({
        repoRoot,
        taskId: args.task_id,
        ...(args.review_type !== null ? { reviewType: args.review_type } : {}),
        ...(args.review_types.length ? { reviewTypes: args.review_types.join(',') } : {}),
        ...(args.disposition_artifact_path !== null ? { dispositionArtifactPath: args.disposition_artifact_path } : {}),
        ...(args.receipt_path !== null ? { receiptPath: args.receipt_path } : {}),
        ...(args.artifact_path !== null ? { artifactPath: args.artifact_path } : {}),
        ...(args.reviews_root !== null ? { reviewsRoot: args.reviews_root } : {})
    }));
}

function executeBoundEffects(args: NextStepExecuteEffectsArguments, repoRoot: string): TaskCompositeOperationOutcome {
    const result = executeNextStepEffects({ taskId: args.task_id, repoRoot }, args.plan_sha256);
    // A refused observation executes nothing; it names the retry instead.
    return result.next_gate === OBSERVATION_REFUSAL_GATE
        ? { passed: false, outputLines: [result.title, result.reason] }
        : { passed: true, outputLines: [`EffectsExecuted: ${args.effect_kinds.join(', ')}`] };
}

/** Runs the existing gate entry point with the descriptor's typed arguments, never with rendered command text. */
export async function executeTaskCompositeOperation(
    operation: NextStepCommandOperation,
    context: TaskCompositeOperationContext
): Promise<TaskCompositeOperationOutcome> {
    const repoRoot = path.resolve(context.repoRoot);
    switch (operation.operation_id) {
        case 'prepare-reviewer-launch':
        case 'record-reviewer-delegation-started':
        case 'complete-reviewer-launch':
        case 'record-review-invocation':
        case 'record-review-result':
            return runReviewerBookkeeping(operation, repoRoot, context.reviewerInputs);
        case 'enter-task-mode':
            return enterTaskMode(operation.arguments, repoRoot, context.entryInputs);
        case 'handshake-diagnostics':
            return gateOutcome(runHandshakeDiagnosticsCommand({ repoRoot, canLaunchSubagents: context.canLaunchSubagents,
                taskId: operation.arguments.task_id, taskModePath: operation.arguments.task_mode_path }));
        case 'shell-smoke-preflight':
            return gateOutcome(runShellSmokePreflightCommand({ repoRoot, taskId: operation.arguments.task_id,
                taskModePath: operation.arguments.task_mode_path }));
        case 'classify-change':
            return classifyChange(operation.arguments, repoRoot);
        case 'bind-rule-pack-to-preflight': {
            const args = operation.arguments;
            return gateOutcome(runBindRulePackToPreflightCommand({
                repoRoot,
                taskId: args.task_id,
                preflightPath: args.preflight_path,
                ...(args.task_mode_path ? { taskModePath: args.task_mode_path } : {}),
                ...(args.artifact_path ? { artifactPath: args.artifact_path } : {})
            }));
        }
        case 'quality-checklist': {
            const args = operation.arguments;
            return gateOutcome(runQualityChecklistCommand({
                repoRoot, taskId: args.task_id, preflightPath: args.preflight_path, answersPath: args.answers_path
            }));
        }
        case 'compile-gate': {
            const args = operation.arguments;
            return gateOutcome(await runCompileGateCommand({
                repoRoot,
                taskId: args.task_id,
                preflightPath: args.preflight_path,
                ...(args.rule_pack_path ? { rulePackPath: args.rule_pack_path } : {}),
                ...(args.task_mode_path ? { taskModePath: args.task_mode_path } : {})
            }));
        }
        case 'task-test-validation': {
            const args = operation.arguments;
            const result = await runFullSuiteValidationCommand({ repoRoot, taskId: args.task_id, preflightPath: args.preflight_path },
                context.currentTestRoute);
            return { passed: result.exitCode === 0, outputLines: splitOutputText(result.outputText) };
        }
        case 'build-scoped-diff':
            return buildScopedDiff(operation.arguments, repoRoot);
        case 'build-review-context':
            return buildReviewContext(operation.arguments, repoRoot);
        case 'record-review-routing':
            return runReviewRouting(operation.arguments, repoRoot);
        case 'run-intermediate-command':
            return runIntermediateCommand(operation.arguments, repoRoot);
        case 'required-reviews-check':
            return checkRequiredReviews(operation.arguments, repoRoot, context.closeoutInputs?.reviewAuthorshipAttestationJson);
        case 'materialize-review-follow-up-tasks':
            return materializeFollowUpTasks(operation.arguments, repoRoot);
        case 'project-memory-impact': {
            const args = operation.arguments;
            return gateOutcome(runProjectMemoryImpactCommand({
                repoRoot, taskId: args.task_id, preflightPath: args.preflight_path, mode: args.mode
            }));
        }
        case 'completion-gate': {
            const args = operation.arguments;
            return runCloseoutHandler('completion-gate', [
                `--task-id=${args.task_id}`, `--preflight-path=${args.preflight_path}`, `--repo-root=${repoRoot}`,
                ...(args.rule_pack_path ? [`--rule-pack-path=${args.rule_pack_path}`] : []),
                ...(args.task_mode_path ? [`--task-mode-path=${args.task_mode_path}`] : [])
            ]);
        }
        case 'task-audit-summary':
            return runCloseoutHandler('task-audit-summary', [`--task-id=${operation.arguments.task_id}`, `--repo-root=${repoRoot}`]);
        case 'execute-next-step-effects':
            return executeBoundEffects(operation.arguments, repoRoot);
        default: {
            const unsupported: never = operation;
            throw new Error(`Unsupported composite operation: ${String((unsupported as { operation_id?: unknown }).operation_id)}.`);
        }
    }
}
