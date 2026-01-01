import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { getActiveTaskLifecycleGateIds } from '../../runtime/task-lifecycle-phase-runtime';
import { resolveEventsRoot } from '../task-audit/task-audit-summary-collectors';
import { resolveDefaultQualityChecklistAnswersTemplatePath } from '../quality-checklist/quality-checklist';
import { getCurrentNoOpEventSha256, getNoOpEvidence } from '../task-mode/no-op';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import {
    formatNextStepInlineList, formatNextStepInlineValue, quoteCommandValue, toRepoDisplayPath
} from './next-step-command-formatters';
import { resolveCompileDecision, type CompileDecisionOptions } from './next-step-compile-route';
import { readRefreshableNoOp } from './next-step-config-audit-scope';
import { buildAuditedNoOpCommand } from './next-step-finished-task-phase';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { buildQualityChecklistInvocation } from './next-step-lifecycle-command-builders';
import { buildBaselineOnlyPreImplementationRoute, preflightRequiresAuditedNoOp } from './next-step-pre-implementation-routing';
import { resolveNextStepQualityChecklistRoute } from './next-step-pre-review-routing';
import type { PreflightWorkspaceReadiness } from './next-step-preflight-workspace-readiness';
import type { NextStepQualityChecklistReadiness } from './next-step-quality-checklist-readiness';
import { readPassedPlanValidations, resolveRequiredTaskValidationRoute } from './next-step-required-task-validation';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { resolveTaskTestLifecycleRoute, type TaskTestState } from './next-step-task-test-routing';
import { buildTestFirstExpectedFailureRoute, readRecordedCaseInvocation } from './next-step-test-first-routing';
import {
    resolveDeclaredValidationDecisionRoute,
    resolveFocusedRunBeforeChecklistRoute,
    resolveValidationDecisionRoute,
    type RecordedTaskInvocationReader,
    type ValidationPreflightRefresh
} from './next-step-validation-routes';

type ValidationDecisionOptions = Parameters<typeof resolveValidationDecisionRoute>[0];
type AuditedNoOpReader = ValidationDecisionOptions['resolveAuditedNoOpState'];

/** Reads the audited no-op evidence once, when the first route asks for it. */
export function createAuditedNoOpReader(context: NextStepResolutionContext, command: string): AuditedNoOpReader {
    const { repoRoot, eventsRoot, taskId, preflight, preflightCommandPath } = context;
    let state: ReturnType<AuditedNoOpReader> | null = null;
    return () => {
        if (!state) {
            const required = preflightRequiresAuditedNoOp(preflight);
            const evidence = required
                ? getNoOpEvidence(repoRoot, taskId, '', preflightCommandPath)
                : null;
            state = {
                required,
                passed: evidence?.evidence_status === 'PASS'
                    && !!getCurrentNoOpEventSha256(repoRoot, taskId, evidence, eventsRoot),
                evidenceStatus: evidence?.evidence_status || 'EVIDENCE_FILE_MISSING',
                command
            };
        }
        return state;
    };
}

/** A refreshed staged zero-diff policy has a new preflight hash, so its no-op is recorded again before closeout. */
export function resolveZeroDiffPolicyNoOpRoute(context: NextStepResolutionContext, options: {
    auditPolicyCurrent: boolean;
    workspaceReady: boolean;
    readAuditedNoOpState: AuditedNoOpReader;
}): NextStepDecisionRoutePayload | null {
    const { preflight, repoRoot, taskId, preflightSha256 } = context;
    if (preflight?.detection_source !== 'git_staged_only' || !options.auditPolicyCurrent
        || !preflightRequiresAuditedNoOp(preflight) || !options.workspaceReady
        || !isPlainRecord(preflight.triggers)
        || preflight.triggers.zero_diff_review_policy_refresh_allowed !== true) return null;
    const noOp = options.readAuditedNoOpState();
    if (noOp.passed) return null;
    const prior = preflightSha256 && noOp.evidenceStatus === 'EVIDENCE_PREFLIGHT_HASH_MISMATCH'
        ? readRefreshableNoOp(repoRoot, taskId, preflight, preflightSha256) : null;
    const command = prior ? buildAuditedNoOpCommand(context, context.taskModePath, prior.hash) : noOp.command;
    return {
        status: 'BLOCKED', nextGate: 'record-no-op',
        title: 'Bind the refreshed zero-diff audit policy.',
        reason: 'The authenticated staged audit policy is current. Bind a native no-op to its new preflight hash before continuing closeout.',
        commands: [{ label: 'Bind current audited no-op', command }]
    };
}

interface ValidationPhaseInputs extends Pick<ValidationDecisionOptions,
    'returnedSibling' | 'auditedNoOpRebindRoute' | 'unchangedScopeFixNowRoute'> {
    checklist: NextStepQualityChecklistReadiness | null;
    taskTests: TaskTestState;
    readAuditedNoOpState: AuditedNoOpReader;
    taskEntry: TaskQueueEntry | null;
    executionProvider: string | null;
    workspace: Pick<PreflightWorkspaceReadiness, 'ready' | 'currentChangedFiles'>;
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
    navigatorCommand: string;
    refreshPreflight: ValidationPreflightRefresh;
    compile: Pick<CompileDecisionOptions, 'compilePassBeforePreflight' | 'compileGateRecorded'
        | 'workflowConfig' | 'refreshPreflight'>;
}

/** Routes the first validation step this cycle still needs before its reviews, with the advice found on the way. */
export function resolveValidationPhaseRoute(context: NextStepResolutionContext, inputs: ValidationPhaseInputs): {
    route: NextStepDecisionRoutePayload | null;
    warnings: string[];
} {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, cliPrefix, taskMode, preflight, preflightPath, preflightCommandPath,
        rulePackCommandPath } = context;
    const { checklist, taskTests, taskEntry, workspace, workspaceSnapshotRequest } = inputs;
    const { config } = taskTests.settings;
    const warnings: string[] = [];
    const route = resolveValidationDecisionRoute({
        returnedSibling: inputs.returnedSibling,
        auditedNoOpRebindRoute: inputs.auditedNoOpRebindRoute,
        unchangedScopeFixNowRoute: inputs.unchangedScopeFixNowRoute,
        get lifecycleGateIds() {
            return getActiveTaskLifecycleGateIds('validation', {
                // Required reviews still need current validation on audited zero-diff tasks.
                changes_exist: !taskTests.exemption.zeroDiff,
                optional_quality_checks_enabled: checklist?.enabled === true,
                full_suite_after_compile_before_reviews:
                    config.enabled && config.placement === 'after_compile_before_reviews'
            });
        },
        ...createChecklistRouteResolvers(context, inputs),
        resolveBaselineOnlyPreImplementationRoute: () => taskTests.selection.rechecksRecordedFailure ? null
            : buildBaselineOnlyPreImplementationRoute({
                repoRoot,
                cliPrefix,
                defaultExecutionProvider: inputs.executionProvider,
                taskEntry,
                taskMode,
                preflight,
                auditedNoOpPassed: inputs.readAuditedNoOpState().passed,
                preflightCommandPath,
                rulePackCommandPath
            }),
        resolveTestFirstExpectedFailureRoute: () => buildTestFirstExpectedFailureRoute({
            rulePackCommandPath,
            repoRoot,
            reviewsRoot,
            eventsRoot,
            taskId,
            taskEntry,
            preflight,
            preflightPath,
            preflightCommandPath,
            cliPrefix,
            workspaceReady: workspace.ready,
            currentChangedFiles: workspace.currentChangedFiles,
            workspaceSnapshotRequest,
            refreshPreflight: inputs.refreshPreflight
        }),
        resolveCompileGateRoute: () => {
            const compile = resolveCompileDecision(context, {
                ...inputs.compile, workspaceSnapshotRequest, executionProvider: inputs.executionProvider,
                changedFiles: taskTests.changedFiles
            });
            if (compile.warning) warnings.push(compile.warning);
            return compile.route;
        },
        resolveAuditedNoOpState: inputs.readAuditedNoOpState,
        resolveFullSuiteValidationRoute: () => resolveTaskTestLifecycleRoute(context, taskTests)
    });
    return { route, warnings };
}

/** The quality checklist, the focused run it needs first and its declared validation share one checklist invocation. */
function createChecklistRouteResolvers(
    context: NextStepResolutionContext,
    { checklist, taskTests, navigatorCommand, refreshPreflight }:
        Pick<ValidationPhaseInputs, 'checklist' | 'taskTests' | 'navigatorCommand' | 'refreshPreflight'>
): Pick<ValidationDecisionOptions,
    'resolveDeclaredValidationRoute' | 'resolveChecklistFocusedRunRoute' | 'resolveQualityChecklistRoute'> {
    const { repoRoot, eventsRoot, taskId, cliPrefix, taskModePath, preflightPath, preflightCommandPath } = context;
    const readRecordedInvocation: RecordedTaskInvocationReader = cases =>
        readRecordedCaseInvocation(repoRoot, taskId, preflightPath, cases);
    let checklistInvocation: ReturnType<typeof buildQualityChecklistInvocation> | null = null;
    const readChecklistInvocation = () => checklistInvocation ??= buildQualityChecklistInvocation(repoRoot,
        cliPrefix, taskId, preflightCommandPath, taskModePath, checklist?.answersTemplatePath);
    const evidenceCurrent = !!checklist?.ready && checklist.evidenceStatus === 'current';
    return {
        resolveDeclaredValidationRoute: () => resolveDeclaredValidationDecisionRoute({
            readiness: checklist, cliPrefix, taskId, preflightPath: preflightCommandPath,
            readRetryNavigatorCommand: () => navigatorCommand + (path.relative(resolveEventsRoot(repoRoot), eventsRoot)
                ? ` --events-root ${quoteCommandValue(toRepoDisplayPath(repoRoot, eventsRoot))}` : ''),
            refreshPreflight,
            readRecordedInvocation
        }),
        // Checklist evidence still to be recorded: its selected focused cases run first, so it is recorded once.
        resolveChecklistFocusedRunRoute: () => {
            if (checklist?.enabled !== true || checklist.required !== true || evidenceCurrent) return null;
            const invocation = readChecklistInvocation();
            return invocation.command
                ? resolveFocusedRunBeforeChecklistRoute({ phases: invocation.candidateValidationPhases, cliPrefix, taskId,
                    preflightPath: preflightCommandPath, readRecordedInvocation })
                : null;
        },
        resolveQualityChecklistRoute: () => {
            if (!checklist || (evidenceCurrent && checklist.validationPhases?.execution === 'OBSERVED')) return null;
            const hasOpenActions = evidenceCurrent && checklist.status === 'ACTION_REQUIRED';
            // An open action may wait for a check of the approved plan, which Garda can run now.
            const missingValidation = hasOpenActions ? resolveRequiredTaskValidationRoute(context, taskTests.readiness) : null;
            if (missingValidation) {
                return { ...missingValidation, reason: `${missingValidation.reason} `
                    + `The open checklist actions come after it: ${checklist.actionRequiredSummary}` };
            }
            const invocation = readChecklistInvocation();
            const passedValidations = hasOpenActions ? readPassedPlanValidations(context) : [];
            const route = resolveNextStepQualityChecklistRoute({
                enabled: checklist.enabled,
                required: checklist.required,
                ready: checklist.ready,
                status: checklist.status,
                reason: checklist.reason,
                actionRequiredSummary: checklist.actionRequiredSummary,
                pendingRuleIds: invocation.pendingRuleIds,
                answersTemplatePath: checklist.answersTemplatePath
                    ? toRepoDisplayPath(repoRoot, checklist.answersTemplatePath)
                    : null,
                command: invocation.command,
                commandArguments: invocation.arguments
            });
            return route && passedValidations.length ? { ...route, reason: `${route.reason} `
                + `These checks of the approved plan have passed meanwhile: ${formatNextStepInlineList(passedValidations)}. `
                + `Do what is still open, write what is true now into the answers in ${formatNextStepInlineValue(toRepoDisplayPath(repoRoot,
                    checklist.answersTemplatePath ?? resolveDefaultQualityChecklistAnswersTemplatePath(repoRoot, taskId)))} `
                + 'and rerun next-step; it then prints the command that records the checklist again.' } : route;
        }
    };
}
