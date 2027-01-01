import { inspectTaskEventFile } from '../../gate-runtime/task-events';
import { REVIEWER_HANDSHAKE_HINT } from '../diagnostics/handshake-diagnostics-rendering';
import { normalizePath } from '../shared/helpers';
import type {
    NextStepCommand,
    NextStepRouteStatus
} from './';
import { buildCommand, formatExecutionProviderHint, quoteCommandValue, taskResetRootArguments } from './next-step-command-formatters';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import {
    attachNextStepCommandExecution,
    type NextStepCommandBoundaryKind,
    type NextStepEnterTaskModeArguments
} from './next-step-command-execution';
import type { EntryBesideTasks } from './next-step-task-mode-entry-commands';
import type { ProtectedManifestRecoveryRoute } from './next-step-task-mode-entry-recovery';

export {
    readFailedTaskModePublicationRecoveryRoute,
    readLostTaskModePolicyRecoveryRoute,
    readTaskModeProtectedManifestRecoveryRoute
} from './next-step-task-mode-entry-recovery';

/** Sentence start naming where a fresh entry's protected scope comes from, with its verb. */
function describeProtectedScopeSource(scopeSource: string | undefined): string {
    const source = scopeSource || 'the attached task plan';
    return `${source.charAt(0).toUpperCase()}${source.slice(1)} ${source.includes(' and ') ? 'include' : 'includes'}`;
}

const UNPARSEABLE_TIMELINE_LINE = /^Task timeline contains invalid JSON at line (\d+)\.$/u;

/**
 * No gate appends to a timeline that fails integrity, so every later route (effects included) would repeat forever.
 * Only the operator can repair task history, and Garda never edits or trusts it. When the only violations are
 * unparseable lines, those bytes are no authenticated event and every authenticated event still verifies: removing
 * exactly those lines keeps every passed review. Any other violation means authenticated history itself changed.
 * Both routes name the side-effect-free reset preview as their executable command. Called only when the task audit
 * already reports a failed integrity status, so a healthy timeline costs nothing; the inspection is the invocation's
 * memoized read.
 */
export function readTaskTimelineIntegrityRoute(
    context: Pick<NextStepResolutionContext, 'repoRoot' | 'eventsRoot' | 'reviewsRoot' | 'taskEventsPath' | 'taskId' | 'cliPrefix'>
): { status: 'BLOCKED'; nextGate: string; title: string; reason: string; commands: NextStepCommand[] } | null {
    const { taskEventsPath: timelinePath, taskId, cliPrefix } = context;
    const inspection = inspectTaskEventFile(timelinePath, taskId);
    const commands = [buildCommand('Preview task reset after preserving evidence',
        `${cliPrefix} gate task-reset --task-id ${quoteCommandValue(taskId)} --reopen --dry-run ${taskResetRootArguments(context)}`)];
    // A read failure or a concurrent change is no evidence about content; its gate reports it on the next read.
    if (inspection.status !== 'FAILED' || inspection.violations.length === 0
        || inspection.violations.some(violation => /^Task timeline (?:read failed|snapshot changed)/u.test(violation))) return null;
    const lines = inspection.violations.map(violation => UNPARSEABLE_TIMELINE_LINE.exec(violation)?.[1] ?? null);
    if (inspection.parse_errors > 0 && lines.every(line => line !== null)) {
        return {
            status: 'BLOCKED',
            nextGate: 'task-reset',
            title: 'Ask the operator to remove unparseable task timeline lines.',
            reason: `Task timeline ${normalizePath(timelinePath)} has ${lines.length} unparseable line(s): ${lines.join(', ')}. `
                + 'They are no authenticated event and every authenticated event still verifies, but no gate can append to a timeline '
                + 'that fails integrity, so the task cannot continue. Ask the operator to keep a copy of the timeline, remove exactly '
                + `these lines, run ${cliPrefix} repair rebuild-indexes --confirm --target-root ".", then run next-step: every passed `
                + 'review is kept. Garda never edits task history itself. If the operator does not repair it, the alternative is an '
                + 'audited task reset, which repeats the reviews; the command below only previews it.',
            commands
        };
    }
    return {
        status: 'BLOCKED',
        nextGate: 'task-reset',
        title: 'Ask the operator to restore authentic task history.',
        reason: `Task timeline ${normalizePath(timelinePath)} fails integrity: ${inspection.violations.slice(0, 3).join(' ')} `
            + 'Authenticated task history changed, so no gate can append and Garda trusts none of it. Ask the operator to '
            + 'restore the authentic timeline from a preserved copy, run '
            + `${cliPrefix} repair rebuild-indexes --confirm --target-root ".", then run next-step: reviews whose evidence `
            + 'is intact are kept. Without an authentic copy, preserve the evidence and source work and reset the task, which '
            + 'repeats the reviews; the command below only previews it.',
        commands
    };
}

export interface NextStepStartupCycleReadiness {
    ready: boolean;
    nextGate: string | null;
    title: string;
    reason: string;
}

export interface NextStepStartupRoute {
    status: NextStepRouteStatus;
    nextGate: string;
    title: string;
    reason: string;
    commands: NextStepCommand[];
}

export interface FreshEntryProtectedPlan {
    protectedFiles: string[];
    workflowConfigFiles: string[];
    command: string;
    /** The same entry when other unfinished tasks are handled differently; absent when `command` is no entry. */
    buildEntryCommand?: (beside: EntryBesideTasks, files?: readonly string[]) => string;
    manifestDrift?: boolean;
    manifestInvalid?: boolean;
    /** Where the protected scope comes from, for example 'the attached task plan'; that source by default. */
    scopeSource?: string;
    /**
     * Set under the Garda self-guard: entry refuses agent-declared orchestrator work, so `command` inspects the
     * installation and this text explains the operator maintenance path instead.
     */
    selfGuardGuidance?: string;
}

export interface NextStepStartupRouteOptions {
    /** Binds typed execution descriptors to startup commands; without it commands carry no descriptor. */
    taskId?: string;
    /**
     * Structured fresh-entry inputs, evaluated only on the entry route; null when a prior task-mode artifact must
     * be preserved, so re-entry stays an agent-run command.
     */
    enterTaskModeArguments?: () => NextStepEnterTaskModeArguments | null;
    enterTaskModePassed: boolean;
    /** Set beside other unfinished tasks: a sentence for the entry, and the route that replaces a plain first entry. */
    unfinishedTasks?: {
        note: (protectedWork: boolean) => string;
        /** Another task holds files of this one, so no entry command is accepted before that is settled. */
        conflict: boolean;
        route: (protectedPlan: FreshEntryProtectedPlan | null) => NextStepStartupRoute | null;
    } | null;
    defaultExecutionProvider: string | null;
    /** Providers whose session markers are all present; the runtime provider is then left undetected. */
    ambiguousExecutionProviders?: readonly string[];
    enterTaskModeCommand: string;
    /**
     * Fresh entry whose attached task plan names protected orchestrator files: the files and the entry command
     * that declares orchestrator work. Evaluated only on the first-entry route; null when the plan has none.
     */
    freshEntryProtectedPlan?: () => FreshEntryProtectedPlan | null;
    startupCycleReadiness: NextStepStartupCycleReadiness;
    loadRulePackPassed: boolean;
    rulePackStage: string | null;
    preflightExists: boolean;
    taskEntryRulePackCommand: string;
    handshakeDiagnosticsPassed: boolean;
    handshakeDiagnosticsCommand: string;
    diagnosticTaskModePath?: string | null;
    shellSmokePreflightPassed: boolean;
    shellSmokePreflightCommand: string;
    /** Built only when lost startup evidence after preflight routes the coherent-cycle restart. */
    coherentCycleRestartCommand?: () => string;
    protectedManifestRecovery?: ProtectedManifestRecoveryRoute | null;
    failedPublicationRecovery?: { reason: string; command: string } | null;
    /** Evaluated only where re-entry would otherwise be recommended, so ordinary routing does no extra work. */
    lostTaskModePolicyRecovery?: () => { title?: string; reason: string; command: string } | null;
    /**
     * The current review policy proposal, including its changes and operator-approved re-entry command.
     */
    profilePolicyAdoption?: { reason: string; changes: string[]; unadoptableChanges: string[]; command: string | null } | null;
    /** Side-effect-free preview of the operator reset an unadoptable policy change leaves as the Garda way out. */
    taskResetPreviewCommand?: string;
    /** Finish only an already-started review on the frozen policy before considering adoption. */
    pendingPolicyReview?: () => NextStepStartupRoute | null;
}

function startupBoundaryCommand(
    options: NextStepStartupRouteOptions,
    label: string,
    command: string,
    boundary: NextStepCommandBoundaryKind
): NextStepCommand {
    const built = buildCommand(label, command);
    return options.taskId ? attachNextStepCommandExecution(built, boundary) : built;
}

function startupDiagnosticCommand(
    options: NextStepStartupRouteOptions,
    gate: 'handshake-diagnostics' | 'shell-smoke-preflight'
): NextStepCommand {
    const built = gate === 'handshake-diagnostics'
        ? buildCommand('Run handshake diagnostics', options.handshakeDiagnosticsCommand)
        : buildCommand('Run shell smoke preflight', options.shellSmokePreflightCommand);
    return options.taskId
        ? attachNextStepCommandExecution(built, 'mechanical', { operation_id: gate, arguments: {
            task_id: options.taskId, ...(options.diagnosticTaskModePath ? { task_mode_path: options.diagnosticTaskModePath } : {})
        } })
        : built;
}

function enterTaskModeCommand(options: NextStepStartupRouteOptions): NextStepCommand {
    const built = buildCommand('Enter task mode', options.enterTaskModeCommand);
    if (!options.taskId) return built;
    const entry = options.enterTaskModeArguments?.() ?? null;
    return entry && entry.task_id === options.taskId
        ? attachNextStepCommandExecution(built, 'agent', { operation_id: 'enter-task-mode', arguments: entry })
        : attachNextStepCommandExecution(built, 'agent');
}

function commandForStartupCycleGate(
    readiness: NextStepStartupCycleReadiness,
    options: NextStepStartupRouteOptions
): NextStepCommand {
    if (readiness.nextGate === 'load-rule-pack') {
        return startupBoundaryCommand(options, 'Load TASK_ENTRY rules', options.taskEntryRulePackCommand, 'agent');
    }
    if (readiness.nextGate === 'handshake-diagnostics') {
        return startupDiagnosticCommand(options, 'handshake-diagnostics');
    }
    if (readiness.nextGate === 'restart-coherent-cycle' && options.coherentCycleRestartCommand) {
        return buildCommand('Restart coherent cycle', options.coherentCycleRestartCommand());
    }
    return startupDiagnosticCommand(options, 'shell-smoke-preflight');
}

function resolveProtectedManifestRoute(
    options: NextStepStartupRouteOptions,
    recovery: Exclude<ProtectedManifestRecoveryRoute, { kind: 'restored' }>
): NextStepStartupRoute {
    const { kind, reason, command } = recovery;
    const repair = kind === 'repair';
    const title = {
        repair: 'Protected-manifest task-mode recovery requires operator confirmation.',
        recovered: 'Retry task mode after confirmed protected-manifest recovery.',
        'retry-entry': 'Make the protected tree readable, then retry task mode.',
        approval: 'Enter task mode for protected orchestrator work after operator confirmation.'
    }[kind];
    return {
        status: 'BLOCKED',
        nextGate: repair ? 'recover-task-mode-protected-manifest' : 'enter-task-mode',
        title,
        reason,
        commands: [startupBoundaryCommand(
            options,
            repair ? 'Recover protected manifest after operator confirmation'
                : kind === 'retry-entry' ? 'Operator retry after restoring protected tree access' : 'Enter task mode',
            command, 'operator'
        ), ...(kind === 'approval' ? [startupBoundaryCommand(
            options, 'Enter task mode after restoring the protected baseline', recovery.entryAfterRestore, 'operator'
        )] : [])]
    };
}

function resolveTaskResetRoute(options: NextStepStartupRouteOptions): NextStepStartupRoute | null {
    if (options.failedPublicationRecovery) {
        return {
            status: 'BLOCKED',
            nextGate: 'task-reset',
            title: 'Preview recovery of failed task-mode publication.',
            reason: options.failedPublicationRecovery.reason,
            commands: [startupBoundaryCommand(
                options, 'Preview task reset after preserving evidence', options.failedPublicationRecovery.command, 'operator'
            )]
        };
    }
    const lostTaskModePolicy = options.lostTaskModePolicyRecovery?.() ?? null;
    if (lostTaskModePolicy) {
        return {
            status: 'BLOCKED',
            nextGate: 'task-reset',
            title: lostTaskModePolicy.title ?? 'Ask the operator to reset the task: its pinned task-mode policy is lost.',
            reason: lostTaskModePolicy.reason,
            commands: [startupBoundaryCommand(
                options, 'Preview task reset after preserving evidence', lostTaskModePolicy.command, 'operator'
            )]
        };
    }
    return null;
}

/** The operator's part of a first entry whose scope is protected. */
function resolveProtectedFirstEntryRoute(
    options: NextStepStartupRouteOptions,
    protectedPlan: FreshEntryProtectedPlan,
    reason: string
): NextStepStartupRoute {
    if (protectedPlan.selfGuardGuidance) {
        // Entry refuses this plan under the self-guard whatever the flags: never print an entry command here.
        return {
            status: 'BLOCKED',
            nextGate: 'operator-maintenance',
            title: 'Inspect protected Garda control-plane evidence before task entry.',
            reason: (protectedPlan.manifestInvalid ? 'The trusted protected control-plane manifest is invalid. '
                : `${protectedPlan.manifestDrift ? 'Protected control-plane manifest drift' : `${describeProtectedScopeSource(protectedPlan.scopeSource)} protected Garda control-plane files`}: ${protectedPlan.protectedFiles.join(', ')}. `)
                + protectedPlan.selfGuardGuidance,
            commands: [startupBoundaryCommand(options, 'Inspect Garda installation', protectedPlan.command, 'operator')]
        };
    }
    const flags = protectedPlan.workflowConfigFiles.length > 0 ? '--orchestrator-work --workflow-config-work' : '--orchestrator-work';
    const approvedEntry = protectedPlan.manifestDrift ? options.enterTaskModeArguments?.() : null;
    return {
        status: 'BLOCKED',
        nextGate: 'enter-task-mode',
        title: 'Enter task mode for protected orchestrator work after operator confirmation.',
        reason: `${reason} ${protectedPlan.manifestDrift ? 'Protected control-plane manifest drift' : `${describeProtectedScopeSource(protectedPlan.scopeSource)} protected orchestrator files`}: ${protectedPlan.protectedFiles.join(', ')}. `
            + `Task-mode entry must declare ${flags} with fresh operator confirmation: ask the operator, then run the `
            + 'command with the confirmation time. Never supply the confirmation without the operator answer.',
        // The operator's confirmation is an input the agent cannot supply, so a composite run stops here.
        commands: [approvedEntry
            ? attachNextStepCommandExecution(buildCommand('Enter task mode after operator confirmation', protectedPlan.command),
                'operator', { operation_id: 'enter-task-mode', arguments: approvedEntry })
            : startupBoundaryCommand(
            options, 'Enter task mode after operator confirmation', protectedPlan.command, 'operator'
        )]
    };
}

function resolveFirstEntryRoute(
    options: NextStepStartupRouteOptions,
    protectedPlan: FreshEntryProtectedPlan | null
): NextStepStartupRoute {
    const reason = 'No TASK_MODE_ENTERED event exists for this task. ' + formatExecutionProviderHint() + '.'
        + (options.unfinishedTasks ? ` ${options.unfinishedTasks.note(!!protectedPlan)}` : '');
    if (protectedPlan) return resolveProtectedFirstEntryRoute(options, protectedPlan, reason);
    const recovery = options.protectedManifestRecovery;
    return {
        status: 'BLOCKED',
        nextGate: 'enter-task-mode',
        title: 'Enter task mode first.',
        reason: `${recovery?.kind === 'restored' ? recovery.reason : reason} The entry gate verifies the protected workspace before publishing task-mode evidence.`,
        commands: [recovery?.kind === 'restored'
            ? startupBoundaryCommand(options, 'Enter task mode', recovery.command, recovery.boundary)
            : enterTaskModeCommand(options)]
    };
}

function resolvePolicyAdoptionRoute(options: NextStepStartupRouteOptions): NextStepStartupRoute | null {
    const adoption = options.profilePolicyAdoption;
    if (adoption && adoption.unadoptableChanges.length > 0) {
        return {
            status: 'BLOCKED',
            nextGate: 'enter-task-mode',
            title: 'Revert the review-policy change, or ask the operator to reset the task.',
            reason: `${adoption.reason} The change also alters ${adoption.unadoptableChanges.join(', ')}, which a running task `
                + 'cannot adopt. Reloading rules or refreshing preflight keeps refusing: revert the change to the profile '
                + 'configuration and rerun the navigator, or ask the operator to reset the task.',
            commands: options.taskResetPreviewCommand
                ? [startupBoundaryCommand(
                    options, 'Preview task reset after preserving evidence', options.taskResetPreviewCommand, 'operator'
                )] : []
        };
    }
    if (adoption?.command) {
        return {
            status: 'BLOCKED',
            nextGate: 'enter-task-mode',
            title: 'Ask the operator to approve the changed review policy, or revert it.',
            reason: `${adoption.reason} `
                + (adoption.changes.length ? `Proposed review policy changes include ${adoption.changes.join('; ')}. `
                    : 'The task keeps its entry depth. ')
                + 'Revert the change and rerun the navigator, or show the operator the proposal and, after a yes, '
                + 'run the command below with the time of that approval. '
                + 'The command carries the digest of exactly these changes and is refused if the policy changes again; '
                + 'the navigator then refreshes rules and preflight.',
            commands: [startupBoundaryCommand(
                options, 'Adopt the changed review policy after operator confirmation', adoption.command, 'operator'
            )]
        };
    }
    return null;
}

function resolveStartupGateRoute(options: NextStepStartupRouteOptions): NextStepStartupRoute | null {
    if (!options.startupCycleReadiness.ready) {
        return {
            status: 'BLOCKED',
            nextGate: options.startupCycleReadiness.nextGate || 'startup-readiness',
            title: options.startupCycleReadiness.title,
            reason: options.startupCycleReadiness.nextGate === 'handshake-diagnostics'
                ? `${REVIEWER_HANDSHAKE_HINT} ${options.startupCycleReadiness.reason}` : options.startupCycleReadiness.reason,
            commands: options.startupCycleReadiness.nextGate === 'startup-evidence-recovery'
                ? [] : [commandForStartupCycleGate(options.startupCycleReadiness, options)]
        };
    }

    if (
        !options.loadRulePackPassed
        || options.rulePackStage !== 'TASK_ENTRY' && !options.preflightExists
    ) {
        return {
            status: 'BLOCKED',
            nextGate: 'load-rule-pack',
            title: 'Record TASK_ENTRY rule files.',
            reason: 'Task execution must record the loaded core workflow rule pack before preflight.',
            commands: [
                startupBoundaryCommand(options, 'Load TASK_ENTRY rules', options.taskEntryRulePackCommand, 'agent')
            ]
        };
    }

    if (!options.handshakeDiagnosticsPassed) {
        return {
            status: 'BLOCKED',
            nextGate: 'handshake-diagnostics',
            title: 'Run handshake diagnostics.',
            reason: REVIEWER_HANDSHAKE_HINT,
            commands: [startupDiagnosticCommand(options, 'handshake-diagnostics')]
        };
    }

    if (!options.shellSmokePreflightPassed) {
        return {
            status: 'BLOCKED',
            nextGate: 'shell-smoke-preflight',
            title: 'Run shell smoke preflight.',
            reason: 'CLI launchability and filesystem probes have not been recorded.',
            commands: [startupDiagnosticCommand(options, 'shell-smoke-preflight')]
        };
    }

    return null;
}

export function resolveNextStepStartupRoute(
    options: NextStepStartupRouteOptions
): NextStepStartupRoute | null {
    const recovery = options.protectedManifestRecovery;
    // The protected fresh-entry scope is read once and decides the first entry command on every route below.
    let protectedPlan: FreshEntryProtectedPlan | null | undefined;
    const readProtectedPlan = () => protectedPlan === undefined
        ? protectedPlan = options.enterTaskModePassed ? null : options.freshEntryProtectedPlan?.() ?? null
        : protectedPlan;
    if (recovery && recovery.kind !== 'restored') {
        // A repair changes no task; every other route here ends in an entry, which files of another task would refuse.
        return (recovery.kind !== 'repair' && options.unfinishedTasks?.conflict ? options.unfinishedTasks.route(null) : null)
            ?? resolveProtectedManifestRoute(options, recovery);
    }
    // Under the self-guard, entry is refused whatever the flags: the operator-maintenance route below wins the overlap.
    const unfinishedTasksRoute = options.unfinishedTasks && !readProtectedPlan()?.selfGuardGuidance
        ? options.unfinishedTasks.route(readProtectedPlan()) : null;
    if (unfinishedTasksRoute) return unfinishedTasksRoute;
    const taskReset = resolveTaskResetRoute(options);
    if (taskReset) return taskReset;
    if (!options.enterTaskModePassed) return resolveFirstEntryRoute(options, readProtectedPlan());
    return options.pendingPolicyReview?.()
        ?? resolvePolicyAdoptionRoute(options)
        ?? resolveStartupGateRoute(options);
}
