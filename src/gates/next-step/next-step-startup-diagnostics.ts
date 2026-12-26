import { findUnapprovedActiveImplementationOwners } from '../workspace/active-implementation-ownership';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import { buildCommand, buildGatePathCommandParts } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NavigatedTask } from './next-step-navigated-task';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { resolveTaskModePathCommandValue } from './next-step-review-command-builders';
import { resolveRulePackStage } from './next-step-startup-entry';
import {
    readAttachedTaskPlanIntegrityFailure,
    readStartupCycleReadiness,
    type StartupCycleReadiness
} from './next-step-startup-readiness';

/** The handshake and shell smoke commands of this task, with the typed arguments both share. */
export interface StartupDiagnosticCommands {
    taskModePath: string | null;
    arguments: { task_id: string; task_mode_path?: string };
    handshake: string;
    shellSmoke: string;
}

export interface PendingStartupDiagnostic extends StartupCycleReadiness {
    nextGate: 'handshake-diagnostics' | 'shell-smoke-preflight';
}

export function buildStartupDiagnosticCommands(
    { repoRoot, cliPrefix, taskId, taskModePath }: NextStepResolutionContext
): StartupDiagnosticCommands {
    const commandPath = resolveTaskModePathCommandValue(repoRoot, taskId, taskModePath);
    const flag = buildGatePathCommandParts({ task_mode_path: commandPath }).map(part => ` ${part}`).join('');
    return {
        taskModePath: commandPath,
        arguments: { task_id: taskId, ...(commandPath ? { task_mode_path: commandPath } : {}) },
        handshake: `${cliPrefix} gate handshake-diagnostics --task-id "${taskId}"${flag} --can-launch-subagents "<yes|no>" --repo-root "."`,
        shellSmoke: `${cliPrefix} gate shell-smoke-preflight --task-id "${taskId}"${flag} --repo-root "."`
    };
}

function isPendingStartupDiagnostic(startup: StartupCycleReadiness): startup is PendingStartupDiagnostic {
    return !startup.ready && (startup.nextGate === 'handshake-diagnostics' || startup.nextGate === 'shell-smoke-preflight');
}

/** The diagnostic a classified task still owes while only its TASK_ENTRY rules are loaded. */
export function readPendingStartupDiagnostic(
    { repoRoot, eventsRoot, taskId, taskMode, taskModePath, preflight, rulePack }: NextStepResolutionContext
): PendingStartupDiagnostic | null {
    if (!preflight || !taskMode || resolveRulePackStage(rulePack) !== 'TASK_ENTRY') {
        return null;
    }
    const startup = readStartupCycleReadiness(repoRoot, eventsRoot, taskId, taskModePath);
    return isPendingStartupDiagnostic(startup) ? startup : null;
}

/** Startup diagnostics cannot use workspace facts. Resolve their authenticated prerequisite before Git scope reads. */
export function resolvePendingStartupDiagnosticRoute(
    { repoRoot, taskId, taskMode }: NextStepResolutionContext,
    taskEntries: NavigatedTask['taskEntries'],
    pending: PendingStartupDiagnostic | null,
    commands: StartupDiagnosticCommands
): NextStepDecisionRoutePayload | null {
    if (!pending || readAttachedTaskPlanIntegrityFailure(repoRoot, taskId, taskMode)
        || findUnapprovedActiveImplementationOwners(repoRoot, taskId, taskEntries).length) {
        return null;
    }
    return { status: 'BLOCKED', nextGate: pending.nextGate,
        title: pending.title, reason: pending.reason, commands: [attachNextStepCommandExecution(
            buildCommand('Run required startup diagnostic',
                pending.nextGate === 'handshake-diagnostics' ? commands.handshake : commands.shellSmoke),
            'mechanical', { operation_id: pending.nextGate, arguments: commands.arguments })] };
}
