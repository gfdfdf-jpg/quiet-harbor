import type {
    NextStepCommand,
    NextStepRouteStatus
} from './';
import {
    attachClassifyChangeExecution, attachNextStepCommandExecution,
    type NextStepClassifyChangeArguments,
    type NextStepCommandOperation,
    type NextStepPreflightGateArguments,
    type NextStepQualityChecklistArguments
} from './next-step-command-execution';
import { buildCommand, formatNextStepInlineList, formatNextStepInlineValue } from './next-step-command-formatters';
import type { NextStepRouteDecision } from './next-step-progress-invariant';
import {
    buildFailedReviewRemediationRestartRoute,
    buildWriteAfterReviewGateRoute,
    resolveWorkspaceRefreshRoute,
    type FailedReviewRemediationRestart,
    type WorkspaceRefreshRecovery,
    type WriteAfterReviewGate
} from './next-step-stale-workspace-routes';

export interface NextStepPreReviewRoute {
    status: NextStepRouteStatus;
    nextGate: string;
    title: string;
    reason: string;
    commands: NextStepCommand[];
    decision?: NextStepRouteDecision;
}

export interface NextStepReadinessState {
    ready: boolean;
    reason: string;
}

export interface NextStepWorkspaceReadinessState extends NextStepReadinessState {
    awaitingMaterializedPlannedScope?: boolean;
}

export interface NextStepProtectedControlPlaneRoutingOptions {
    touched: boolean;
    taskModeHasOrchestratorWork: boolean;
    selfGuardDeny: boolean;
    selfGuardGuidance: string;
    maintenanceInspectionCommand: string;
    orchestratorWorkRestartCommand: string;
}

export interface NextStepPostPreflightRulePackRoutingOptions extends NextStepReadinessState {
    stage: string | null;
    canBind: boolean;
    rebindReason?: string;
    loadCommand: string;
    bindCommand: string;
    /** Typed arguments of bindCommand; rebinding unchanged rule evidence is Garda-derived, not an agent choice. */
    bindArguments?: NextStepPreflightGateArguments | null;
}

export interface NextStepCompileGateRoutingOptions extends NextStepReadinessState {
    compileGatePassed: boolean;
    compileCommandUnconfigured?: boolean;
    retryStoredCompileCommand?: boolean;
    environmentFailure?: boolean;
    recoveryGate?: 'classify-change' | 'enter-task-mode';
    restartTaskModeCommand: string;
    refreshPreflightCommand: string; refreshPreflightArguments?: NextStepClassifyChangeArguments | null;
    compileCommand: string;
    /** Typed arguments of the plain compileCommand; routes that need agent input never carry them. */
    compileArguments?: NextStepPreflightGateArguments | null;
    /** Files the last compile rejected as outside the frozen task plan. */
    planDriftExtraFiles?: readonly string[];
}

export interface NextStepQualityChecklistRoutingOptions extends NextStepReadinessState {
    enabled: boolean;
    required: boolean;
    status: string | null;
    actionRequiredSummary?: string | null;
    pendingRuleIds?: string[];
    answersTemplatePath?: string | null;
    command: string;
    /** Typed arguments of command, present only once the agent's answers file is complete and valid. */
    commandArguments?: NextStepQualityChecklistArguments | null;
}

export interface NextStepOptionalSkillActivationRoutingOptions {
    skillId: string;
    command: string;
}

export interface NextStepPreGuardRoutingOptions {
    /** An expected-red task classifies only its failing test before the planned scope is materialized. */
    expectedRedTestFirst?: { title: string; reason: string; command: NextStepCommand } | null;
    preflightCycleReadiness: NextStepReadinessState;
    preflightCycleRefreshCommand: string; preflightCycleRefreshArguments?: NextStepClassifyChangeArguments | null;
    protectedControlPlane: NextStepProtectedControlPlaneRoutingOptions;
    postReviewSourceMutationGuard?: {
        blocked: boolean;
        reason: string;
        /** restart-coherent-cycle with an operator-stated task intent and the operator confirmation placeholders. */
        operatorIntentChangeCommand?: string;
        /** The navigator to rerun once source, test and config are restored to the frozen preflight state. */
        navigatorCommand?: string;
    } | null;
    workspaceReadiness: NextStepWorkspaceReadinessState;
    workspaceRefreshCommand: string;
    /** Typed arguments of workspaceRefreshCommand: the scope Garda derived from the authenticated workspace. */
    workspaceRefreshArguments?: NextStepClassifyChangeArguments | null;
    workspaceRefreshRecovery?: WorkspaceRefreshRecovery | null;
    writeAfterReviewGate?: WriteAfterReviewGate | null;
    failedReviewRemediation?: FailedReviewRemediationRestart | null;
    coherentCycleReadiness: NextStepReadinessState & {
        command?: string | null; reclassificationBoundReached?: boolean; pendingRedPreflightSuperseded?: boolean;
        awaitedFiles?: string[];
    };
    interruptedReviewRestartCommand?: string;
    navigatorCommand: string;
    postPreflightRulePack: NextStepPostPreflightRulePackRoutingOptions;
    optionalSkillActivation?: NextStepOptionalSkillActivationRoutingOptions | null;
}

/** Marks a command executable by a composite runner only when the navigator derived its typed arguments. */
function withMechanicalOperation(command: NextStepCommand, operation: NextStepCommandOperation | null): NextStepCommand {
    return operation ? attachNextStepCommandExecution(command, 'mechanical', operation) : command;
}

/**
 * A blocked guard always names its routes: an operator-confirmed task intent change that repeats every review in
 * FULL, or the restored frozen preflight state (the change moves to the follow-up task), then the navigator again.
 */
export function buildPostReviewSourceMutationGuardRoute(
    guard: NonNullable<NextStepPreGuardRoutingOptions['postReviewSourceMutationGuard']>,
    fallbackNavigatorCommand: string
): NextStepPreReviewRoute {
    const commands: NextStepCommand[] = [];
    if (guard.operatorIntentChangeCommand) {
        commands.push(buildCommand(
            'Only after the operator approves a changed task intent that includes this change (every required review '
                + 'repeats in FULL): replace <operator-stated task intent> with the intent the operator states and fill in '
                + 'the approval time; do not approve it yourself',
            guard.operatorIntentChangeCommand
        ));
    }
    commands.push(buildCommand(
        'Otherwise restore source, test and config to the frozen preflight state (keep the change for the follow-up task), '
            + 'then rerun the navigator',
        guard.navigatorCommand || fallbackNavigatorCommand
    ));
    return {
        status: 'BLOCKED',
        nextGate: 'post-review-source-mutation-guard',
        title: 'Stop unauthorized post-review source mutation.',
        reason: `${guard.reason} Ask the operator which route to take: tell the user and wait for the decision.`,
        commands
    };
}

function buildProtectedControlPlaneRoute(
    protectedControlPlane: NextStepProtectedControlPlaneRoutingOptions
): NextStepPreReviewRoute {
    if (protectedControlPlane.selfGuardDeny) {
        return {
            status: 'BLOCKED',
            nextGate: 'operator-maintenance',
            title: 'Garda self-guard blocks agent-owned protected control-plane work.',
            reason:
                'The current preflight touches protected Garda control-plane files. ' +
                protectedControlPlane.selfGuardGuidance,
            commands: [
                buildCommand('Inspect Garda installation', protectedControlPlane.maintenanceInspectionCommand)
            ]
        };
    }
    return {
        status: 'BLOCKED',
        nextGate: 'enter-task-mode',
        title: 'Restart task mode as orchestrator work.',
        reason: 'The current preflight touches protected orchestrator control-plane files, but task-mode evidence does not declare --orchestrator-work. Fresh operator approval is required before the agent can rerun protected task-mode entry.',
        commands: [
            buildCommand('Restart task mode with orchestrator work', protectedControlPlane.orchestratorWorkRestartCommand)
        ]
    };
}

function buildOptionalSkillActivationRoute(
    { skillId, command }: NextStepOptionalSkillActivationRoutingOptions
): NextStepPreReviewRoute {
    return {
        status: 'BLOCKED',
        nextGate: 'activate-optional-skill',
        title: 'Activate the selected optional skill.',
        reason:
            `Current preflight selected optional skill ${formatNextStepInlineValue(skillId)}, ` +
            'but the current task cycle has no matching activation evidence yet. ' +
            'Record activation before restart-coherent-cycle, compile, review, implementation, or closeout so selected-skill diagnostics and final audit describe the same current-cycle state.',
        commands: [buildCommand(`Activate optional skill ${skillId}`, command)]
    };
}

function buildCoherentCycleRestartRoute(
    coherentCycle: NextStepPreGuardRoutingOptions['coherentCycleReadiness'],
    navigatorCommand: string
): NextStepPreReviewRoute {
    if (coherentCycle.reclassificationBoundReached && coherentCycle.command) {
        return {
            status: 'BLOCKED',
            nextGate: 'restart-coherent-cycle',
            title: 'Stop: no further rerun of the unchanged reviewed cycle is allowed.',
            reason: coherentCycle.reason,
            commands: [buildCommand('Only after the user approves a new review cycle', coherentCycle.command)]
        };
    }
    return {
        status: 'BLOCKED',
        nextGate: 'restart-coherent-cycle',
        title: 'Restart the latest coherent task cycle.',
        reason: coherentCycle.reason,
        commands: [buildCommand('Restart coherent cycle', coherentCycle.command || navigatorCommand)]
    };
}

function buildPostPreflightRulePackRoute(rulePack: NextStepPostPreflightRulePackRoutingOptions): NextStepPreReviewRoute {
    // The same decision classify-change and bind-rule-pack-to-preflight use: a later TASK_ENTRY reload in this
    // task-mode cycle keeps the reusable POST_PREFLIGHT stage, so the latest stage label does not decide.
    const canBindPostPreflightRules = rulePack.canBind;
    return {
        status: 'BLOCKED',
        nextGate: canBindPostPreflightRules ? 'bind-rule-pack-to-preflight' : 'load-rule-pack',
        title: canBindPostPreflightRules
            ? 'Bind existing POST_PREFLIGHT rule-pack evidence to the current preflight.'
            : 'Read and record POST_PREFLIGHT rule files.',
        reason: canBindPostPreflightRules
            ? `${rulePack.rebindReason || 'Rule files are already loaded.'} Rebind the machine-readable evidence to the latest preflight before compile.`
            : rulePack.reason,
        commands: [
            canBindPostPreflightRules
                ? withMechanicalOperation(
                    buildCommand('Bind POST_PREFLIGHT rules to current preflight', rulePack.bindCommand),
                    rulePack.bindArguments
                        ? { operation_id: 'bind-rule-pack-to-preflight', arguments: rulePack.bindArguments }
                        : null
                )
                // Reading the rule files is the agent's action; the composite runner stops here.
                : attachNextStepCommandExecution(
                    buildCommand('Load POST_PREFLIGHT rules', rulePack.loadCommand), 'agent')
        ]
    };
}

export function resolveNextStepPreGuardRoute(
    options: NextStepPreGuardRoutingOptions
): NextStepPreReviewRoute | null {
    if (options.postReviewSourceMutationGuard?.blocked) {
        return buildPostReviewSourceMutationGuardRoute(options.postReviewSourceMutationGuard, options.navigatorCommand);
    }

    if (!options.preflightCycleReadiness.ready) {
        return {
            status: 'BLOCKED',
            nextGate: 'classify-change',
            title: 'Refresh preflight for the current task cycle.',
            reason: options.preflightCycleReadiness.reason,
            commands: [
                attachClassifyChangeExecution(buildCommand('Refresh preflight', options.preflightCycleRefreshCommand), options.preflightCycleRefreshArguments)
            ]
        };
    }

    if (options.protectedControlPlane.touched && !options.protectedControlPlane.taskModeHasOrchestratorWork) {
        return buildProtectedControlPlaneRoute(options.protectedControlPlane);
    }

    const workspaceStale = !options.workspaceReadiness.ready;
    if (workspaceStale && options.failedReviewRemediation) {
        return buildFailedReviewRemediationRestartRoute(options.failedReviewRemediation, options.workspaceReadiness.reason);
    }

    if (workspaceStale && options.writeAfterReviewGate) {
        return buildWriteAfterReviewGateRoute(options.writeAfterReviewGate);
    }

    if (options.interruptedReviewRestartCommand) {
        return {
            status: 'BLOCKED',
            nextGate: 'restart-review-cycle',
            title: 'Resume the unfinished review remediation cycle.',
            reason: options.coherentCycleReadiness.reason,
            commands: [buildCommand('Retry review remediation restart', options.interruptedReviewRestartCommand)]
        };
    }

    if (workspaceStale) {
        return resolveWorkspaceRefreshRoute(options);
    }

    if (options.optionalSkillActivation) {
        return buildOptionalSkillActivationRoute(options.optionalSkillActivation);
    }

    if (!options.coherentCycleReadiness.ready) {
        return buildCoherentCycleRestartRoute(options.coherentCycleReadiness, options.navigatorCommand);
    }

    if (!options.postPreflightRulePack.ready) {
        return buildPostPreflightRulePackRoute(options.postPreflightRulePack);
    }

    const awaitedFiles = options.coherentCycleReadiness.awaitedFiles ?? [];
    return awaitedFiles.length ? {
        status: 'BLOCKED',
        nextGate: 'materialize-planned-scope',
        title: 'Finish the edits added to the task before compile.',
        reason: `The last restart added ${formatNextStepInlineList(awaitedFiles)} to the task and compiled nothing, because `
            + 'Git cannot see the edits yet. Edit or create them, then rerun next-step to classify the changes before compile. '
            + 'For an existing edit, check git check-ignore -v and use the intended tracked source. Do not force-add local files.',
        commands: []
    } : null;
}

export function resolveNextStepQualityChecklistRoute(
    options: NextStepQualityChecklistRoutingOptions
): NextStepPreReviewRoute | null {
    if (!options.required) {
        return null;
    }

    if (!options.enabled && options.status !== 'CONFIG_ERROR') {
        return null;
    }

    if (options.ready && ['PASS', 'WARN', 'SKIPPED_DISABLED'].includes(options.status || '')) {
        return null;
    }

    if (options.ready && options.status === 'ACTION_REQUIRED') {
        const actionSummary = options.actionRequiredSummary
            ? ` Action required: ${options.actionRequiredSummary}`
            : '';
        return {
            status: 'BLOCKED',
            nextGate: 'implementation',
            title: 'Resolve quality checklist action items.',
            reason:
                `${options.reason}${actionSummary} Address the required quality checklist follow-up in implementation, ` +
                'then refresh preflight if the workspace changed before rerunning compile, review, task test validation, or completion gates.',
            commands: []
        };
    }

    const answersTemplatePath = options.answersTemplatePath || '';
    const answersNeedCompletion = !options.command && !!answersTemplatePath;
    const completionRequest = options.pendingRuleIds?.length
        ? `Complete only the pending rules ${formatNextStepInlineList(options.pendingRuleIds)}: fill in their status and answer in`
        : 'Complete every active answer in';
    const repairRequired = options.ready && options.status === 'CONFIG_ERROR';
    const label = repairRequired
        ? 'Rerun quality checklist after repairing configuration or answers'
        : 'Run quality checklist';
    // Recording complete answers is mechanical; a configuration or answers repair is the agent's work first.
    const commandArguments = !repairRequired && options.command ? options.commandArguments ?? null : null;
    return {
        status: 'BLOCKED',
        nextGate: 'quality-checklist',
        title: answersNeedCompletion
            ? 'Complete quality checklist answers.'
            : options.ready && options.status === 'CONFIG_ERROR'
            ? 'Repair quality checklist evidence.'
            : 'Run optional quality checklist.',
        reason: answersNeedCompletion
            ? `${completionRequest} ${formatNextStepInlineValue(answersTemplatePath)} ` +
                'and rerun next-step. The executable quality-checklist command is emitted only after the answers are valid. ' + options.reason
            : options.reason,
        commands: options.command
            ? [withMechanicalOperation(buildCommand(label, options.command),
                commandArguments ? { operation_id: 'quality-checklist', arguments: commandArguments } : null)]
            : []
    };
}

export function resolveNextStepCompileGateRoute(
    options: NextStepCompileGateRoutingOptions
): NextStepPreReviewRoute | null {
    if (options.compileGatePassed && options.ready) {
        return null;
    }

    if (options.recoveryGate === 'classify-change') {
        return {
            status: 'BLOCKED',
            nextGate: 'classify-change',
            title: 'Refresh preflight after compile scope drift.',
            reason: options.reason,
            commands: [
                attachClassifyChangeExecution(buildCommand('Refresh preflight', options.refreshPreflightCommand), options.refreshPreflightArguments)
            ]
        };
    }

    if (options.recoveryGate === 'enter-task-mode') {
        return {
            status: 'BLOCKED',
            nextGate: 'enter-task-mode',
            title: 'Restart protected task mode before compile.',
            reason: options.reason,
            commands: [
                buildCommand('Restart task mode with orchestrator work', options.restartTaskModeCommand)
            ]
        };
    }

    if (options.planDriftExtraFiles?.length) {
        return {
            status: 'BLOCKED',
            nextGate: 'compile-gate',
            title: 'Resolve plan drift before compile.',
            reason: `The last compile rejected ${options.planDriftExtraFiles.length} file(s) outside the approved task plan: `
                + `${options.planDriftExtraFiles.join(', ')}. If they are required for this task, rerun compile with `
                + '--allow-plan-drift and a concrete --allow-plan-drift-reason (at least 12 characters, why these files belong here). '
                + 'Otherwise revert them; replacing the frozen plan needs the operator.',
            commands: [
                buildCommand('Run compile gate accepting the plan drift',
                    `${options.compileCommand} --allow-plan-drift --allow-plan-drift-reason "<why these files belong to this task>"`)
            ]
        };
    }

    return buildCompileCommandRoute(options);
}

/** Which compile command to run once the scope, the task mode and the plan of the last compile are settled. */
function buildCompileCommandRoute(options: Pick<NextStepCompileGateRoutingOptions,
    'reason' | 'compileCommand' | 'compileArguments' | 'compileCommandUnconfigured' | 'retryStoredCompileCommand'
    | 'environmentFailure'>
): NextStepPreReviewRoute {
    if (/Not-applicable cannot close a failed required compile/u.test(options.reason)) {
        return {
            status: 'BLOCKED', nextGate: 'compile-gate', title: 'Fix and rerun the required task compile.',
            reason: options.reason,
            commands: [buildCommand('Rerun the required task compile',
                `${options.compileCommand} --compile-command "<task-compile-command>"`)]
        };
    }

    if (options.environmentFailure && (!options.compileCommandUnconfigured || options.retryStoredCompileCommand)) {
        return {
            status: 'BLOCKED',
            nextGate: 'compile-gate',
            title: 'Retry compile gate after resolving the environment failure.',
            reason: options.reason,
            commands: [withMechanicalOperation(buildCommand('Retry compile gate', options.compileCommand),
                !options.compileCommandUnconfigured && options.compileArguments
                    ? { operation_id: 'compile-gate', arguments: options.compileArguments } : null)]
        };
    }

    if (options.compileCommandUnconfigured && options.retryStoredCompileCommand) {
        return {
            status: 'BLOCKED', nextGate: 'compile-gate', title: 'Fix the failure and rerun the stored task compile.',
            reason: options.reason,
            commands: [buildCommand('Rerun the stored task compile command', options.compileCommand)]
        };
    }

    if (options.compileCommandUnconfigured || /Compile gate command is unconfigured/u.test(options.reason)) {
        return {
            status: 'BLOCKED', nextGate: 'compile-gate', title: 'Declare task-local compile applicability.',
            reason: options.reason,
            commands: [
                buildCommand('Run this task compile command', `${options.compileCommand} --compile-command "<task-compile-command>"`),
                buildCommand('Record no separate compile phase', `${options.compileCommand} --compile-not-applicable-reason "<why this stack has no separate compile phase>"`)
            ]
        };
    }

    return {
        status: 'BLOCKED',
        nextGate: 'compile-gate',
        title: 'Run compile gate.',
        reason: options.reason,
        commands: [
            withMechanicalOperation(
                buildCommand('Run compile gate', options.compileCommand),
                options.compileArguments ? { operation_id: 'compile-gate', arguments: options.compileArguments } : null
            )
        ]
    };
}
