import type { NextStepRouteDecision } from './next-step-progress-invariant';
import { resolveParentAuditNavigation } from '../parent-audit/parent-audit-navigation';

import {
    isTaskQueueDecomposedStatus,
    isTaskQueueDoneStatus,
    isTaskQueueSplitRequiredStatus
} from '../../core/active-task-state';
import { hasAuthenticatedStrictSplitDecision } from './next-step-strict-decomposition-routing';
import {
    isDecomposedParentTask,
    isTodoParentWithChildTasks,
    type TaskQueueEntry
} from './next-step-task-queue';
import {
    buildCommand,
    formatNextStepInlineValue
} from './next-step-command-formatters';
import { resolveDecomposedParentRoute, resolveLinkedTodoParentRoute } from './next-step-decomposed-parent-routes';
import {
    buildContinueChildCommand,
    resolveCompletedFullSuiteRepairWipRestoreRoute,
    resolvePermanentLatchRestoreRoute,
    resolveSplitRequiredParentRoute
} from './next-step-split-required-parent-routes';
import { readTaskQueueLatchState, type TaskQueueLatchState } from './next-step-task-queue-latch-state';
import { resolveDoneTaskQueueTerminalRoute } from './next-step-terminal-status-routing';
import { readSplitRequiredLatchEvidence, type SplitRequiredLatchEvidence } from './next-step-split-required-latch';
import type {
    ReviewCycleContinuationAssessment
} from '../review-cycle/review-cycle-continuation';
import {
    readFullSuiteRepairTaskMaterializationEvidence
} from '../full-suite/full-suite-repair-task';
import {
    findFullSuiteRepairChildHandoffState,
    resolveFullSuiteRepairDecompositionState
} from '../full-suite/full-suite-repair-decomposition';
import {
    sameRepairChildScopes,
    validateRepairChildChangedFiles
} from '../full-suite/full-suite-repair-child-scope';
import type { RepairChildScopeEvidence } from '../full-suite/full-suite-repair-contracts';
import {
    resolveNextStepFullSuiteValidationRoute,
    type NextStepFullSuiteValidationRoutingOptions
} from './next-step-full-suite-routing';
import {
    resolveDelegatedReviewReadinessRoute,
    type DelegatedReviewReadinessRouteOptions
} from './next-step-review-readiness-routing';
import {
    resolveNextStepStartupRoute,
    type NextStepStartupRouteOptions
} from './next-step-startup-routing';
import {
    attachClassifyChangeExecution, attachNextStepCommandExecution,
    type NextStepClassifyChangeArguments
} from './next-step-command-execution';
import {
    resolveNextStepPreGuardRoute,
    type NextStepPreGuardRoutingOptions
} from './next-step-pre-review-routing';
import {
    createNextStepEffectPlanner,
    type NextStepEffectController
} from './next-step-effects';
import {
    resolveCompletedCloseoutRouteFromState
} from './next-step-closeout-routing';
import type {
    NextStepArtifactState,
    NextStepCommand,
    NextStepFinalReportSummary,
    NextStepOptionalSkillSelectionSummary,
    NextStepReviewCycleBlock,
    NextStepRouteStatus
} from './next-step';

export interface NextStepDecisionRoutePayload {
    status: NextStepRouteStatus;
    nextGate: string | null;
    title: string;
    reason: string;
    commands: NextStepCommand[];
    missingArtifacts?: NextStepArtifactState[];
    presentArtifacts?: NextStepArtifactState[];
    reviewCycleBlock?: NextStepReviewCycleBlock | null;
    finalReport?: NextStepFinalReportSummary | null;
    /** Set at the producing site for an operator decision its gate name does not imply (see the progress invariant). */
    decision?: NextStepRouteDecision | null;
}

export function resolveTaskIdCaseMismatchDecisionRoute(options: {
    requestedTaskId: string;
    taskIdCaseMismatch: string | null;
    cliPrefix: string;
    presentArtifacts: NextStepArtifactState[];
}): NextStepDecisionRoutePayload | null {
    if (!options.taskIdCaseMismatch) {
        return null;
    }
    return {
        status: 'BLOCKED',
        nextGate: 'task-id-casing',
        title: 'Task ID casing does not match TASK.md.',
        reason:
            `Requested task id ${formatNextStepInlineValue(options.requestedTaskId)} matches TASK.md row ` +
            `${formatNextStepInlineValue(options.taskIdCaseMismatch)} only by case. ` +
            'Use the exact TASK.md task id before any lifecycle gate so artifacts cannot fork into a parallel casing namespace.',
        commands: [
            buildCommand(
                'Rerun navigator with TASK.md casing',
                `${options.cliPrefix} next-step "${options.taskIdCaseMismatch}" --repo-root "."`
            )
        ],
        missingArtifacts: [],
        presentArtifacts: options.presentArtifacts,
        finalReport: null
    };
}

function describeRepairChildScopes(scopes: readonly RepairChildScopeEvidence[]): string {
    return scopes.map(scope => `${scope.task_id}: ${scope.paths.map(file => `\`${file}\``).join(', ')}`).join('; ');
}

export function resolveFullSuiteRepairChildDecisionRoute(options: {
    repoRoot: string;
    taskId: string;
    reviewsRoot: string;
    eventsRoot: string;
    taskEntries: ReadonlyMap<string, TaskQueueEntry>;
    cliPrefix: string;
    /** Read only after the materialized handoff and its immutable child scopes are confirmed. */
    readPreflightChangedFiles: () => readonly string[];
}): NextStepDecisionRoutePayload | null {
    const { repoRoot, taskId, reviewsRoot, eventsRoot, taskEntries, cliPrefix } = options;
    const repairChildHandoff = findFullSuiteRepairChildHandoffState(
        repoRoot,
        taskId,
        reviewsRoot,
        eventsRoot,
        taskEntries
    );
    if (!repairChildHandoff) {
        return null;
    }
    const repairEvidence = repairChildHandoff.decomposition.ready
        ? readFullSuiteRepairTaskMaterializationEvidence({
            repoRoot,
            reviewsRoot,
            taskId: repairChildHandoff.parent_task_id,
            fullSuiteArtifactPath: repairChildHandoff.full_suite_artifact_path,
            childTaskId: taskId,
            childTaskIds: repairChildHandoff.decomposition.child_task_ids
        })
        : null;
    if (!repairChildHandoff.decomposition.ready || !repairEvidence?.materialized) {
        const reason = !repairChildHandoff.decomposition.ready
            ? repairChildHandoff.decomposition.violations.join(' ')
            : repairEvidence?.reason || 'task test repair materialization evidence is missing';
        return {
            status: 'BLOCKED',
            nextGate: 'full-suite-repair-child-handoff',
            title: 'Complete the linked task test repair handoff before executing this child.',
            reason:
                `Repair child ${taskId} is linked from parent ${repairChildHandoff.parent_task_id}, but its authenticated ` +
                `one-or-more-child repair handoff is not current. ${reason} ` +
                'Do not enter task mode, classify, compile, review, or complete the repair child until the parent materializes the validated handoff.',
            commands: [
                buildCommand(
                    'Continue repair parent handoff',
                    `${cliPrefix} next-step "${repairChildHandoff.parent_task_id}" --repo-root "."`
                )
            ]
        };
    }
    if (!repairEvidence.scoped_handoff || !repairEvidence.child_scopes) {
        return {
            status: 'BLOCKED',
            nextGate: 'full-suite-repair-child-scope',
            title: 'Migrate the repair handoff to immutable child scopes before executing this child.',
            reason:
                `Repair child ${taskId} is linked from parent ${repairChildHandoff.parent_task_id}, but the `
                + 'materialized handoff predates scoped child isolation. Restore or migrate the suspended parent WIP; '
                + 'do not rematerialize over a legacy suspended capture.',
            commands: [
                buildCommand(
                    'Continue repair parent recovery',
                    `${cliPrefix} next-step "${repairChildHandoff.parent_task_id}" --repo-root "."`
                )
            ]
        };
    }
    if (!sameRepairChildScopes(
        repairEvidence.child_scopes,
        repairChildHandoff.decomposition.child_scopes
    )) {
        return {
            status: 'BLOCKED',
            nextGate: 'full-suite-repair-child-scope',
            title: 'Restore the immutable child scope declarations used by the materialized handoff.',
            reason:
                `Repair child ${taskId} scope declarations changed after parent `
                + `${repairChildHandoff.parent_task_id} suspended WIP. The materialized scope binding is immutable. `
                + `Restore these Repair scope paths in TASK.md, then rerun next-step: ${describeRepairChildScopes(repairEvidence.child_scopes)}.`,
            commands: []
        };
    }
    const repairScopeViolations = validateRepairChildChangedFiles(
        repairEvidence.child_scopes,
        taskId,
        options.readPreflightChangedFiles()
    );
    if (repairScopeViolations.length > 0) {
        return {
            status: 'BLOCKED',
            nextGate: 'full-suite-repair-child-scope',
            title: 'Return the repair child to its immutable isolated file scope.',
            reason:
                `${repairScopeViolations.join(' ')} The suspended parent WIP remains isolated and must not be `
                + 'absorbed into this repair child. Undo this child\'s changes outside its scope, then rerun next-step.',
            commands: []
        };
    }
    return null;
}

export function resolveCompletedCloseoutDecisionRoute(options: {
    completionGatePassed: boolean;
    latestCompletionCurrent: boolean;
    finalReportContractReady: boolean;
    finalReportContractBlocker: string;
    finalReport: NextStepFinalReportSummary | null;
    taskAuditCommand: string;
    /** The task the audit command is bound to; materializing the final closeout is then a mechanical step. */
    taskAuditTaskId?: string;
    missingArtifacts: NextStepArtifactState[];
}): NextStepDecisionRoutePayload | null {
    if (!options.completionGatePassed || !options.latestCompletionCurrent) {
        return null;
    }
    const route = resolveCompletedCloseoutRouteFromState({
        finalReportContractReady: options.finalReportContractReady,
        finalReportContractBlocker: options.finalReportContractBlocker,
        finalReport: options.finalReport,
        localCommitEnabled: options.finalReport?.local_commit_enabled === true,
        taskAuditCommand: options.taskAuditCommand
    });
    if (options.taskAuditTaskId && route.status === 'READY' && route.nextGate === 'task-audit-summary'
        && route.commands.length === 1) {
        attachNextStepCommandExecution(route.commands[0], 'mechanical', {
            operation_id: 'task-audit-summary', arguments: { task_id: options.taskAuditTaskId }
        });
    }
    return {
        status: route.status,
        nextGate: route.nextGate,
        title: route.title,
        reason: route.reason,
        commands: route.commands,
        missingArtifacts: route.status === 'DONE' ? [] : options.missingArtifacts,
        finalReport: route.finalReport as NextStepFinalReportSummary | null,
        // The producing route alone knows it is an operator decision: dropping the marker turns it into a dead end.
        decision: route.decision ?? null
    };
}

export function resolveStartupDecisionRoute(
    options: NextStepStartupRouteOptions
): NextStepDecisionRoutePayload | null {
    const route = resolveNextStepStartupRoute(options);
    return route
        ? {
            status: route.status,
            nextGate: route.nextGate,
            title: route.title,
            reason: route.reason,
            commands: route.commands
        }
        : null;
}

interface FailedGateRecoveryDecision {
    nextGate: string;
    title: string;
    reason: string;
    decision?: NextStepRouteDecision;
    command?: string | null; classifyArguments?: NextStepClassifyChangeArguments | null;
    label?: string | null;
    /** The recorded cause is gone: keep every other route, then re-offer classify-change with this title and reason. */
    resolvedFailure?: boolean;
}

export function resolveClassifyDecisionRoute(options: {
    preflightExists: boolean;
    classifyChangePassed: boolean;
    readFailedGateRecovery: () => FailedGateRecoveryDecision | null;
    resolveStrictDecompositionRoute: () => NextStepDecisionRoutePayload | null;
    resolveProtectedScopeRoute: () => NextStepDecisionRoutePayload | null;
    buildClassifyCommand: () => string;
    /** Same command plus typed arguments; preferred so a composite runner never reads the command text. */
    buildClassifyInvocation?: () => {
        command: string;
        arguments: NextStepClassifyChangeArguments | null;
        /** What the agent has to put into the command before it runs it. */
        instruction?: string | null;
    };
}): NextStepDecisionRoutePayload | null {
    if (options.preflightExists && options.classifyChangePassed) {
        return null;
    }
    const recordedFailure = options.readFailedGateRecovery();
    const resolvedFailure = recordedFailure?.resolvedFailure ? recordedFailure : null;
    const failedGateRecovery = resolvedFailure ? null : recordedFailure;
    if (failedGateRecovery) {
        const command = failedGateRecovery.command
            ? buildCommand(failedGateRecovery.label || failedGateRecovery.nextGate, failedGateRecovery.command)
            : null;
        return {
            status: 'BLOCKED',
            nextGate: failedGateRecovery.nextGate,
            title: failedGateRecovery.title,
            reason: failedGateRecovery.reason,
            ...(failedGateRecovery.decision ? { decision: failedGateRecovery.decision } : {}),
            commands: command
                ? [failedGateRecovery.decision ? attachNextStepCommandExecution(command, 'operator', null)
                    : attachClassifyChangeExecution(command, failedGateRecovery.classifyArguments)]
                : []
        };
    }
    const strictDecompositionRoute = options.resolveStrictDecompositionRoute();
    if (strictDecompositionRoute) {
        return strictDecompositionRoute;
    }
    const protectedScopeRoute = options.resolveProtectedScopeRoute();
    if (protectedScopeRoute) {
        return protectedScopeRoute;
    }
    const invocation = options.buildClassifyInvocation?.() ?? null;
    const classifyCommand = buildCommand('Classify changed files', invocation?.command ?? options.buildClassifyCommand());
    return {
        status: 'BLOCKED',
        nextGate: 'classify-change',
        title: resolvedFailure?.title ?? (invocation?.instruction ? 'Name the files of this task.' : 'Classify the task scope.'),
        reason: [resolvedFailure?.reason, invocation?.instruction].filter(Boolean).join(' ')
            || 'No current preflight artifact exists, so required reviews and compile scope are unknown.',
        commands: [
            invocation?.arguments
                ? attachNextStepCommandExecution(classifyCommand, 'mechanical', {
                    operation_id: 'classify-change',
                    arguments: invocation.arguments
                })
                : classifyCommand
        ]
    };
}

export function resolveOptionalSkillSelectionDecisionRoute(options: {
    optionalSkillSelection: NextStepOptionalSkillSelectionSummary | null;
    mandatoryRemediation: { label: string; command: string; reason: string } | null;
    mandatoryPolicyMode: boolean;
    refreshCommand: string; refreshArguments?: NextStepClassifyChangeArguments | null;
    timelineIntegrityCommand: string;
}): NextStepDecisionRoutePayload | null {
    const optionalSkillSelection = options.optionalSkillSelection;
    if (optionalSkillSelection?.artifact_violations.length) {
        return {
            status: 'BLOCKED',
            nextGate: 'classify-change',
            title: 'Refresh invalid optional-skill selection artifact.',
            reason:
                'The current optional-skill selection artifact is invalid for navigator use. ' +
                `${optionalSkillSelection.artifact_violations.join(' ')} ` +
                'Rerun classify-change so phase/source evidence is regenerated before activation, review, or closeout.',
            commands: [
                attachClassifyChangeExecution(
                    buildCommand('Refresh preflight and optional-skill selection', options.refreshCommand),
                    options.refreshArguments)
            ]
        };
    }
    if (options.mandatoryRemediation) {
        return {
            status: 'BLOCKED',
            nextGate: 'optional-skill-remediation',
            title: 'Resolve mandatory optional-skill selection before implementation.',
            reason: options.mandatoryRemediation.reason,
            commands: [
                buildCommand(
                    options.mandatoryRemediation.label,
                    options.mandatoryRemediation.command
                )
            ]
        };
    }
    if (
        optionalSkillSelection?.decision === 'selected_installed_skills'
        && optionalSkillSelection.timeline_invalid_json
        && options.mandatoryPolicyMode
    ) {
        return {
            status: 'BLOCKED',
            nextGate: 'task-events-summary',
            title: 'Repair malformed task timeline before optional-skill activation.',
            reason:
                'The current task timeline JSONL is malformed, so current-cycle optional-skill activation evidence cannot be read reliably. ' +
                'Do not run activate-optional-skill until task-event integrity is repaired; otherwise newly appended SKILL_SELECTED events may remain invisible to the navigator.',
            commands: [
                buildCommand(
                    'Inspect task timeline integrity',
                    options.timelineIntegrityCommand
                )
            ]
        };
    }
    return null;
}

export function resolvePreGuardDecisionRoute(
    options: NextStepPreGuardRoutingOptions
): NextStepDecisionRoutePayload | null {
    return resolveNextStepPreGuardRoute(options);
}

export function resolveFullSuiteDecisionRoute(
    options: NextStepFullSuiteValidationRoutingOptions
): NextStepDecisionRoutePayload | null {
    return resolveNextStepFullSuiteValidationRoute(options);
}

export function resolveDelegatedReviewDecisionRoute(
    options: DelegatedReviewReadinessRouteOptions
): NextStepDecisionRoutePayload | null {
    const route = resolveDelegatedReviewReadinessRoute(options);
    return route
        ? {
            status: route.status,
            nextGate: route.nextGate,
            title: route.title,
            reason: route.reason,
            commands: route.commands,
            ...(route.decision ? { decision: route.decision } : {})
        }
        : null;
}

/** What the queue row, its latch evidence and the completion facts of one task say about its terminal status. */
export interface TaskQueueTerminalRouteOptions {
    repoRoot: string;
    reviewsRoot: string;
    eventsRoot: string;
    taskId: string;
    cliPrefix: string;
    taskEntries: Map<string, TaskQueueEntry>;
    taskEntry: TaskQueueEntry | null;
    completionGatePassed: boolean;
    latestCompletionCurrent: boolean;
    allowAuditedNoOpRecovery?: boolean;
    /** The gate recorded DONE and stopped before its own pass: the ordinary route repeats completion-gate. */
    completionFinalizationInterrupted?: boolean;
    finalReportContractReady: boolean;
    finalReportContractBlocker: string | null;
    summaryBlockers: readonly string[];
    filteredMissingArtifacts: NextStepArtifactState[];
    corePresentArtifacts: NextStepArtifactState[];
    fullSuiteArtifactPath?: string;
    reviewCycleContinuationAssessment?: ReviewCycleContinuationAssessment | null;
    effects?: NextStepEffectController;
}

/** Routes a task whose queue row is SPLIT_REQUIRED, DONE or DECOMPOSED, or hides a split latch that still holds. */
export function resolveTaskQueueTerminalDecisionRoute(options: TaskQueueTerminalRouteOptions): NextStepDecisionRoutePayload | null {
    const effects = options.effects ?? createNextStepEffectPlanner();
    const queueStatus = options.taskEntry?.status || null;
    const latch = readTaskQueueLatchState(options);
    if (latch.latchToRestore) return resolvePermanentLatchRestoreRoute(options, effects, latch.latchToRestore);

    // A decomposed timeout-repair parent must restore its authenticated suspended WIP
    // before parent acceptance inspects that restore. The restore gate still qualifies
    // every completed child SOURCE, manifest binding and workspace conflict itself.
    if (isTaskQueueDecomposedStatus(queueStatus) && latch.latchEvidence?.valid
        && latch.latchEvidence.guard_kind === 'full_suite_repair') {
        const repairRestoreRoute = resolveCompletedFullSuiteRepairWipRestoreRoute(options);
        if (repairRestoreRoute) return { ...repairRestoreRoute, presentArtifacts: options.corePresentArtifacts };
    }

    const parentAuditRoute = resolveParentAuditNavigation(options);
    if (parentAuditRoute) return { ...parentAuditRoute, presentArtifacts: options.corePresentArtifacts };

    if (isTaskQueueSplitRequiredStatus(queueStatus)) {
        const latchEvidence = readSplitRequiredLatchEvidence({
            reviewsRoot: options.reviewsRoot, eventsRoot: options.eventsRoot, taskId: options.taskId
        });
        return resolveSingleRepairChildRoute(options, latchEvidence)
            ?? resolveSplitRequiredParentRoute(options, effects, latchEvidence);
    }
    if (isTaskQueueDoneStatus(queueStatus)) return resolveDoneQueueStatusRoute(options, latch);

    // A parent never keeps its own work, so a TODO row with linked children becomes DECOMPOSED before any child runs.
    // A current strict split decision keeps its own checked transition in strict-decomposition routing.
    if (!options.completionGatePassed && isTodoParentWithChildTasks(options.taskEntries, options.taskId)
        && !hasAuthenticatedStrictSplitDecision(options.repoRoot, options.taskId)) {
        return resolveLinkedTodoParentRoute(options, effects);
    }
    return !options.completionGatePassed && isDecomposedParentTask(options.taskEntry)
        ? resolveDecomposedParentRoute(options, effects) : null;
}

/**
 * A single authenticated repair child is executable without claiming a
 * two-child decomposition transition. Keep the repair latch until restore.
 */
function resolveSingleRepairChildRoute(
    options: TaskQueueTerminalRouteOptions,
    latchEvidence: SplitRequiredLatchEvidence
): NextStepDecisionRoutePayload | null {
    if (!options.fullSuiteArtifactPath) {
        return null;
    }
    const repair = resolveFullSuiteRepairDecompositionState(options.repoRoot, options.taskId,
        { allowCompletedChildren: true, requireChildScopes: true });
    const repairChildTaskId = repair.child_task_ids[0];
    const repairChild = options.taskEntries.get(repairChildTaskId);
    if (!repair.ready || repair.child_task_ids.length !== 1 || !repairChild || isTaskQueueDoneStatus(repairChild.status)) {
        return null;
    }
    const evidence = readFullSuiteRepairTaskMaterializationEvidence({
        repoRoot: options.repoRoot, reviewsRoot: options.reviewsRoot, taskId: options.taskId,
        fullSuiteArtifactPath: options.fullSuiteArtifactPath, childTaskId: null, childTaskIds: repair.child_task_ids
    });
    if (!latchEvidence.valid || !evidence.materialized) {
        return null;
    }
    return {
        status: 'BLOCKED', nextGate: 'child-task',
        title: 'Continue the linked task test repair task.',
        reason: `The authenticated task test repair handoff contains one independent child (${repairChildTaskId}). `
            + 'Parent WIP remains suspended and the repair latch remains active until the child is DONE and parent WIP is restored. '
            + 'Continue the child, then return to the parent navigator; passing validation is still required before DONE.',
        commands: [buildContinueChildCommand(options.cliPrefix, { taskId: repairChildTaskId })!],
        missingArtifacts: [], presentArtifacts: options.corePresentArtifacts, finalReport: null
    };
}

/** Accepts a DONE row, returns it to its own completion (null) or names what the queue status contradicts. */
function resolveDoneQueueStatusRoute(
    options: TaskQueueTerminalRouteOptions,
    { doneFromChildren, doneFromDiscard, doneAuthorized, completionInterrupted }: TaskQueueLatchState
): NextStepDecisionRoutePayload | null {
    if (doneFromChildren && !doneFromDiscard
        && (options.summaryBlockers.length > 0 || !options.finalReportContractReady)) {
        return {
            status: 'BLOCKED',
            nextGate: 'decomposed-parent-obligations',
            title: 'Decomposed parent still requires aggregate acceptance.',
            reason: 'Child completion synchronized the parent queue status, but its native aggregate audit is not accepted: '
                + (options.summaryBlockers.join('; ') || options.finalReportContractBlocker || 'canonical final closeout is not ready')
                + ' Preserve the child history and resolve these original parent obligations; do not restart the parent leaf lifecycle or manufacture source evidence.',
            commands: [],
            missingArtifacts: options.filteredMissingArtifacts,
            presentArtifacts: options.corePresentArtifacts,
            finalReport: null
        };
    }
    if ((options.completionGatePassed && options.latestCompletionCurrent)
        || options.allowAuditedNoOpRecovery === true
        || (completionInterrupted && !doneAuthorized)) {
        return null;
    }
    const doneConflictBlockers = [...options.summaryBlockers];
    if (!options.completionGatePassed) {
        doneConflictBlockers.unshift('completion-gate: missing or not passed');
    } else if (!options.latestCompletionCurrent) {
        doneConflictBlockers.unshift('completion-gate: pass exists but is stale for the current task cycle');
    }
    if (!options.finalReportContractReady) {
        doneConflictBlockers.push(
            `final-closeout: ${options.finalReportContractBlocker || 'canonical final closeout is not ready'}`
        );
    }
    const doneRoute = resolveDoneTaskQueueTerminalRoute({
        taskId: options.taskId,
        conflictBlockers: doneConflictBlockers,
        allowAuthorizedTerminalEvidence: doneAuthorized,
        reopenPreviewCommand: buildCommand(
            'Preview explicit operator reopen',
            `${options.cliPrefix} gate task-reset --task-id "${options.taskId}" --reopen --dry-run --repo-root "."`
        )
    });
    return {
        status: doneRoute.status,
        nextGate: doneRoute.nextGate,
        title: doneRoute.title,
        reason: doneRoute.reason,
        commands: doneRoute.commands,
        missingArtifacts: doneRoute.status === 'DONE' ? [] : options.filteredMissingArtifacts,
        presentArtifacts: options.corePresentArtifacts,
        finalReport: null
    };
}
