import { countNextStepWork } from '../../core/next-step-measurement';
import type {
    NextStepCommand,
    NextStepResult
} from './';
import {
    formatKnownNonBlockingSignals
} from '../shared/known-nonblocking-signals';
import { buildOperatorNextActionBlock } from '../shared/operator-action-output';
import { formatPreparedReviewerLaunchLines } from '../review/reviewer-launch-handoff';
import { readNextStepHintState, selectNextStepHints } from './next-step-hints';
import { readNextStepCommandExecution } from './next-step-command-execution';
import { formatInlineText, quoteCommandValue } from './next-step-command-parts';
import { buildNextStepInstruction, isOnlySafeExit } from './next-step-instruction';
import {
    formatCompactOptionalSkillLines,
    formatOptionalSkillLines,
    formatTaskStartGuidanceLines
} from './next-step-optional-skill-text';
import { formatNextStepRecommendedActionLabel, selectNextStepRecommendedAction } from './next-step-recommended-action';
import {
    formatNextStepOperatorDecisionLines,
    formatReviewCycleBlockLines,
    formatReviewNavigationLines,
    formatReviewPolicyLines
} from './next-step-review-text';
import {
    PROJECT_MEMORY_WRITE_AUTHORIZATION_GUIDANCE
} from '../project-memory-impact/project-memory-impact-next-step';

export {
    buildBundleRelativePath,
    buildCommand,
    buildGatePathCommandParts,
    buildNavigatorCommand,
    buildProjectMemoryImpactCommand,
    formatExecutionProviderHint,
    formatNextStepInlineList,
    formatNextStepInlineValue,
    quoteCommandValue,
    taskResetRootArguments,
    toRepoDisplayPath
} from './next-step-command-parts';
export { buildGroupedSelectedCaseExample, buildNextStepInstruction, isOnlySafeExit } from './next-step-instruction';
export { hasNextStepOptionalSkillCommand } from './next-step-optional-skill-text';
export { formatNextStepOperatorDecisionLines } from './next-step-review-text';

const SINGLE_COMMAND_REFERENCE = 'the Command under Next action above';

/**
 * A step where the agent reads or edits the repository itself instead of running a printed gate command:
 * implementation work, a route without an executable command, or the last step before code (TASK_ENTRY rules).
 * Hint placement only; never a routing input.
 */
export function isNextStepRepositoryWorkStep(result: Pick<NextStepResult, 'status' | 'next_gate' | 'commands'>): boolean {
    return result.status !== 'DONE' && (result.commands.length === 0 || result.next_gate === 'implementation'
        || readNextStepHintState(result)?.step === 'implementation-start');
}

/** The performance note repeats the task test command as optimized_command; print it once, in TaskTestValidation. */
function formatTaskTestPerformanceNote(fullSuite: NextStepResult['full_suite_validation']): string {
    const note = String(fullSuite.performance_guidance_note || '');
    const command = String(fullSuite.command || '').trim();
    if (!command || fullSuite.config_source === 'unavailable_workflow_config') return note;
    return note.split(`; optimized_command="${command}"`).join('; optimized_command=TaskTestValidation command');
}

function formatKnownNonBlockingSignalLines(result: NextStepResult): string[] {
    const line = formatKnownNonBlockingSignals(result.known_non_blocking_signals || []);
    return line ? [line] : [];
}

export function formatNextStepWarningLines(result: Pick<NextStepResult, 'warnings'>): string[] {
    return result.warnings.length > 0 ? ['Warnings:', ...result.warnings.map((warning) => `  - ${warning}`)] : [];
}

function formatMarkdownWorkingPlanLines(result: NextStepResult): string[] {
    if (!result.markdown_working_plan) return [];
    return [
        `MarkdownWorkingPlanPath: ${result.markdown_working_plan.working_plan_path}`,
        `MarkdownWorkingPlanSha256: ${result.markdown_working_plan.working_plan_sha256}`
    ];
}

function formatProfileLines(profile: NextStepResult['profile']): string[] {
    if (!profile) return [];
    const lines: string[] = [];
    lines.push(`TaskProfile: ${profile.task_selected_profile || 'default'} (${profile.profile_selection_source || 'unknown'})`);
    if (profile.runtime_active_profile) {
        lines.push(`RuntimeActiveProfile: ${profile.runtime_active_profile} (${profile.runtime_active_profile_source || 'unknown'})`);
    }
    if (profile.effective_profile) {
        lines.push(`EffectiveProfile: ${profile.effective_profile} (${profile.effective_profile_source || 'unknown'})`);
    }
    if (profile.total_forecast_tokens != null) {
        const tokenParts = [`total~${profile.total_forecast_tokens}`];
        if (profile.effective_forecast_tokens != null) {
            tokenParts.push(`effective~${profile.effective_forecast_tokens}`);
        }
        if (profile.token_economy_active_for_depth != null) {
            tokenParts.push(`token_economy_active=${profile.token_economy_active_for_depth}`);
        }
        lines.push(`TokenBudget: ${tokenParts.join('; ')}`);
    }
    return lines;
}

function formatTaskTestLines(fullSuite: NextStepResult['full_suite_validation']): string[] {
    const lines: string[] = [];
    if (fullSuite.config_source === 'unavailable_workflow_config') {
        lines.push(`TaskTestValidation: unavailable; ${fullSuite.note}`);
    } else {
        const taskTestCommand = fullSuite.config_source === 'project_command_reference'
            ? 'not selected for this task (select task tests first)' : `"${fullSuite.command}"`;
        lines.push(`TaskTestValidation: enabled=${fullSuite.enabled}; placement=${fullSuite.placement}; command=${taskTestCommand}; config=${fullSuite.config_path}`);
    }
    if (fullSuite.performance_guidance_note) {
        lines.push(`TaskTestPerformance: ${formatTaskTestPerformanceNote(fullSuite)}`);
    }
    if (fullSuite.timeout_forecast_note) {
        lines.push(`TaskTestTimeout: ${fullSuite.timeout_forecast_note}`);
    }
    return lines;
}

function formatProjectMemoryLines(projectMemory: NextStepResult['project_memory'], nextGate: string | null): string[] {
    if (!projectMemory) return [];
    const lines: string[] = [];
    lines.push(projectMemory.visible_summary_line);
    if (nextGate === 'project-memory-impact' && projectMemory.update_needed
        && projectMemory.affected_memory_files.length > 0) {
        lines.push(`ProjectMemoryWriteAuthority: ${PROJECT_MEMORY_WRITE_AUTHORIZATION_GUIDANCE}`);
    }
    if (projectMemory.command_updated_memory_files.length > 0) {
        lines.push(`ProjectMemoryCommandUpdatedFiles: ${projectMemory.command_updated_memory_files.join(', ')}`);
    }
    if (
        projectMemory.command_skipped_memory_files.length > 0
        && !projectMemory.command_update_inference_error
    ) {
        lines.push(`ProjectMemoryCommandSkippedFiles: ${projectMemory.command_skipped_memory_files.join(', ')}`);
    }
    if (projectMemory.command_update_inference_error) {
        lines.push(`ProjectMemoryCommandUpdateInference: ${projectMemory.command_update_inference_error}`);
    }
    return lines;
}

function formatInvalidationImpactLines(impact: NextStepResult['invalidation_impact']): string[] {
    if (!impact) return [];
    return [
        'InvalidationImpact:',
        `  StaleArtifacts: ${impact.stale_artifact_classes.join(', ') || 'none'}`,
        `  AffectedReviewLanes: ${impact.affected_review_lanes.join(', ') || 'none'}`,
        `  MinimalRecoveryChain: ${impact.minimal_recovery_chain.join(' -> ') || 'none'}`,
        `  ReuseCandidates: ${impact.reuse_candidates.join('; ') || 'none indicated'}`
    ];
}

/** The canonical final report block; printed verbatim in both the compact and the full text. */
function formatFinalReportLines(result: NextStepResult): string[] {
    return formatNextStepFinalReportLines(result.final_report);
}

/** The same canonical block for a report carried outside a navigator result, such as a `task <id> finish` stop. */
export function formatNextStepFinalReportLines(report: NextStepResult['final_report']): string[] {
    if (!report) return [];
    const lines: string[] = [];
    lines.push(`FinalUserReportPath: ${report.final_user_report_path}`);
    lines.push(`CopyPasteFinalUserReportSha256: ${report.final_user_report_sha256}`);
    lines.push('QuietReportDelivery: Only if the user requested quiet delivery, verify the saved final user report against CopyPasteFinalUserReportSha256 instead of pasting it in chat. On a match, follow FinalReportOrder from step 2. On mismatch, refresh next-step before committing and report any persistent mismatch. Commit permissions are unchanged. Otherwise follow FinalUserReportInstruction.');
    lines.push('FinalUserReportInstruction: Paste CopyPasteFinalUserReport verbatim and unchanged to the user before adding any summary or presenting or running the commit command. Then follow FinalReportOrder.');
    lines.push(`CopyPasteFinalUserReport:\n${report.final_user_report_body}`);
    // The closeout artifact paths are agent-side data: they stay in --as-json and in the closeout files only.
    lines.push('FinalReportOrder:');
    for (const [index, entry] of report.required_order.entries()) {
        countNextStepWork('visit:next-step-command-formatters:event:488');
        lines.push(`  ${index + 1}. ${entry}`);
    }
    return lines;
}

/**
 * Says who acts when the commands alone do not: a ready step without a command is the agent's own work, never a stop, and
 * an operator decision needs its question asked and the way on after the answer.
 */
export function formatWhoActsLines(result: Pick<NextStepResult, 'status' | 'next_gate' | 'commands'>): string[] {
    if (result.status === 'WAITING_FOR_OPERATOR') {
        return ['AskOperator: ask the operator the question in Next and Reason in plain words. After the answer run the command it '
            + 'allows, or rerun the Navigator if none applies.'];
    }
    if (result.status !== 'READY' || result.commands.length > 0) return [];
    return [result.next_gate === 'await-project-validation'
        ? 'YourWork: wait until the running check ends, then rerun the Navigator. This is not a stop.'
        : 'YourWork: do what Next and Reason say, then rerun the Navigator. This is not a stop.'];
}

function formatAfterCommandLine(result: NextStepResult, recommended: boolean): string | null {
    if (result.status === 'DONE') return null;
    if (result.review_cycle_block?.auto_split_prompt) {
        return 'AfterCommand: follow AutoSplitPromptArtifact instructions; do not run parent compile, review, or task test gates before split handling.';
    }
    // Several commands are alternatives for this step: the agent runs one of them, never all.
    const several = result.commands.length > 1;
    if (result.review_cycle_block) {
        return result.commands.length > 0
            ? `AfterCommand: after the operator-approved ${several ? 'chosen command' : 'command above'} completes, rerun ${result.navigator_command}; do not run compile, review, or task test gates before the approval evidence exists.`
            : 'AfterCommand: inspect diagnostics only if needed, then wait for operator choice; do not run compile, review, or task test gates.';
    }
    return recommended ? 'AfterCommand: follow a current next action, or rerun the Navigator.'
        : 'AfterCommand: follow the next action, or rerun the Navigator if none is stated.';
}

export function formatNextStepTestPlanLines(result: Pick<NextStepResult, 'commands'>): string[] {
    return result.commands.flatMap(command => [
        ...(command.test_plan_declaration
            ? ['TestPlan: verify the relationships and save this JSON to the file named by --task-test-plan.',
                JSON.stringify(command.test_plan_declaration)] : []),
        ...(command.test_plan_targets?.length
            ? [describeTestPlanTargets(command.test_plan_targets, Boolean(command.test_plan_declaration))] : [])
    ]);
}

/** The exact mapping a selection needs whose command starts a test runner or a script instead of naming the test files. */
function describeTestPlanTargets(files: readonly string[], declared: boolean): string {
    const targets = files.map(path => ({ path, entrypoint: '<argument of the command that starts this test>', reason: '<what it runs>' }));
    return 'TestPlan: a command that does not name each test file itself, such as a test runner or a script, also needs '
        + (declared ? `these entries under "targets" in that JSON: ${JSON.stringify(targets)}. `
            : `--task-test-plan ${quoteCommandValue(JSON.stringify({ targets }))}. `)
        + 'Copy entrypoint from the command as one whole argument; for commands joined by && add "invocation" with the number of the command, counted from 0.';
}

/**
 * The Commands heading. Two or more commands are alternatives for this one step; a route that needs several of them
 * in turn names the order in its Reason and prints the next one after the navigator is rerun.
 */
export const MULTIPLE_COMMANDS_HEADING = 'Commands (run exactly one, then rerun the Navigator):';

export function formatCommandsHeading(result: Pick<NextStepResult, 'commands'>): string {
    return result.commands.length > 1 ? MULTIPLE_COMMANDS_HEADING : 'Commands:';
}

function formatCommandEntryLines(commands: readonly NextStepCommand[], statedCommand: NextStepCommand | null): string[] {
    if (commands.length === 0) return ['  none'];
    // A single command is already printed in full as the Next action Command.
    return commands.map((command) =>
        `  ${command.label}: ${command === statedCommand ? SINGLE_COMMAND_REFERENCE : command.command}`);
}

/** One explicit line per command whose typed descriptor declares an operator boundary. */
export function formatNextStepOperatorBoundaryLines(result: Pick<NextStepResult, 'commands'>): string[] {
    return result.commands
        .filter((command) => readNextStepCommandExecution(command)?.boundary === 'operator')
        .map((command) => `OperatorBoundary: ${formatInlineText(command.label)} - an operator step: ask the operator, run it only after `
            + 'their explicit approval, and never supply the approval yourself.');
}

const ADVANCE_LOAD_HINT = 'May build or run tests.';

export function formatNextStepText(result: NextStepResult): string {
    const recommended = selectNextStepRecommendedAction(result);
    // The reopen preview alone is listed under Commands; the block keeps the route's full reason and instruction.
    const primaryCommand = result.commands.length === 1 && !isOnlySafeExit(result.commands) ? result.commands[0] : null;
    // A returned review has one command, the stated one; only the other outcome of the same launch is listed beside it.
    const recordsReturnedReview = recommended?.kind === 'reviewer-returned';
    const commands = recordsReturnedReview ? result.commands.slice(1) : result.commands;
    const commandReference = result.status === 'DONE'
        ? 'none'
        : commands.length > 1
            ? `choose one of the ${commands.length} Commands entries below`
            : null;
    // Give the selection its own line so the 220-character action summary cannot cut off the Notes syntax.
    const advice = result.review.selection_advice;
    const reason = reasonWithoutSelection(result);
    const detailsPath = result.final_report?.closeout_json_path
        || `garda-agent-orchestrator/runtime/task-events/${result.task_id}.jsonl`;
    const lines = [
        ...buildOperatorNextActionBlock({
            status: result.status,
            gate: result.next_gate || 'none',
            action: recommended ? formatNextStepRecommendedActionLabel(recommended) : primaryCommand?.label || result.title,
            reason: recommended?.kind === 'mechanical' ? ADVANCE_LOAD_HINT + ' ' + reason : reason,
            command: recommended?.command || primaryCommand?.command,
            commandReference,
            nextInstruction: buildNextStepInstruction(result),
            detailsPath,
            detailsHint: `For structured diagnostics, rerun the navigator with --as-json.`
        }),
        '',
        'GARDA_NEXT_STEP',
        `Task: ${result.task_id}`,
        `Navigator: ${result.navigator_command}`,
        'Loop: run the Navigator first and whenever the preceding output gives no current next action. Follow a stated next action directly. Choose exactly one when the output offers alternatives.',
        `Status: ${result.status}`,
        ...formatWhoActsLines(result),
        `NextGate: ${result.next_gate || 'none'}`
    ];
    lines.push(...formatNextStepWarningLines(result));
    if (result.review_cycle_block) {
        lines.push(...formatReviewCycleBlockLines(result.review_cycle_block, true));
    }
    lines.push(...formatProfileLines(result.profile));
    lines.push(...formatMarkdownWorkingPlanLines(result));
    lines.push(...formatTaskTestLines(result.full_suite_validation));
    lines.push(...formatProjectMemoryLines(result.project_memory, result.next_gate));
    lines.push(...formatOptionalSkillLines(result));
    lines.push(...formatTaskStartGuidanceLines(result.task_start_guidance));
    if (result.quality_checklist) {
        lines.push(result.quality_checklist.visible_summary_line);
    }
    lines.push(...formatReviewPolicyLines(result.review));
    if (advice) lines.push(advice);
    lines.push(...formatReviewNavigationLines(result.review, true));
    if (result.review.trust_note) {
        lines.push(result.review.trust_note);
    }
    lines.push(...formatInvalidationImpactLines(result.invalidation_impact));
    lines.push(...formatKnownNonBlockingSignalLines(result));
    lines.push(result.task_queue_status_contract.visible_summary_line);
    if (result.missing_artifacts.length > 0) {
        lines.push(`MissingArtifacts: ${result.missing_artifacts.map((artifact) => artifact.key).join(', ')}`);
    }
    lines.push(...formatFinalReportLines(result));
    lines.push(...selectNextStepHints(result));
    if (commands.length > 0 || result.final_report) {
        lines.push('');
        lines.push(recommended && !recordsReturnedReview ? 'Single-step alternative:' : formatCommandsHeading({ commands }));
        lines.push(...formatCommandEntryLines(commands, recommended ? null : primaryCommand));
    }
    lines.push(...formatNextStepOperatorBoundaryLines(result));
    lines.push(...formatNextStepTestPlanLines(result));
    const afterCommand = formatAfterCommandLine(result, Boolean(recommended));
    if (afterCommand) lines.push(afterCommand);
    return `${lines.join('\n')}\n`;
}

// The same bound the Next action block applies to a reason without a command (1,197 characters of text before its
// `...`); the pointer to the full reason is added after that text, so no route shows less of its reason than before.
const COMPACT_REASON_MAX_CHARS = 1_200;
const COMPACT_REASON_KEPT_CHARS = COMPACT_REASON_MAX_CHARS - 3;
const COMPACT_REASON_TRUNCATION_SUFFIX = '... (full reason: --as-json)';

function reasonWithoutSelection(result: NextStepResult): string {
    const advice = result.review.selection_advice;
    return advice && result.reason.startsWith(advice) ? result.reason.slice(advice.length).trim() : result.reason;
}

function formatCompactReason(result: NextStepResult): string {
    const action = reasonWithoutSelection(result);
    // A review-cycle stop repeats the block reason inside the route reason; the ReviewCycleBlock line prints it once.
    const blockReason = result.review_cycle_block?.reason || '';
    const reason = blockReason && action.includes(blockReason)
        ? action.split(blockReason).join('(see ReviewCycleBlock reason)')
        : action;
    const compact = reason.replace(/\s+/gu, ' ').trim();
    return compact.length <= COMPACT_REASON_MAX_CHARS
        ? compact
        : `${compact.slice(0, COMPACT_REASON_KEPT_CHARS).trimEnd()}${COMPACT_REASON_TRUNCATION_SUFFIX}`;
}

/**
 * The default navigator text: the same shape as the `task <id> start|advance` stop (NextGate, Next, Reason,
 * Commands, Navigator), plus every warning, the operator-decision block, review navigation, the working-plan and
 * final-report artifacts. Static configuration and diagnostics stay in the full text (`--verbose`) and `--as-json`.
 */
export function formatNextStepCompactText(result: NextStepResult): string {
    const recommended = selectNextStepRecommendedAction(result);
    const launch = result.commands[0]?.reviewer_launch;
    const repositoryWorkStep = isNextStepRepositoryWorkStep(result);
    const lines = [
        'GARDA_NEXT_STEP',
        `Task: ${result.task_id}`,
        `Status: ${result.status}`,
        ...formatWhoActsLines(result),
        `NextGate: ${result.next_gate || 'none'}`,
        ...(result.review.selection_advice ? [result.review.selection_advice] : []),
        ...(launch ? formatPreparedReviewerLaunchLines(launch)
            : [`Next: ${formatInlineText(result.title)}` + (recommended?.kind === 'mechanical' ? ' ' + ADVANCE_LOAD_HINT : ''),
                `Reason: ${formatCompactReason(result)}`]),
        ...formatNextStepWarningLines(result),
        ...formatNextStepOperatorDecisionLines(result)
    ];
    lines.push(...formatReviewNavigationLines(result.review, false));
    lines.push(...formatKnownNonBlockingSignalLines(result));
    // The executor's working plan matters where the agent itself works on the repository; elsewhere it is --verbose.
    if (repositoryWorkStep) lines.push(...formatMarkdownWorkingPlanLines(result));
    lines.push(...formatCompactOptionalSkillLines(result, repositoryWorkStep));
    // Task-start skill and review guidance can change what the agent does only while it works on the repository.
    if (repositoryWorkStep) lines.push(...formatTaskStartGuidanceLines(result.task_start_guidance));
    lines.push(...formatFinalReportLines(result));
    lines.push(...selectNextStepHints(result));
    if (recommended) {
        lines.push(`${formatNextStepRecommendedActionLabel(recommended)}: ${recommended.command}`);
        // The composite covers only a returned report; the other outcome of the same launch stays visible.
        lines.push(...(recommended.kind === 'reviewer-returned'
            ? result.commands.slice(1).map((command) => `${command.label}: ${command.command}`) : ['Single step: --verbose.']));
    } else if (result.commands.length > 0) {
        const commands = launch ? result.commands.slice(0, 1) : result.commands;
        lines.push(formatCommandsHeading({ commands }), ...commands.map((command) => `  ${command.label}: ${command.command}`));
        lines.push(...formatNextStepOperatorBoundaryLines(result));
        lines.push(...formatNextStepTestPlanLines(result));
        const instruction = buildNextStepInstruction(result);
        if (instruction) lines.push(`Instruction: ${instruction}`);
    } else {
        const instruction = buildNextStepInstruction(result);
        if (instruction) lines.push(`Instruction: ${instruction}`);
    }
    const afterCommand = formatAfterCommandLine(result, Boolean(recommended));
    if (afterCommand) lines.push(afterCommand);
    lines.push(`Navigator: ${result.navigator_command}`);
    lines.push(recommended?.kind === 'mechanical'
        ? 'Details: --verbose or --as-json.'
        : 'Details: rerun with --verbose for the full text or --as-json for structured output.');
    return `${lines.join('\n')}\n`;
}
