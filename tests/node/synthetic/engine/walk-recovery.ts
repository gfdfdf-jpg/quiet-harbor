import { isOpenNextStepStatus, SAFE_EXIT_LABEL } from '../../../../src/gates/next-step/next-step-progress-invariant';
import { disturbanceId, hasHumanRecovery, resetPlannedFiles, type SweepInjection } from './walk-sweep';
import { artifactLane, SWEEP_EDITS } from './walk-economy';
import { splitCommandLine } from '../../../../src/core/command-line';
import type { resolveNextStep } from '../../../../src/gates/next-step';
import { buildNextStepInstruction } from '../../../../src/gates/next-step/next-step-command-formatters';
import { REVIEW_LANES } from '../../../../scripts/node-foundation/synthetic/model';
import { WALK_TASK_ID, type WalkScenario, type WalkStep, type WalkResult } from './walk-types';
import { argumentValue } from './walk-agent';

/** The POST_PREFLIGHT refusal of a changed review policy; the navigator then offers its adoption route. */
export function isReviewPolicyRefusal(injection: SweepInjection, step: WalkStep): boolean {
    return injection.disturbances.some(entry => entry.kind === 'change-policy') && step.gate === 'load-rule-pack'
        && !!step.exitCode && /Task profile policy inputs changed after preflight/u.test(step.output);
}

/**
 * The documented route of an approved review-policy change: the policy frozen at task entry refuses the change (C6.1.1),
 * and the operator-approved adoption re-enters task mode, keeping passed reviews (C6.2.4). Only that refusal, answered by
 * a successful adoption as the next executed command, belongs to the route; any other failure stays a finding.
 */
export function isAdoptedReviewPolicyRefusal(injection: SweepInjection | undefined, steps: readonly WalkStep[], step: WalkStep): boolean {
    if (!injection || !isReviewPolicyRefusal(injection, step)) return false;
    const next = steps.find(candidate => candidate.index > step.index && candidate.command);
    return next?.gate === 'enter-task-mode' && next.exitCode === 0 && /\s--adopt-changed-review-policy\s/u.test(next.command ?? '');
}

/**
 * The 2.0 prepared recovery pause: a restart published its authenticated checkpoint and stopped for current
 * validation (RestartCompleted: false). The agent follows next-step and later resumes it; the pause belongs to the
 * route only when that same restart gate later completes. A pause that is never resumed stays a finding.
 */
export function isResumedPreparedRecoveryPause(steps: readonly WalkStep[], step: WalkStep): boolean {
    if ((step.gate !== 'restart-review-cycle' && step.gate !== 'restart-coherent-cycle') || step.exitCode !== 3
        || !/^(?:REVIEW|COHERENT)_CYCLE_RECOVERY_PENDING$/mu.test(step.output)
        || !/^RestartCompleted: false$/mu.test(step.output)) return false;
    return steps.some(candidate => candidate.index > step.index && candidate.gate === step.gate && candidate.exitCode === 0);
}

const OPERATOR_CONFIRMATION_TIME_PLACEHOLDER = '<ISO-8601 timestamp>';

/**
 * The modeled user made the policy change and approves adopting the lane changes the navigator shows, once.
 * The agent fills in the time of that approval in the navigator's own adoption command, digest included.
 */
export function approvePolicyAdoption(injection: SweepInjection, nextGate: string | null, command: string,
    approvedAtUtc = new Date().toISOString()): string | null {
    if (nextGate !== 'enter-task-mode' || !injection.disturbances.some(entry => entry.kind === 'change-policy')
        || !/\s--adopt-changed-review-policy\s+"?[a-f0-9]{64}"?\s/u.test(command)
        || !command.includes(OPERATOR_CONFIRMATION_TIME_PLACEHOLDER)) return null;
    return command.replace(OPERATOR_CONFIRMATION_TIME_PLACEHOLDER, approvedAtUtc);
}

/** Finish the task's planned work if an early injected edit made navigation skip the implementation prompt. */
export function needsInjectedImplementation(applied: readonly string[], implemented: boolean, nextGate: string | null): boolean {
    return !implemented && applied.some(id => id === 'reset-task' || id.split(':')[0] in SWEEP_EDITS)
        && ['quality-checklist', 'project-validation-evidence', 'run-intermediate-command', 'compile-gate',
            'full-suite-validation', 'build-review-context', 'required-reviews-check', 'project-memory-impact',
            'doc-impact-gate', 'completion-gate'].includes(String(nextGate));
}

/** A user approves only a workspace edit made after the current review gate passed. */
export function shouldApproveInjectedRestart(injection: SweepInjection, events: WalkResult['events']): boolean {
    if (injection.disturbances.some(entry => entry.kind === 'reset-task')
        || !injection.disturbances.some(entry => entry.kind in SWEEP_EDITS || entry.kind === 'change-criteria' || entry.kind === 'change-policy')) return false;
    const lastIndex = (types: readonly string[]) => events.reduce((index, event, current) => types.includes(event.type) ? current : index, -1);
    const passed = lastIndex(['REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE']);
    const restarted = lastIndex(['REVIEW_CYCLE_RESTARTED', 'COHERENT_CYCLE_RESTARTED', 'TASK_RESET', 'IMPLEMENTATION_STARTED']);
    return passed >= 0 && passed > restarted;
}

/** Damaged authority may require an operator to repair integrity; recoverable evidence must continue to DONE. */
export function isAllowedSweepHandoff(injection: SweepInjection, detail: string, last?: WalkStep, entryPairLost = false): boolean {
    if (injection.disturbances.length === 0) return hasHumanRecovery(detail);
    const damaged = injection.disturbances.filter(entry => 'artifact' in entry);
    const lanes = [...REVIEW_LANES, ...injection.economy?.reviews.map(review => review.lane) ?? []];
    const lost = (pattern: RegExp) => damaged.some(entry => 'artifact' in entry && !artifactLane(entry.artifact.path, lanes)
        && pattern.test(entry.artifact.path.replace(/\\/gu, '/')));
    // The entry artifact comes back from its verified copy: only the loss of both leaves the policy unproven.
    const entryLost = lost(/\/runtime\/reviews\/T-WALK-task-mode\.json$/iu)
        && lost(/\/runtime\/reviews\/T-WALK-task-mode-[a-f0-9]{64}\.json$/iu);
    if (entryLost || (last?.gate === 'task-reset' && /No kept copy matches the entry/iu.test(detail))) {
        // A surviving authenticated copy must be restored. Losing both requires a successful preview, never a reset.
        if (!entryLost || !entryPairLost || !last?.command || last.gate !== 'task-reset' || last.status !== 'WAITING_FOR_OPERATOR'
            || last.exitCode !== 0 || last.threw || !/No kept copy matches the entry/iu.test(detail)) return false;
        const argv = splitCommandLine(last.command);
        return isOperatorResetHandoff({ status: last.status, next_gate: last.gate, reason: last.reason }, last.command)
            && argv.includes('--reopen') && argumentValue(last.command, '--task-id') === WALK_TASK_ID;
    }
    return lost(/\/runtime\/(?:task-events\/|reviews\/T-WALK-(?:task-mode-entry|task-history|cadence-head)(?:[.-]|$))/iu)
        && /\b(?:evidence|artifact|integrity|history|task.events|receipt|report)\b/iu.test(detail)
        && /\b(?:restore|repair|preserve|reset|isolate)\b/iu.test(detail) && hasHumanRecovery(detail);
}

/** A changed code file needs a code review. Only a project that has this review switched off may stop there. */
export function isSwitchedOffCodeReviewHandoff(scenario: WalkScenario, result: WalkResult): boolean {
    const last = result.steps.at(-1);
    if (!scenario.codeReviewSwitchedOff || result.outcome !== 'blocked' || !['classify-change', 'restart-coherent-cycle'].includes(String(last?.gate)) || !last?.exitCode || result.detail !== last.output) return false;
    const codeRoles: readonly string[] = ['production', 'new-production', 'protected'];
    const codeEdits = Object.entries(SWEEP_EDITS).filter(([, edit]) => codeRoles.includes(edit.role));
    const injectedCode = scenario.injection?.disturbances.some(entry => codeEdits.some(([kind]) => kind === entry.kind)
        && result.sweep?.applied.includes(disturbanceId(entry)));
    const plannedCode = result.steps.some(step => ['implementation', 'materialize-planned-scope'].includes(String(step.gate)))
        && scenario.edits.some(edit => codeEdits.some(([, code]) => code.path === edit.path));
    if (!injectedCode && !plannedCode) return false;
    return /This task needs a code review, but this project has the code review switched off/u.test(last.output)
        && /run git stash push --include-untracked -- "[^"<>]+"(?: "[^"<>]+")* and then next-step\./u.test(last.output)
        && /ask the operator to switch the code review on, then to reset the task \(garda gate task-reset\) and enter it again\./u
            .test(last.output);
}

/** The reset operator has already supplied the bounded scope needed to recover this preflight. */
export function isScopedResetPreflight(scenario: WalkScenario, applied: readonly string[], step: WalkStep): boolean {
    return applied.includes('reset-task') && step.gate === 'classify-change'
        && /Workspace already contained modified files before task-mode entry:/u.test(step.output)
        && resetPlannedFiles(scenario).length > 0;
}

/** A declared fault must reach its exact refused gate and concrete recovery, not just any failure. */
export function isExpectedWalkRefusal(scenario: WalkScenario, step: WalkStep): boolean {
    return !!scenario.disturbanceReason && !!step.exitCode && step.status === (scenario.expectedTerminalStatus ?? 'WAITING_FOR_OPERATOR')
        && scenario.expectedBlockedGate === step.gate && !!scenario.expectedGuidance?.test(step.output)
        && hasHumanRecovery(step.output, step.gate ?? undefined);
}

/** Damaged evidence the agent repairs by hand; the walk stops at the stated recovery instead of modeling the repair. */
const UNMODELED_REPAIR_GATES: readonly string[] = ['task-plan-integrity', 'full-suite-repair-child-scope', 'strict-decomposition-wip-capture',
    'task-status-sync'];

export function isUnmodeledRecovery(result: Pick<ReturnType<typeof resolveNextStep>, 'status' | 'next_gate'>): boolean {
    return result.status === 'WAITING_FOR_OPERATOR'
        || (result.status === 'READY' && result.next_gate !== null && UNMODELED_REPAIR_GATES.includes(result.next_gate));
}

export const REVIEW_RESTART_APPROVAL_PLACEHOLDER = '<ISO-8601 timestamp of the user approval>';

/** A restart whose command waits for the user's approval of a new review cycle after the review gate. */
export function isReviewRestartApprovalRequest(result: Pick<ReturnType<typeof resolveNextStep>, 'status' | 'next_gate'>, command: string): boolean {
    return isOpenNextStepStatus(result.status) && ['restart-coherent-cycle', 'restart-review-cycle'].includes(String(result.next_gate))
        && splitCommandLine(command).includes('--review-restart-approved') && command.includes(REVIEW_RESTART_APPROVAL_PLACEHOLDER);
}

/** Waiting for the operator on task-reset whose only command is a dry-run preview and whose reason asks the operator to reset. */
export function isOperatorResetHandoff(result: Pick<ReturnType<typeof resolveNextStep>, 'status' | 'next_gate' | 'reason'>, command: string): boolean {
    const argv = splitCommandLine(command);
    return result.status === 'WAITING_FOR_OPERATOR' && result.next_gate === 'task-reset' && argv[argv.indexOf('gate') + 1] === 'task-reset'
        && argv.includes('--dry-run') && !argv.includes('--confirm') && hasHumanRecovery(result.reason, 'task-reset');
}

/** The T-403 dead end: an open step with neither a command nor an instruction. */
export function isDeadEnd(result: Pick<ReturnType<typeof resolveNextStep>,
    'status' | 'next_gate' | 'task_id' | 'navigator_command' | 'commands' | 'reason'>): boolean {
    // The safe-exit preview is the operator's fallback: judge the route by what it states without it.
    const agentCommands = result.commands.filter(entry => entry.label !== SAFE_EXIT_LABEL);
    const instruction = buildNextStepInstruction({ ...result, commands: agentCommands });
    return isOpenNextStepStatus(result.status) && agentCommands.length === 0
        && (!instruction || (!result.reason.trim() && /^(?:do what Reason says|ask the operator the question in Reason)/u.test(instruction)));
}
