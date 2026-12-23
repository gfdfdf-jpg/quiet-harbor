import type { NextStepRouteDecision } from './next-step-progress-invariant';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveParentAuditNavigation } from '../parent-audit/parent-audit-navigation';
import { hasRestoredParentAcceptanceEvidence } from '../parent-audit/parent-audit-restored-completion';

import {
    isTaskQueueActiveStatus,
    isTaskQueueDecomposedStatus,
    isTaskQueueDoneStatus,
    isTaskQueueSplitRequiredStatus
} from '../../core/active-task-state';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { withTaskQueueTransaction } from '../../core/task-queue/task-queue-repository';
import { retireSplitRequiredWip } from '../split-required/split-required-wip';
import { hasAuthenticatedStrictSplitDecision } from './next-step-strict-decomposition-routing';
import {
    describeDecomposedTaskProvenance,
    extractExplicitLinkedChildTaskIds,
    hasLinkedChildTasks,
    hasExplicitLinkedChildTasks,
    isDecomposedParentTask,
    isTodoParentWithChildTasks,
    resolveDecomposedChildBeforeStart,
    resolveDecomposedParentCompletionState,
    readTaskQueueEntries,
    resolveNextUnfinishedChildRoute,
    type TaskQueueEntry
} from './next-step-task-queue';
import {
    buildCommand,
    formatNextStepInlineValue,
    quoteCommandValue,
    toRepoDisplayPath
} from './next-step-command-formatters';
import {
    restoreSplitRequiredParentFromPermanentLatch,
    transitionDecomposedParentsToDone,
    transitionLinkedTodoParentToDecomposed,
    transitionSplitRequiredParentToReviewCycleContinuation,
    transitionSplitRequiredParentToDecomposed
} from './next-step-task-queue-transitions';
import {
    resolveDecomposedParentTerminalRoute,
    resolveDoneTaskQueueTerminalRoute,
    resolvePermanentSplitRequiredLatchRoute,
    resolveSplitRequiredTaskQueueRoute
} from './next-step-terminal-status-routing';
import {
    assessReviewCycleContinuationSplitLatchClearance,
    hasCompletedDecomposedParentAfterSplitRequiredClear,
    hasGateOwnedDecomposedParentCompletionEvidence,
    hasFullSuiteRepairRestoreClearedEvidence,
    hasReviewCycleContinuationClearedEvidence,
    hasSplitRequiredClearedEvidence,
    isWorkPackageContractSplitRequiredGuardKind,
    readSplitRequiredLatchEvidence,
    suspendSplitRequiredWipBeforeDecomposition,
    type SplitRequiredLatchEvidence
} from './next-step-split-required-latch';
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
    attachNextStepCommandExecution,
    type NextStepClassifyChangeArguments
} from './next-step-command-execution';
import {
    resolveNextStepPreGuardRoute,
    type NextStepPreGuardRoutingOptions
} from './next-step-pre-review-routing';
import {
    suspendStrictDecompositionWipIfRequired
} from './next-step-strict-decomposition-wip';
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
    NextStepStatus
} from './next-step';

export interface NextStepDecisionRoutePayload {
    status: NextStepStatus;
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

function hasTerminalDiscardResetEvidence(options: {
    reviewsRoot: string;
    taskId: string;
}): boolean {
    const resetReportPath = path.join(options.reviewsRoot, `${options.taskId}-reset-report.json`);
    try {
        const report = JSON.parse(fs.readFileSync(resetReportPath, 'utf8')) as Record<string, unknown>;
        return report.event_source === 'task-reset'
            && report.task_id === options.taskId
            && report.target_status === 'DONE'
            && report.reset_by === 'operator'
            && typeof report.timestamp_utc === 'string'
            && Number.isFinite(Date.parse(report.timestamp_utc));
    } catch {
        return false;
    }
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
                + `${repairChildHandoff.parent_task_id} suspended WIP. The materialized scope binding is immutable.`,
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
                + 'absorbed into this repair child.',
            commands: []
        };
    }
    return null;
}

export function resolveCompletedCloseoutDecisionRoute(options: {
    completionGatePassed: boolean;
    latestCompletionCurrent: boolean;
    postDoneDriftBlocked: boolean;
    postDoneDriftReason: string;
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
        postDoneDriftBlocked: options.postDoneDriftBlocked,
        postDoneDriftReason: options.postDoneDriftReason,
        finalReportContractReady: options.finalReportContractReady,
        finalReportContractBlocker: options.finalReportContractBlocker,
        finalReport: options.finalReport,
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
    command?: string | null;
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
    buildClassifyInvocation?: () => { command: string; arguments: NextStepClassifyChangeArguments | null };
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
                ? [failedGateRecovery.decision ? attachNextStepCommandExecution(command, 'operator', null) : command]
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
        title: resolvedFailure?.title ?? 'Classify the task scope.',
        reason: resolvedFailure?.reason ?? 'No current preflight artifact exists, so required reviews and compile scope are unknown.',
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
    refreshCommand: string;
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
                buildCommand(
                    'Refresh preflight and optional-skill selection',
                    options.refreshCommand
                )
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
    const route = resolveNextStepPreGuardRoute(options);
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
            commands: route.commands
        }
        : null;
}

function buildContinueChildCommand(
    cliPrefix: string,
    childRoute: { taskId: string } | null
): NextStepCommand | null {
    return childRoute
        ? buildCommand(
            'Continue child task',
            `${cliPrefix} next-step "${childRoute.taskId}" --repo-root "."`
        )
        : null;
}

/**
 * A scope-budget or review-cycle latch names no children: the agent writes the root-cause work-package contract, then
 * Garda adds the rows. The command needs that agent-written path, so it is an agent step, never a composite one.
 */
function buildMaterializeLatchChildrenCommand(
    cliPrefix: string,
    taskId: string,
    latchEvidence: SplitRequiredLatchEvidence | null
): NextStepCommand | null {
    return latchEvidence?.valid && isWorkPackageContractSplitRequiredGuardKind(latchEvidence.guard_kind)
        ? attachNextStepCommandExecution(buildCommand('Materialize decomposition child rows',
            `${cliPrefix} gate materialize-decomposition-children --task-id ${quoteCommandValue(taskId)} `
            + '--work-package-contract-path "<root-cause-work-package-contract.json>" --repo-root "."'), 'agent')
        : null;
}

function isSuccessfulStatusSync(summary: { outcome: string }): boolean {
    return summary.outcome === 'updated' || summary.outcome === 'already_synced';
}

type DecomposedTransitionResult = { outcome: string; error_message: string | null; warning?: string };

function transitionSplitRequiredParentAfterWipSuspension(options: {
    repoRoot: string;
    reviewsRoot: string;
    eventsRoot: string;
    taskId: string;
    latchEvidence: SplitRequiredLatchEvidence;
}): DecomposedTransitionResult {
    const lockFailure = withTaskQueueTransaction<string | null>(
        path.join(options.repoRoot, TASK_QUEUE_FILENAME), (message) => message, () => null
    );
    if (lockFailure) {
        return {
            outcome: 'write_failed',
            error_message: lockFailure
        };
    }
    const wipSuspension = suspendSplitRequiredWipBeforeDecomposition(options);
    if (wipSuspension.status === 'BLOCKED') {
        return {
            outcome: 'write_failed',
            error_message:
                'Parent WIP could not be captured and suspended before child routing: ' +
                (wipSuspension.violations.join('; ') || 'unknown capture violation')
        };
    }
    const transition = transitionSplitRequiredParentToDecomposed(options);
    if (wipSuspension.status !== 'STALE' || !isSuccessfulStatusSync(transition)) return transition;
    // A stale capture cannot be restored: retire it through the existing retire path; cleanup removes its files later.
    const stale = `${options.taskId} parent WIP ${wipSuspension.manifest_path} is stale `
        + `(captured at ${wipSuspension.base_commit.slice(0, 12)}, HEAD is now ${wipSuspension.head_commit.slice(0, 12)}) `
        + 'and is not restored; child tasks start from the current HEAD.';
    const retired = retireSplitRequiredWip({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        manifestPath: wipSuspension.manifest_path,
        reason: `Stale after HEAD moved from ${wipSuspension.base_commit} to ${wipSuspension.head_commit}; not restored at decomposition.`
    });
    return {
        ...transition,
        warning: retired.status === 'BLOCKED'
            ? `Warning: ${stale} Retiring it failed (${retired.violations.join('; ')}); `
                + 'retire it with the retire-split-required-wip gate.'
            : `Warning: ${stale} It was retired; the cleanup command removes its files.`
    };
}

function appendWarning(reason: string, warning: string | undefined): string {
    return warning ? `${warning} ${reason}` : reason;
}

function resolveCompletedFullSuiteRepairWipRestoreRoute(options: {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    cliPrefix: string;
    taskEntries: Map<string, TaskQueueEntry>;
    taskEntry: TaskQueueEntry | null;
    fullSuiteArtifactPath?: string;
}): NextStepDecisionRoutePayload | null {
    if (!options.fullSuiteArtifactPath) {
        return null;
    }
    const decomposition = resolveFullSuiteRepairDecompositionState(
        options.repoRoot,
        options.taskId,
        { allowCompletedChildren: true }
    );
    const childTaskIds = decomposition.child_task_ids;
    if (
        !decomposition.ready
        || childTaskIds.some((childTaskId) => {
            const childEntry = options.taskEntries.get(childTaskId);
            return !childEntry || !isTaskQueueDoneStatus(childEntry.status);
        })
    ) {
        return null;
    }
    const evidence = readFullSuiteRepairTaskMaterializationEvidence({
        repoRoot: options.repoRoot,
        reviewsRoot: options.reviewsRoot,
        taskId: options.taskId,
        fullSuiteArtifactPath: options.fullSuiteArtifactPath,
        childTaskId: null,
        childTaskIds
    });
    if (!evidence.materialized || !evidence.wip_manifest_path) {
        return null;
    }
    const fullSuiteArtifactPath = toRepoDisplayPath(options.repoRoot, options.fullSuiteArtifactPath);
    const restoreBindingFlags =
        `--task-id "${options.taskId}" ` +
        `--full-suite-artifact-path "${fullSuiteArtifactPath}"`;
    return {
            status: 'BLOCKED',
            nextGate: 'restore-full-suite-repair-wip',
            title: 'Restore suspended task test repair WIP before resuming parent.',
            reason:
                `All linked task test repair children are DONE (${childTaskIds.join(', ')}) and materialized repair evidence is current. ` +
                'Restore the suspended parent WIP before running parent classify, compile, review, task test validation, completion, or final closeout gates. ' +
                'The restore gate validates manifest paths, artifact hashes, stale base, tracked workspace cleanliness, and untracked target conflicts before applying the parent WIP.',
            commands: [
                buildCommand(
                    'Dry-run task test repair WIP restore',
                    `${options.cliPrefix} gate restore-full-suite-repair-wip ${restoreBindingFlags} --manifest-path "${evidence.wip_manifest_path}" --dry-run --repo-root "."`
                ),
                buildCommand(
                    'Restore task test repair WIP and resume parent',
                    `${options.cliPrefix} gate restore-full-suite-repair-wip ${restoreBindingFlags} --manifest-path "${evidence.wip_manifest_path}" --repo-root "."`
                )
            ],
            missingArtifacts: [],
            finalReport: null
        };
}

export function resolveTaskQueueTerminalDecisionRoute(options: {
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
    finalReportContractReady: boolean;
    finalReportContractBlocker: string | null;
    summaryBlockers: readonly string[];
    filteredMissingArtifacts: NextStepArtifactState[];
    corePresentArtifacts: NextStepArtifactState[];
    fullSuiteArtifactPath?: string;
    reviewCycleContinuationAssessment?: ReviewCycleContinuationAssessment | null;
    effects?: NextStepEffectController;
}): NextStepDecisionRoutePayload | null {
    const effects = options.effects ?? createNextStepEffectPlanner();
    const taskQueueStatus = options.taskEntry?.status || null;
    const splitRequiredStatusInTaskQueue = isTaskQueueSplitRequiredStatus(taskQueueStatus);
    const permanentSplitRequiredLatchEvidence = splitRequiredStatusInTaskQueue
        ? null
        : readSplitRequiredLatchEvidence({
            reviewsRoot: options.reviewsRoot,
            eventsRoot: options.eventsRoot,
            taskId: options.taskId
        });
    const decomposedStatusHasClearedLatchEvidence =
        isTaskQueueDecomposedStatus(taskQueueStatus)
        && permanentSplitRequiredLatchEvidence?.valid === true
        && hasSplitRequiredClearedEvidence({
            eventsRoot: options.eventsRoot,
            taskId: options.taskId,
            latchEvidence: permanentSplitRequiredLatchEvidence
        });
    const doneStatusHasCompletedClearedLatchEvidence =
        isTaskQueueDoneStatus(taskQueueStatus)
        && permanentSplitRequiredLatchEvidence?.valid === true
        && hasCompletedDecomposedParentAfterSplitRequiredClear({
            eventsRoot: options.eventsRoot,
            taskId: options.taskId,
            latchEvidence: permanentSplitRequiredLatchEvidence
        });
    const doneStatusHasGateOwnedDecomposedParentCompletionEvidence =
        isTaskQueueDoneStatus(taskQueueStatus)
        && hasGateOwnedDecomposedParentCompletionEvidence({
            eventsRoot: options.eventsRoot,
            taskId: options.taskId
        });
    const doneStatusHasTerminalDiscardEvidence =
        isTaskQueueDoneStatus(taskQueueStatus)
        && hasTerminalDiscardResetEvidence({
            reviewsRoot: options.reviewsRoot,
            taskId: options.taskId
        });
    const activeStatusHasClearedReviewCycleLatchEvidence =
        isTaskQueueActiveStatus(taskQueueStatus)
        && permanentSplitRequiredLatchEvidence?.valid === true
        && hasReviewCycleContinuationClearedEvidence({
            eventsRoot: options.eventsRoot,
            taskId: options.taskId,
            currentStatus: taskQueueStatus || '',
            latchEvidence: permanentSplitRequiredLatchEvidence
        });

    const resumedFullSuiteRepairLatch =
        (isTaskQueueActiveStatus(taskQueueStatus) || isTaskQueueDoneStatus(taskQueueStatus))
        && permanentSplitRequiredLatchEvidence?.valid === true
        && hasFullSuiteRepairRestoreClearedEvidence({
            eventsRoot: options.eventsRoot, taskId: options.taskId, latchEvidence: permanentSplitRequiredLatchEvidence
        });
    const doneStatusHasAuthorizedTerminalEvidence = doneStatusHasCompletedClearedLatchEvidence
        || doneStatusHasGateOwnedDecomposedParentCompletionEvidence
        || doneStatusHasTerminalDiscardEvidence
        || (isTaskQueueDoneStatus(taskQueueStatus) && resumedFullSuiteRepairLatch
            && hasRestoredParentAcceptanceEvidence(options.repoRoot, options.taskId));

    if (
        !splitRequiredStatusInTaskQueue
        && !decomposedStatusHasClearedLatchEvidence
        && !doneStatusHasAuthorizedTerminalEvidence
        && !activeStatusHasClearedReviewCycleLatchEvidence
        && !resumedFullSuiteRepairLatch
        && permanentSplitRequiredLatchEvidence?.valid
    ) {
        const restoreResult = effects.run({
            kind: 'restore-split-required-parent',
            summary: `Restore ${options.taskId} to SPLIT_REQUIRED from its authenticated permanent latch`,
            input: {
                task_id: options.taskId,
                current_status: taskQueueStatus,
                latch_artifact_sha256: permanentSplitRequiredLatchEvidence.artifact_sha256,
                latch_guard_kind: permanentSplitRequiredLatchEvidence.guard_kind
            },
            preview: () => ({
                outcome: 'updated',
                error_message: null
            } as ReturnType<typeof restoreSplitRequiredParentFromPermanentLatch>),
            execute: () => restoreSplitRequiredParentFromPermanentLatch({
                repoRoot: options.repoRoot,
                eventsRoot: options.eventsRoot,
                taskId: options.taskId,
                latchEvidence: permanentSplitRequiredLatchEvidence
            })
        });

        const childRoute = resolveNextUnfinishedChildRoute(
            options.taskEntries,
            options.taskId,
            new Set<string>(),
            extractExplicitLinkedChildTaskIds
        );
        const hasChildren = hasLinkedChildTasks(options.taskEntries, options.taskId);
        let syncResult: ReturnType<typeof transitionSplitRequiredParentAfterWipSuspension> | null = null;
        if (hasChildren && isSuccessfulStatusSync(restoreResult)) {
            syncResult = effects.run({
                kind: 'transition-split-required-parent-to-decomposed',
                summary: `Suspend ${options.taskId} parent WIP and transition its queue status to DECOMPOSED`,
                input: {
                    task_id: options.taskId,
                    current_status: taskQueueStatus,
                    latch_artifact_sha256: permanentSplitRequiredLatchEvidence.artifact_sha256,
                    linked_child_ids: childRoute ? [childRoute.taskId] : []
                },
                preview: (): DecomposedTransitionResult => ({ outcome: 'updated', error_message: null }),
                execute: () => transitionSplitRequiredParentAfterWipSuspension({
                    repoRoot: options.repoRoot,
                    reviewsRoot: options.reviewsRoot,
                    eventsRoot: options.eventsRoot,
                    taskId: options.taskId,
                    latchEvidence: permanentSplitRequiredLatchEvidence
                })
            });
        }

        const latchRoute = resolvePermanentSplitRequiredLatchRoute({
            taskId: options.taskId,
            cliPrefix: options.cliPrefix,
            restoreResult: {
                outcome: restoreResult.outcome,
                errorMessage: restoreResult.error_message
            },
            hasChildren,
            transitionResult: syncResult
                ? {
                    outcome: syncResult.outcome,
                    errorMessage: syncResult.error_message
                }
                : null,
            childRoute,
            continueChildCommand: buildContinueChildCommand(options.cliPrefix, childRoute),
            materializeChildrenCommand: buildMaterializeLatchChildrenCommand(options.cliPrefix, options.taskId,
                permanentSplitRequiredLatchEvidence)
        });
        return {
            status: latchRoute.status,
            nextGate: latchRoute.nextGate,
            title: latchRoute.title,
            reason: appendWarning(latchRoute.reason, syncResult?.warning),
            commands: latchRoute.commands,
            missingArtifacts: [],
            presentArtifacts: options.corePresentArtifacts,
            finalReport: null
        };
    }

    // A decomposed timeout-repair parent must restore its authenticated suspended WIP
    // before parent acceptance inspects that restore. The restore gate still qualifies
    // every completed child SOURCE, manifest binding and workspace conflict itself.
    if (isTaskQueueDecomposedStatus(taskQueueStatus) && permanentSplitRequiredLatchEvidence?.valid
        && permanentSplitRequiredLatchEvidence.guard_kind === 'full_suite_repair') {
        const repairRestoreRoute = resolveCompletedFullSuiteRepairWipRestoreRoute({
            repoRoot: options.repoRoot,
            reviewsRoot: options.reviewsRoot,
            taskId: options.taskId,
            cliPrefix: options.cliPrefix,
            taskEntries: options.taskEntries,
            taskEntry: options.taskEntry,
            fullSuiteArtifactPath: options.fullSuiteArtifactPath
        });
        if (repairRestoreRoute) return { ...repairRestoreRoute, presentArtifacts: options.corePresentArtifacts };
    }

    const parentAuditRoute = resolveParentAuditNavigation(options);
    if (parentAuditRoute) return { ...parentAuditRoute, presentArtifacts: options.corePresentArtifacts };

    if (splitRequiredStatusInTaskQueue) {
        const latchEvidence = readSplitRequiredLatchEvidence({
            reviewsRoot: options.reviewsRoot,
            eventsRoot: options.eventsRoot,
            taskId: options.taskId
        });
        const childRoute = resolveNextUnfinishedChildRoute(
            options.taskEntries,
            options.taskId,
            new Set<string>(),
            extractExplicitLinkedChildTaskIds
        );
        const hasChildren = hasLinkedChildTasks(options.taskEntries, options.taskId);
        // A single authenticated repair child is executable without claiming a
        // two-child decomposition transition. Keep the repair latch until restore.
        if (options.fullSuiteArtifactPath) {
            const repair = resolveFullSuiteRepairDecompositionState(options.repoRoot, options.taskId,
                { allowCompletedChildren: true, requireChildScopes: true });
            const repairChildTaskId = repair.child_task_ids[0];
            const repairChild = options.taskEntries.get(repairChildTaskId);
            if (repair.ready && repair.child_task_ids.length === 1 && repairChild && !isTaskQueueDoneStatus(repairChild.status)) {
                const evidence = readFullSuiteRepairTaskMaterializationEvidence({
                    repoRoot: options.repoRoot, reviewsRoot: options.reviewsRoot, taskId: options.taskId,
                    fullSuiteArtifactPath: options.fullSuiteArtifactPath, childTaskId: null, childTaskIds: repair.child_task_ids
                });
                if (latchEvidence.valid && evidence.materialized) {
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
            }
        }
        if (!hasChildren) {
            const continuationClearance = assessReviewCycleContinuationSplitLatchClearance({
                eventsRoot: options.eventsRoot,
                taskId: options.taskId,
                latchEvidence,
                continuationAssessment: options.reviewCycleContinuationAssessment || null
            });
            if (continuationClearance.valid && continuationClearance.resume_status) {
                const continuationTransition = effects.run({
                    kind: 'clear-review-cycle-split-latch',
                    summary: `Clear ${options.taskId} review-cycle latch through its authenticated continuation`,
                    input: {
                        task_id: options.taskId,
                        current_status: taskQueueStatus,
                        resume_status: continuationClearance.resume_status,
                        latch_artifact_sha256: latchEvidence.artifact_sha256,
                        continuation_artifact_sha256:
                            options.reviewCycleContinuationAssessment?.artifact_sha256 || null
                    },
                    preview: () => ({
                        outcome: 'updated',
                        error_message: null
                    } as ReturnType<typeof transitionSplitRequiredParentToReviewCycleContinuation>),
                    execute: () => transitionSplitRequiredParentToReviewCycleContinuation({
                        repoRoot: options.repoRoot,
                        eventsRoot: options.eventsRoot,
                        taskId: options.taskId,
                        resumeStatus: continuationClearance.resume_status!,
                        latchEvidence,
                        continuationAssessment: options.reviewCycleContinuationAssessment!
                    })
                });
                if (
                    continuationTransition.outcome === 'updated'
                    || continuationTransition.outcome === 'already_synced'
                ) {
                    return null;
                }
                return {
                    status: 'BLOCKED',
                    nextGate: 'split-required-latch',
                    title: 'Review-cycle continuation could not clear the split-required latch.',
                    reason:
                        `${continuationClearance.reason}, but TASK.md status recovery failed with outcome ` +
                        `${continuationTransition.outcome}. ${continuationTransition.error_message || ''}`.trim(),
                    commands: [],
                    missingArtifacts: [],
                    presentArtifacts: options.corePresentArtifacts,
                    finalReport: null
                };
            }
        }
        if (!childRoute) {
            const repairRestoreRoute = resolveCompletedFullSuiteRepairWipRestoreRoute({
                repoRoot: options.repoRoot,
                reviewsRoot: options.reviewsRoot,
                taskId: options.taskId,
                cliPrefix: options.cliPrefix,
                taskEntries: options.taskEntries,
                taskEntry: options.taskEntry,
                fullSuiteArtifactPath: options.fullSuiteArtifactPath
            });
            if (repairRestoreRoute) {
                return {
                    ...repairRestoreRoute,
                    presentArtifacts: options.corePresentArtifacts
                };
            }
        }
        const syncResult = latchEvidence.valid && hasChildren
            ? effects.run({
                kind: 'transition-split-required-parent-to-decomposed',
                summary: `Suspend ${options.taskId} parent WIP and transition its queue status to DECOMPOSED`,
                input: {
                    task_id: options.taskId,
                    current_status: taskQueueStatus,
                    latch_artifact_sha256: latchEvidence.artifact_sha256,
                    linked_child_ids: childRoute ? [childRoute.taskId] : []
                },
                preview: (): DecomposedTransitionResult => ({ outcome: 'updated', error_message: null }),
                execute: () => transitionSplitRequiredParentAfterWipSuspension({
                    repoRoot: options.repoRoot,
                    reviewsRoot: options.reviewsRoot,
                    eventsRoot: options.eventsRoot,
                    taskId: options.taskId,
                    latchEvidence
                })
            })
            : null;
        const splitRoute = resolveSplitRequiredTaskQueueRoute({
            taskId: options.taskId,
            cliPrefix: options.cliPrefix,
            latchValid: latchEvidence.valid,
            latchInvalidReason: latchEvidence.reason,
            hasChildren,
            transitionResult: syncResult
                ? {
                    outcome: syncResult.outcome,
                    errorMessage: syncResult.error_message
                }
                : null,
            childRoute,
            continueChildCommand: buildContinueChildCommand(options.cliPrefix, childRoute),
            materializeChildrenCommand: buildMaterializeLatchChildrenCommand(options.cliPrefix, options.taskId, latchEvidence)
        });
        return {
            status: splitRoute.status,
            nextGate: splitRoute.nextGate,
            title: splitRoute.title,
            reason: appendWarning(splitRoute.reason, syncResult?.warning),
            commands: splitRoute.commands,
            missingArtifacts: [],
            presentArtifacts: options.corePresentArtifacts,
            finalReport: null
        };
    }

    if ((doneStatusHasCompletedClearedLatchEvidence || doneStatusHasGateOwnedDecomposedParentCompletionEvidence)
        && !doneStatusHasTerminalDiscardEvidence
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

    if (
        isTaskQueueDoneStatus(taskQueueStatus)
        && options.completionGatePassed
        && options.latestCompletionCurrent
    ) {
        return null;
    }

    if (isTaskQueueDoneStatus(taskQueueStatus) && options.allowAuditedNoOpRecovery === true) {
        return null;
    }

    if (isTaskQueueDoneStatus(taskQueueStatus)) {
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
            allowAuthorizedTerminalEvidence: doneStatusHasAuthorizedTerminalEvidence,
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

    // A parent never keeps its own work, so a TODO row with linked children becomes DECOMPOSED before any child runs.
    // A current strict split decision keeps its own checked transition in strict-decomposition routing.
    if (!options.completionGatePassed && isTodoParentWithChildTasks(options.taskEntries, options.taskId)
        && !hasAuthenticatedStrictSplitDecision(options.repoRoot, options.taskId)) {
        effects.run({
            kind: 'transition-linked-parent-to-decomposed',
            summary: `Transition ${options.taskId} to DECOMPOSED before its child tasks run`,
            input: { task_id: options.taskId, current_status: taskQueueStatus, notes: options.taskEntry?.notes ?? null },
            preview: () => true,
            // TASK.md and the parent timeline are published after the read snapshot; navigation then reruns on DECOMPOSED.
            executeAfterReadBarrier: true,
            execute: () => {
                const syncResult = transitionLinkedTodoParentToDecomposed({
                    repoRoot: options.repoRoot,
                    eventsRoot: options.eventsRoot,
                    taskId: options.taskId
                });
                if (syncResult.outcome !== 'updated' && syncResult.outcome !== 'already_synced') {
                    throw new Error(`Task ${options.taskId} links child tasks, but its DECOMPOSED status write failed `
                        + `(${syncResult.outcome}${syncResult.error_message ? `: ${syncResult.error_message}` : ''}). `
                        + 'Do not hand-edit TASK.md status cells; repair the task queue and rerun next-step.');
                }
                // Children that are all DONE already: the same publication closes the parent chain, as the last
                // child's completion would have. A refused close (write-time revalidation, parent acceptance) keeps
                // the parent DECOMPOSED, and the navigator then reports it as before.
                const completion = resolveDecomposedParentCompletionState(
                    readTaskQueueEntries(options.repoRoot), options.taskId, new Set<string>(), extractExplicitLinkedChildTaskIds);
                if (completion.hasLinkedChildren && completion.complete) {
                    transitionDecomposedParentsToDone({
                        repoRoot: options.repoRoot,
                        eventsRoot: options.eventsRoot,
                        rootTaskId: options.taskId,
                        taskIds: [...new Set([...completion.completedDecomposedTaskIds, options.taskId])]
                    });
                }
                return true;
            }
        });
        const childRoute = resolveDecomposedChildBeforeStart(
            new Map(options.taskEntries).set(options.taskId, { ...options.taskEntry!, status: 'DECOMPOSED' }), options.taskId);
        return {
            status: 'DECOMPOSED',
            nextGate: childRoute ? 'child-task' : null,
            title: `Mark ${options.taskId} DECOMPOSED before its child tasks run.`,
            reason: `Task ${options.taskId} links child tasks, so it has no own remaining work: any such work belongs in its last child task.`,
            commands: childRoute ? [buildContinueChildCommand(options.cliPrefix, childRoute)!] : [],
            missingArtifacts: [],
            presentArtifacts: options.corePresentArtifacts,
            finalReport: null
        };
    }

    if (!options.completionGatePassed && isDecomposedParentTask(options.taskEntry)) {
        const parentHasLinkedChildren = hasExplicitLinkedChildTasks(options.taskEntries, options.taskId);
        const strictDecompositionWip = parentHasLinkedChildren ? {
            status: 'NOT_REQUIRED', manifest_path: null, manifest_sha256: null,
            tracked_files: [], untracked_files: [], violations: []
        } as ReturnType<typeof suspendStrictDecompositionWipIfRequired> : effects.run({
            kind: 'suspend-strict-decomposition-wip',
            summary: `Capture and suspend ${options.taskId} strict-decomposition parent WIP`,
            input: {
                task_id: options.taskId,
                current_status: taskQueueStatus
            },
            preview: () => ({
                status: 'CAPTURED',
                manifest_path: '<planned>',
                manifest_sha256: null,
                tracked_files: [],
                untracked_files: [],
                violations: []
            } as ReturnType<typeof suspendStrictDecompositionWipIfRequired>),
            execute: () => suspendStrictDecompositionWipIfRequired({
                repoRoot: options.repoRoot,
                taskId: options.taskId
            })
        });
        if (strictDecompositionWip.status === 'BLOCKED') {
            return {
                status: 'BLOCKED',
                nextGate: 'strict-decomposition-wip-capture',
                title: 'Suspend legacy strict-decomposition parent WIP before child execution.',
                reason:
                    'TASK.md already marks this strict split parent as decomposed, but its implemented parent scope is still present in the worktree and could not be captured safely. ' +
                    `Capture violations: ${strictDecompositionWip.violations.map(formatNextStepInlineValue).join(', ') || 'unknown'}. ` +
                    'Do not enter a child task until the parent WIP is suspended; repair the reported scope or repository condition and rerun next-step.',
                commands: [],
                missingArtifacts: strictDecompositionWip.manifest_path
                    ? []
                    : [{ key: 'strict-decomposition-wip', path: '<not-created>', exists: false }],
                presentArtifacts: options.corePresentArtifacts,
                finalReport: null
            };
        }
        const completionState = isTaskQueueDecomposedStatus(taskQueueStatus)
            ? resolveDecomposedParentCompletionState(
                options.taskEntries,
                options.taskId,
                new Set<string>(),
                extractExplicitLinkedChildTaskIds
            )
            : null;
        const childRoute = resolveDecomposedChildBeforeStart(options.taskEntries, options.taskId, completionState);
        const decomposedReason = isTaskQueueDecomposedStatus(taskQueueStatus)
            ? 'Task queue marks this parent as DECOMPOSED.'
            : 'Task queue marks this parent as a legacy BLOCKED split umbrella.';
        const decomposedProvenanceReason = describeDecomposedTaskProvenance(options.taskEntry?.notes || null);
        const tasksToComplete = completionState?.hasLinkedChildren && completionState.complete
            ? [...new Set([...completionState.completedDecomposedTaskIds, options.taskId])]
            : [];
        const syncResult = tasksToComplete.length > 0
            ? effects.run({
                kind: 'complete-decomposed-parents',
                summary: `Mark completed decomposed task chain for ${options.taskId} as DONE`,
                input: {
                    root_task_id: options.taskId,
                    task_ids: tasksToComplete
                },
                preview: () => ({
                    outcome: 'updated',
                    error_message: null,
                    task_ids: tasksToComplete
                } as ReturnType<typeof transitionDecomposedParentsToDone>),
                // TASK.md and the parent timelines are published after the read snapshot; navigation then reruns.
                executeAfterReadBarrier: true,
                execute: () => {
                    const result = transitionDecomposedParentsToDone({
                        repoRoot: options.repoRoot,
                        eventsRoot: options.eventsRoot,
                        rootTaskId: options.taskId,
                        taskIds: tasksToComplete
                    });
                    if (result.outcome !== 'updated' && result.outcome !== 'already_synced') {
                        throw new Error(`Every explicit child task under ${options.taskId} appeared DONE, but the decomposed `
                            + `parent task set could not be marked DONE after write-time revalidation (${result.outcome}`
                            + `${result.error_message ? `: ${result.error_message}` : ''}). Do not hand-edit TASK.md status `
                            + 'cells; repair the task queue or rerun next-step after resolving the sync failure.');
                    }
                    return result;
                }
            })
            : null;
        const decomposedRoute = resolveDecomposedParentTerminalRoute({
            taskId: options.taskId,
            decomposedReason: `${decomposedReason} ${decomposedProvenanceReason}`,
            childRoute,
            continueChildCommand: buildContinueChildCommand(options.cliPrefix, childRoute),
            hasLinkedChildren: completionState?.hasLinkedChildren || false,
            missingChildTaskIds: completionState?.missingChildTaskIds || [],
            complete: completionState?.complete || false,
            auditCommand: buildCommand(
                'Inspect native aggregate acceptance',
                `${options.cliPrefix} gate task-audit-summary --task-id "${options.taskId}" --as-json --repo-root "."`
            ),
            statusSyncResult: syncResult
                ? {
                    outcome: syncResult.outcome,
                    errorMessage: syncResult.error_message,
                    taskIds: syncResult.task_ids
                }
                : null
        });
        return {
            status: decomposedRoute.status,
            nextGate: decomposedRoute.nextGate,
            title: decomposedRoute.title,
            reason: decomposedRoute.reason,
            commands: decomposedRoute.commands,
            missingArtifacts: [],
            presentArtifacts: options.corePresentArtifacts,
            finalReport: null
        };
    }

    return null;
}
