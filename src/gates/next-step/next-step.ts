import { measureNextStepPhase, withNextStepMeasurement } from '../../core/next-step-measurement';
import type { EffectiveReviewExecutionPolicyMode } from '../../core/review-execution-policy';
import type { TaskQueueStatusContract } from '../../core/task-queue-status-contract';
import type { TaskValidationDeclaration } from '../../core/task-validation-plan';
import type { PreparedReviewerLaunch } from '../review/reviewer-launch-handoff';
import type { FullSuiteValidationPlacement } from '../../core/workflow-config';
import type { ReviewTrustSummary } from '../review/review-trust-summary';
import type { KnownNonBlockingSignal } from '../shared/known-nonblocking-signals';
import type { TaskAuditSummaryResult } from '../task-audit/task-audit-summary';
import type { TaskModeMarkdownWorkingPlanMetadata } from '../task-mode/task-mode';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { parseNextStepCliOptions, type NextStepCliOptions } from './next-step-cli-options';
import type { NextStepFinalReportSummary } from './next-step-closeout-status-readers';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import { buildCommand, toRepoDisplayPath } from './next-step-command-formatters';
import { createNextStepDecisionRouteCoordinator } from './next-step-decision-engine';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepProjectMemorySummary } from './next-step-doc-closeout-readiness';
import {
    assertNextStepEffectExecutionComplete,
    assertNextStepEffectPlanHash,
    createNextStepEffectExecutor,
    createNextStepEffectPlanner,
    type NextStepEffectController,
    type NextStepEffectPlan
} from './next-step-effects';
import { inspectInReadSnapshots, resolveInReadSnapshots, type RejectedObservation } from './next-step-invocation';
import { buildCompletionGateArguments, buildCompletionGateCommand } from './next-step-lifecycle-command-builders';
import { readNavigationState } from './next-step-navigation-state';
import { buildObservationRefusal } from './next-step-observation-refusal';
import { resolveLostStartupEvidenceRoute, resolveOfferedRoute } from './next-step-offered-route';
import type { NextStepOptionalSkillSelectionSummary } from './next-step-optional-skill-selection';
import type { NextStepInvalidationImpactSummary } from './next-step-output-rendering';
import type { NextStepRouteDecision } from './next-step-progress-invariant';
import type { NextStepQualityChecklistSummary } from './next-step-quality-checklist-readiness';
import type { NextStepOptions, NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import { resolvePlannedEffectRoute } from './next-step-review-context-recovery';
import type { NextStepReviewCycleBlock } from './next-step-review-cycle-guard';
import { buildEvidenceOnlyRestartCommand } from './next-step-review-evidence-only-restart';
import type { NextStepReviewerLaneRequest } from './next-step-review-launch-planner';
import type { ReviewExecutionPolicySource } from './next-step-review-policy';
import { buildTaskCoherentRestartCommand } from './next-step-scope-restart-commands';
import { buildStartupDiagnosticCommands } from './next-step-startup-diagnostics';
import type { NextStepProfileSummary } from './next-step-startup-entry';
import { resolveTaskAdmissionRoute } from './next-step-task-admission';
import { resolveRequiredTaskValidationStep, resolveTaskCloseoutRoute, resolveTaskCyclePhases } from './next-step-task-cycle-phases';
import { resolveTaskScopePhases, type PhaseStep } from './next-step-task-scope-phases';
import type { NextStepTaskStartGuidanceSummary } from './next-step-task-start-guidance';

export { formatNextStepText } from './next-step-command-formatters';
export {
    createNextStepDecisionRouteCoordinator,
    resolveNextStepGuardDecisionWithWorkflowConfigBoundary
} from './next-step-decision-engine';
export { buildFocusedRecoveryCoverageContractSha256 } from './next-step-failed-review-recovery';
export { buildReviewReuseCandidatesForDiagnostics, getStaleArtifactClasses } from './next-step-output-rendering';
export type { NextStepQualityChecklistSummary } from './next-step-quality-checklist-readiness';

/** The status of an answer: READY means the agent goes on, WAITING_FOR_OPERATOR means it asks the stated question first. */
export type NextStepStatus = 'READY' | 'WAITING_FOR_OPERATOR' | 'DONE' | 'DECOMPOSED' | 'SPLIT_REQUIRED';

/**
 * The status a route builder gives its step. BLOCKED only means that the task still needs this step; the output builder
 * decides from the whole route who takes it, so BLOCKED never reaches an answer.
 */
export type NextStepRouteStatus = 'BLOCKED' | Exclude<NextStepStatus, 'WAITING_FOR_OPERATOR'>;

interface NextStepPresentationOptions extends NextStepOptions {
    onCloseoutCandidate?: () => void;
    reviewerLaneRequest?: NextStepReviewerLaneRequest;
}

export interface NextStepCommand {
    label: string;
    command: string;
    test_plan_declaration?: TaskValidationDeclaration;
    /** Set on the one start command of a prepared launch: the text output prints it instead of the full reason. */
    reviewer_launch?: PreparedReviewerLaunch;
    /** Selected tests that need a mapping when the chosen command does not name them. */
    test_plan_targets?: string[];
}

export interface NextStepArtifactState {
    key: string;
    path: string;
    exists: boolean;
}

export type NextStepFullSuiteSummary = {
    note: string;
    recommended_timeout_seconds?: number | null;
    timeout_forecast_note?: string | null;
    performance_guidance_note?: string | null;
} & ({
    enabled: boolean;
    command: string;
    placement: FullSuiteValidationPlacement;
    config_path: string;
    config_source: 'effective_workflow_config' | 'task_test_selection' | 'project_command_reference';
} | {
    enabled: null;
    command: null;
    placement: null;
    config_path: null;
    config_source: 'unavailable_workflow_config';
});

export interface NextStepReviewSummary {
    required_reviews: string[];
    review_execution_policy_mode: EffectiveReviewExecutionPolicyMode;
    review_execution_policy_source: ReviewExecutionPolicySource;
    review_finding_policy_id: string;
    review_finding_policy_source: string;
    review_finding_policy_actions: {
        critical: string;
        high: string;
        medium: string;
        low: string;
        residual_risk: string;
        fix_all_on_blocking?: boolean;
        try_follow_up_delta?: boolean;
    };
    launchable_review_types: string[];
    blocked_review_lanes: NextStepBlockedReviewLane[];
    failed_review_type: string | null;
    next_review_type: string | null;
    blocked_review_dependencies: string[];
    ordinary_doc_review_skips: { path: string; pattern: string }[];
    trust: ReviewTrustSummary | null;
    trust_note: string | null;
}

export interface NextStepBlockedReviewLane {
    review_type: string;
    blocked_by: string[];
    reason: string;
}

export type { NextStepFinalReportSummary } from './next-step-closeout-status-readers';
export type { NextStepProjectMemorySummary } from './next-step-doc-closeout-readiness';
export type { NextStepProfileSummary } from './next-step-startup-entry';
export type { NextStepInvalidationImpactSummary } from './next-step-output-rendering';
export type { NextStepOptionalSkillSelectionSummary } from './next-step-optional-skill-selection';

export type {
    NextStepReviewCycleAutoSplitPrompt,
    NextStepReviewCycleBlock,
    NextStepReviewCycleLatestFailedReview
} from './next-step-review-cycle-guard';

export interface NextStepResult {
    schema_version: 1;
    task_id: string;
    generated_utc: string;
    navigator_command: string;
    status: NextStepStatus;
    next_gate: string | null;
    /** Only a discarded retained inspection can request a fresh invocation automatically. */
    retryable?: true;
    title: string;
    reason: string;
    commands: NextStepCommand[];
    missing_artifacts: NextStepArtifactState[];
    present_artifacts: NextStepArtifactState[];
    full_suite_validation: NextStepFullSuiteSummary;
    project_memory: NextStepProjectMemorySummary | null;
    review: NextStepReviewSummary;
    task_queue_status_contract: TaskQueueStatusContract;
    audit_status: TaskAuditSummaryResult['status'];
    profile: NextStepProfileSummary | null;
    markdown_working_plan: TaskModeMarkdownWorkingPlanMetadata | null;
    optional_skill_selection: NextStepOptionalSkillSelectionSummary | null;
    task_start_guidance: NextStepTaskStartGuidanceSummary | null;
    quality_checklist: NextStepQualityChecklistSummary | null;
    warnings: string[];
    invalidation_impact: NextStepInvalidationImpactSummary | null;
    known_non_blocking_signals: KnownNonBlockingSignal[];
    review_cycle_block: NextStepReviewCycleBlock | null;
    final_report: NextStepFinalReportSummary | null;
    /** Present only when the producing route marked an operator decision its gate name does not imply. */
    route_decision?: NextStepRouteDecision;
}

function buildEntryRefusalRoute(reason: string, draft: boolean): NextStepDecisionRoutePayload {
    return { status: 'BLOCKED', nextGate: draft ? null : 'agent-init',
        decision: draft ? 'operator' : null,
        title: draft ? 'Wait for the operator to promote the draft.' : 'Complete workspace initialization before task entry.',
        reason, commands: [] };
}

function buildGroupedCompletionResumeRoute(
    { repoRoot, cliPrefix, taskId, taskModePath, rulePackCommandPath }: NextStepResolutionContext,
    completedPreflightPath: string
): NextStepDecisionRoutePayload {
    const preflightPath = toRepoDisplayPath(repoRoot, completedPreflightPath);
    return {
        status: 'BLOCKED', nextGate: 'completion-gate', title: 'Resume grouped completion validation.',
        reason: 'The grouped completion PASS was recorded before its prepublication audit finished.',
        // Garda's own grouped-completion marker decides this resume: the same completion, bound to its preflight.
        commands: [attachNextStepCommandExecution(buildCommand('Resume grouped completion',
            buildCompletionGateCommand(repoRoot, cliPrefix, taskId, preflightPath, taskModePath, rulePackCommandPath)),
        'mechanical', { operation_id: 'completion-gate', arguments: {
            ...buildCompletionGateArguments(repoRoot, taskId, preflightPath, taskModePath, rulePackCommandPath)
        } })]
    };
}

/** A corrupt or lost report-correction package: no review restart supersedes it, whatever else the lane proves. */
function resolveUnusableCorrectionPackageRoute(
    context: NextStepResolutionContext,
    state: ReviewArtifactState
): NextStepDecisionRoutePayload | null {
    // Only a package whose current bytes no authenticated correction event records needs a reset: a review
    // restart cannot supersede it. A recorded package whose bound evidence drifted takes the restart route.
    if (state.failureKind === 'review-correction-full-review-required'
        && state.reviewOutputCorrectionArtifactPath && !state.reviewOutputCorrectionState
        && state.reviewOutputCorrectionPackageRecorded !== true) {
        return {
            status: 'BLOCKED', nextGate: 'task-reset',
            decision: 'operator',
            title: 'Ask the operator to reset the task after corrupt review-output correction evidence.',
            reason: `The review-output correction package is corrupt or unauthenticated: ${state.reviewOutputCorrectionArtifactPath}. `
                + 'Preserve the rejected output, correction package and diagnostics for audit. Ask the operator to enable and perform audited task-reset, '
                + 'then enter the task again for fresh ordered reviews. A review-only or coherent restart cannot recover this corrupt package; do not reconstruct it.',
            commands: []
        };
    }
    if (state.failureKind === 'review-correction-full-review-required' && !state.reviewOutputCorrectionArtifactPath) {
        // A review-only restart cannot supersede a rejection whose authenticated correction package is lost.
        // A fresh coherent boundary creates ordered contexts without reconstructing that missing authority.
        return {
            status: 'BLOCKED', nextGate: 'restart-coherent-cycle',
            title: `Restart ordered reviews after losing the '${state.reviewType}' correction package.`,
            reason: `${state.failureReason || 'The authenticated review-output correction package is missing.'} `
                + 'Preserve the rejected output and diagnostics. Run restart-coherent-cycle for fresh ordered reviews; '
                + 'do not reconstruct the missing correction package or repeat a review-only restart against the same rejected context.',
            commands: [buildCommand('Restart coherent cycle', buildTaskCoherentRestartCommand(context))]
        };
    }
    return null;
}

/** Repeats only the upstream review whose lost evidence the dependency gate would refuse again. */
function buildUpstreamEvidenceRestartRoute(
    context: NextStepResolutionContext,
    taskIntent: string,
    { upstreamReviewType, refusal }: { upstreamReviewType: string; refusal: string }
): NextStepDecisionRoutePayload {
    return { status: 'BLOCKED', nextGate: 'restart-review-cycle',
        title: `Recover lost '${upstreamReviewType}' reviewer evidence.`,
        reason: `${refusal} The upstream gate still refuses these inputs. Repeat only '${upstreamReviewType}'.`,
        commands: [buildEvidenceOnlyRestartCommand(context, 'Recover upstream review evidence', taskIntent, upstreamReviewType)] };
}

/** Repeats only the review whose current recorded result lost its evidence. */
function buildLostReviewEvidenceRestartRoute(
    context: NextStepResolutionContext,
    taskIntent: string,
    reviewType: string
): NextStepDecisionRoutePayload {
    return {
        status: 'BLOCKED',
        nextGate: 'restart-review-cycle',
        title: `Recover lost '${reviewType}' review history evidence.`,
        reason: `The current recorded '${reviewType}' result lost its review report, receipt or validation evidence, or stands on an earlier result that did. `
            + `It counts toward the review-cycle guard from its signed verdict, and only the '${reviewType}' review `
            + 'whose evidence was lost repeats. Do not reconstruct the snapshot by hand.',
        commands: [buildEvidenceOnlyRestartCommand(context, 'Recover lost review evidence', taskIntent, reviewType)]
    };
}

/** The way out of a review stage that already passed: a fresh ordered cycle instead of the refused review-phase gate. */
function buildClosedReviewCycleRoute(
    context: NextStepResolutionContext,
    taskIntent: string,
    route: NextStepDecisionRoutePayload,
    closingEvent: string
): NextStepDecisionRoutePayload {
    return {
        status: 'BLOCKED',
        nextGate: 'restart-coherent-cycle',
        title: 'Restart the coherent cycle: the review stage already passed.',
        reason: `The task timeline already contains ${closingEvent}, so '${route.nextGate}' `
            + 'would refuse to append late review-phase evidence. '
            + `It was needed because: ${route.reason} `
            + 'Run restart-coherent-cycle to start a fresh ordered cycle; the required reviews then run again from current evidence.',
        commands: [buildCommand('Restart coherent cycle', buildTaskCoherentRestartCommand(context, { taskIntent }))]
    };
}

function buildObservationRetryRoute(error: Error, kind: RejectedObservation['kind'], command: string): NextStepDecisionRoutePayload {
    return {
        status: 'BLOCKED', nextGate: 'git-observation',
        title: kind === 'git' ? 'Retry the Git observation before continuing.' : 'Retry the workspace observation before continuing.',
        reason: `${error.message} Workspace authority and planned effects were not accepted. `
            + (kind === 'git' ? 'Resolve the reported Git problem or wait for repository inputs to stabilize, then retry next-step.'
                : 'Wait for repository inputs to stabilize, then retry next-step with a fresh inspection.'),
        commands: [buildCommand('Retry next-step', command)]
    };
}

/** Reads what the task and its cycle have recorded, then answers with the first phase that names a step. */
export function resolveNextStepDecisionRoute(
    context: NextStepResolutionContext,
    effects: NextStepEffectController = createNextStepEffectPlanner(),
    onCloseoutCandidate?: () => void,
    workspaceRequest?: WorkspaceSnapshotRequest,
    reviewerLaneRequest?: NextStepReviewerLaneRequest
): NextStepResult {
    return measureNextStepPhase('decision', () => {
    const state = readNavigationState(context, effects, workspaceRequest, onCloseoutCandidate);
    if ('unavailable' in state) return state.unavailable;
    const { navigatorCommand, task, contextRecovery, results, warnings } = state;
    const { restartTaskIntent } = task;
    const { reviews } = state.cycle;
    // Admission judges the entry artifact, a pending scope restart included, so a restorable one comes back first.
    const admissionRoute = (state.taskModeRestoreScheduled ? null : resolveTaskAdmissionRoute(context, task, state.audit.summary, {
        readGroupedEntryBlock: state.readGroupedEntryBlock, buildEntryRefusalRoute
    })) ?? resolvePlannedEffectRoute(context, effects, contextRecovery, navigatorCommand);
    if (admissionRoute) return results.fromRoute(admissionRoute);

    const select = createNextStepDecisionRouteCoordinator(Object.freeze({
        source: 'authenticated-resolution-context' as const,
        taskId: context.taskId,
        taskModePath: toRepoDisplayPath(context.repoRoot, context.taskModePath),
        preflightSha256: context.preflightSha256
    }));
    const diagnostics = buildStartupDiagnosticCommands(context);
    const answer = ({ route, overrides }: PhaseStep) =>
        results.fromDecision(resolveOfferedRoute(context, route, {
            reviews, recordedContextSha256: contextRecovery.recordedSha256, taskIntent: restartTaskIntent, diagnostics,
            buildClosedReviewCycleRoute: (closed, event) => buildClosedReviewCycleRoute(context, restartTaskIntent, closed, event)
        }), overrides);

    const scoped = resolveTaskScopePhases(context, effects, select, state, {
        diagnostics, buildGroupedCompletionResumeRoute: preflightPath => buildGroupedCompletionResumeRoute(context, preflightPath)
    });
    warnings.push(...scoped.warnings);
    if (scoped.route) return answer(scoped);

    const cycled = resolveTaskCyclePhases(context, effects, select, state, scoped.accepted, {
        reviewerLaneRequest,
        buildLostReviewEvidenceRoute: reviewType => buildLostReviewEvidenceRestartRoute(context, restartTaskIntent, reviewType),
        recoveryRoutes: {
            buildUpstreamEvidenceRestartRoute: refusal => buildUpstreamEvidenceRestartRoute(context, restartTaskIntent, refusal),
            resolveUnusableCorrectionPackageRoute: lane => resolveUnusableCorrectionPackageRoute(context, lane)
        }
    });
    warnings.push(...cycled.warnings);
    if (cycled.route) return answer(cycled);

    const closeoutRoute = resolveLostStartupEvidenceRoute(context, resolveTaskCloseoutRoute(context, select, state, {
        taskTests: cycled.taskTests,
        acceptedDocsOnlyDeltaFiles: scoped.accepted.entered.scope.workspace.acceptedDocsOnlyDeltaFiles || []
    }), diagnostics, restartTaskIntent);
    const requiredValidation = closeoutRoute.nextGate === 'completion-gate' ? resolveRequiredTaskValidationStep(context, state) : null;
    return requiredValidation ? answer(requiredValidation) : results.fromRoute(closeoutRoute);

    });
}

function createEffectResolver(options: NextStepPresentationOptions, effects: NextStepEffectController) {
    return (context: NextStepResolutionContext, workspaceRequest: WorkspaceSnapshotRequest): NextStepResult =>
        resolveNextStepDecisionRoute(context, effects, options.onCloseoutCandidate, workspaceRequest, options.reviewerLaneRequest);
}

function inspectNextStepEffects(options: NextStepPresentationOptions): {
    result: NextStepResult;
    plan: NextStepEffectPlan | null;
    refused: boolean;
} {
    // A competing publication can invalidate a read. Discard its entire plan and all its snapshots.
    // Never replay executeNextStepEffects or a command that may already have written something.
    for (let attempt = 0; ; attempt++) {
        try {
            return planNextStepEffects(options);
        } catch (error) {
            if (attempt || !(error instanceof Error)
                || (error.message !== 'Review artifact read snapshot was invalidated by a concurrent review publication.'
                    && !error.message.startsWith('Task timeline snapshot changed while reading: ')
                    && !error.message.startsWith('Task timeline snapshot is unavailable: '))) throw error;
        }
    }
}

function planNextStepEffects(options: NextStepPresentationOptions) {
    const effects = createNextStepEffectPlanner();
    const inspected = inspectInReadSnapshots(options, createEffectResolver(options, effects));
    return 'rejected' in inspected
        ? { result: buildObservationRefusal(options, inspected.rejected, buildObservationRetryRoute), plan: null, refused: true }
        : { result: inspected.result, plan: effects.pendingPlan(), refused: false };
}

export function resolveNextStep(options: NextStepPresentationOptions): NextStepResult {
    return withNextStepMeasurement(() => {
    return inspectNextStepEffects(options).result;

    });
}

export function executeNextStepEffects(
    options: NextStepPresentationOptions,
    expectedPlanSha256: string
): NextStepResult {
    const inspected = inspectNextStepEffects(options);
    if (inspected.refused) return inspected.result;
    assertNextStepEffectPlanHash(inspected.plan, expectedPlanSha256);
    const deferred: Array<() => unknown> = [];
    const effects = createNextStepEffectExecutor(inspected.plan, deferred);
    const result = resolveInReadSnapshots(options, createEffectResolver(options, effects));
    assertNextStepEffectExecutionComplete(effects, inspected.plan);
    for (const publish of deferred) publish();
    return deferred.length ? resolveNextStep(options) : result;
}

export function resolveNextStepFromCliOptions(
    options: NextStepCliOptions & { executeEffects?: unknown; effectPlanSha256?: unknown },
    onCloseoutCandidate?: () => void
): NextStepResult {
    const nextStepOptions = { ...parseNextStepCliOptions(options), onCloseoutCandidate };
    const executeEffects = options.executeEffects === true;
    const effectPlanSha256 = String(options.effectPlanSha256 || '').trim();
    if (executeEffects) {
        return executeNextStepEffects(nextStepOptions, effectPlanSha256);
    }
    if (effectPlanSha256) {
        throw new Error('--effect-plan-sha256 requires --execute-effects.');
    }
    return resolveNextStep(nextStepOptions);
}
