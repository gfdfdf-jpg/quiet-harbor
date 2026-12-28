import type { ClassifiedScope } from './next-step-classified-scope-phase';
import { createPreflightRefresh } from './next-step-current-scope';
import type { CycleGuardOutcome } from './next-step-cycle-guard-phase';
import type { createNextStepDecisionRouteCoordinator } from './next-step-decision-engine';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NavigatedCycle } from './next-step-navigated-cycle';
import type { NavigatedTask } from './next-step-navigated-task';
import { isGatePassed, type NavigationAudit } from './next-step-navigation-audit';
import { isZeroDiffAuditPolicyCurrent } from './next-step-preflight-scope';
import type { PreflightWorkspaceReadiness } from './next-step-preflight-workspace-readiness';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import {
    readTaskTestState,
    resolveReviewBoundaryRoute,
    resolveTaskTestBaselineRoute,
    type TaskTestState
} from './next-step-task-test-routing';
import { resolveRetainedRedReviewRoute } from './next-step-test-first-routing';
import {
    createAuditedNoOpReader,
    resolveValidationPhaseRoute,
    resolveZeroDiffPolicyNoOpRoute
} from './next-step-validation-phase';
import { isChangedAfterReviewGate } from './next-step-scope-restart-commands';
import { getCurrentRefreshCommandChangedFiles } from './next-step-workspace-scope';

interface ValidationCheckpointInputs {
    task: NavigatedTask;
    audit: NavigationAudit;
    cycle: NavigatedCycle;
    /** The comparison before any failed review extends the scope. */
    workspace: PreflightWorkspaceReadiness;
    guards: Pick<CycleGuardOutcome, 'fixNow' | 'returnedSibling'>;
    auditedNoOp: { command: string; rebindRoute: NextStepDecisionRoutePayload | null };
    navigatorCommand: string;
    classified: Pick<ClassifiedScope, 'taskScope' | 'compilePassBeforePreflight' | 'refreshTask' | 'refreshWorkspace'>;
}

type ValidationCheckpointOutcome = {
    warnings: string[];
    /** The failed review whose fix the route asks for. */
    fixNowReviewType: string | null;
} & ({ route: NextStepDecisionRoutePayload } | { route: null; taskTests: TaskTestState });

/** Routes what must pass between the cycle guards and the first review, and returns the task test state when nothing is left to do. */
export function resolveValidationCheckpoints(
    context: NextStepResolutionContext,
    select: ReturnType<typeof createNextStepDecisionRouteCoordinator>,
    inputs: ValidationCheckpointInputs
): ValidationCheckpointOutcome {
    const { task, audit, cycle, workspace, classified, guards, auditedNoOp, navigatorCommand } = inputs;
    const { workflowConfig, workspaceSnapshotRequest } = audit;
    const { reviews, taskTests: { settings, exemption, readiness, recovery } } = cycle;
    const readAuditedNoOpState = createAuditedNoOpReader(context, auditedNoOp.command);
    const zeroDiffPolicyNoOpRoute = resolveZeroDiffPolicyNoOpRoute(context, {
        auditPolicyCurrent: isZeroDiffAuditPolicyCurrent(context.preflight), workspaceReady: workspace.ready, readAuditedNoOpState
    });
    if (zeroDiffPolicyNoOpRoute) {
        return { route: zeroDiffPolicyNoOpRoute, warnings: [], fixNowReviewType: null };
    }
    const taskTests = readTaskTestState(context, { settings, exemption, readiness, recovery }, {
        configPath: cycle.taskTestSummary.config_path,
        navigatorCommand,
        nextReviewType: reviews.launchPlan.next_review_type,
        workflowConfig,
        preflightAsClassified: task.classified.sha256 === context.preflightSha256,
        taskEntries: task.taskEntries,
        workspaceSnapshotRequest,
        reviewGatePassed: reviews.gatePassed,
        reviewRestartApprovalRequired: isChangedAfterReviewGate(classified.taskScope)
    });
    const validation = resolveValidationPhaseRoute(context, {
        returnedSibling: guards.returnedSibling,
        auditedNoOpRebindRoute: auditedNoOp.rebindRoute,
        unchangedScopeFixNowRoute: guards.fixNow?.route ?? null,
        checklist: cycle.checklist,
        taskTests,
        readAuditedNoOpState,
        taskEntry: task.taskEntry,
        executionProvider: null,
        workspace,
        workspaceSnapshotRequest,
        navigatorCommand,
        refreshPreflight: classified.refreshWorkspace,
        compile: {
            compilePassBeforePreflight: classified.compilePassBeforePreflight,
            compileGateRecorded: isGatePassed(audit.summary, 'compile-gate'),
            workflowConfig,
            refreshPreflight: createPreflightRefresh(context, classified.refreshTask, () => getCurrentRefreshCommandChangedFiles(
                context, workspaceSnapshotRequest, workspace.currentChangedFiles
            ))
        }
    });
    const validationDecision = select(
        'validation', validation.route?.nextGate === 'record-no-op' ? 'audited-no-op' : 'normal', validation.route
    );
    const route = validationDecision
        ?? resolveTaskTestBaselineRoute(context, taskTests)
        ?? select('review-boundary', 'normal',
            resolveReviewBoundaryRoute(context, taskTests, reviews.lanes.requiredReviewTypes.length > 0))
        ?? resolveRetainedRedReviewRoute(context);
    const { warnings } = validation;
    if (!route) {
        return { route, warnings, fixNowReviewType: null, taskTests };
    }
    return {
        route,
        warnings,
        fixNowReviewType: validationDecision && guards.fixNow && validation.route === guards.fixNow.route
            ? guards.fixNow.reviewType : null
    };
}
