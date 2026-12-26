import * as fs from 'node:fs';
import * as path from 'node:path';
import { countNextStepWork, measureNextStepPhase } from '../../core/next-step-measurement';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import { getTaskCycleStatusSnapshot, readTaskCommitGuard } from '../../validators/status';
import type { ParentAuditReads } from '../parent-audit/parent-audit-types';
import { readAuthenticatedCompileReplay } from '../review/review-artifact-recovery';
import { buildTokenEconomySummary } from '../task-events-summary/task-events-summary';
import { inspectMaterializedCloseout, readAuditedChange, resolveCloseoutPaths } from './task-audit-summary-accepted-change';
import { buildNativeAggregateAudit } from './task-audit-summary-aggregate';
import { createFinalReportContract, readVerdictFacts, settleStatusWithProjectMemory } from './task-audit-summary-audit-status';
import { buildFinalCloseoutArtifact } from './task-audit-summary-closeout-artifact';
import { buildFinalCloseoutChangeMetrics, buildTaskCycleDiagnostics, readAuditOptionalSkills,
    readReportOnlyCloseoutFacts } from './task-audit-summary-closeout-facts';
import { readTaskQueueMetadata, resolveEventsRoot, resolveReviewsRoot, safeReadJson } from './task-audit-summary-collectors';
import { buildCommitPresentation } from './task-audit-summary-commit-presentation';
import { buildNavigationCycleBinding, readAuditTimeline, resolveAuditedCycle } from './task-audit-summary-cycle';
import { evaluateLifecycle, findFinishedMemoryAssessment, resolveProjectMemoryObligation } from './task-audit-summary-cycle-obligations';
import { buildCompletionReviewOrderBlocker, hasCurrentCycleReviewProgress,
    resolveFullSuiteValidationRequirementForCurrentCycle } from './task-audit-summary-lifecycle';
import { bindNavigationAuditCycle } from './task-audit-summary-navigation';
import { readProfileReviewDecisions } from './task-audit-summary-preflight-collection';
import { assertAuditRootContained, openAuditWorkspace, openReportValues, withAuditReadSnapshot } from './task-audit-summary-read-scope';
import { readAuditReviewSnapshot } from './task-audit-summary-review-snapshot';
import type { TaskAuditSummaryOptions, TaskAuditSummaryResult } from './task-audit-summary-types';
import { readAuditWorkflowSettings, resolveAuditedReviewPolicy } from './task-audit-summary-workflow-settings';

export { readFinalCloseoutCheckResults } from './task-audit-summary-closeout-facts';

export function buildTaskAuditSummary(options: TaskAuditSummaryOptions, reads: ParentAuditReads): TaskAuditSummaryResult {
    return buildTaskAuditSummaryForPurpose(options, reads, true);
}

/** Navigator projection only; explicit audit and completion always use buildTaskAuditSummary. */
export function buildNavigationTaskAuditSummary(options: TaskAuditSummaryOptions, reads: ParentAuditReads): TaskAuditSummaryResult {
    return buildTaskAuditSummaryForPurpose(options, reads, false);
}

function buildTaskAuditSummaryForPurpose(options: TaskAuditSummaryOptions, reads: ParentAuditReads, inspectReviewHistory: boolean): TaskAuditSummaryResult {
    return measureNextStepPhase('audit', () => {
        const repoRoot = path.resolve(options.repoRoot);
        const safeTaskId = assertValidTaskId(options.taskId);
        const eventsRoot = resolveEventsRoot(repoRoot, options.eventsRoot);
        assertAuditRootContained('EventsRoot', eventsRoot, repoRoot);
        const reviewsRoot = resolveReviewsRoot(repoRoot, options.reviewsRoot);
        assertAuditRootContained('ReviewsRoot', reviewsRoot, repoRoot);
        return withAuditReadSnapshot(eventsRoot, reviewsRoot, safeTaskId,
            () => buildTaskAuditSummaryFromSnapshot(options, reads, inspectReviewHistory));
    });
}

function buildTaskAuditSummaryFromSnapshot(options: TaskAuditSummaryOptions, reads: ParentAuditReads, inspectReviewHistory: boolean): TaskAuditSummaryResult {
    const { taskQueueEntries } = options;
    const repoRoot = path.resolve(options.repoRoot);
    const taskId = assertValidTaskId(options.taskId);
    const eventsRoot = resolveEventsRoot(repoRoot, options.eventsRoot);
    const reviewsRoot = resolveReviewsRoot(repoRoot, options.reviewsRoot);
    const taskModePath = path.join(reviewsRoot, `${taskId}-task-mode.json`);
    const workspaceSnapshotRequest = openAuditWorkspace(repoRoot, taskId, taskModePath, options.workspaceSnapshotRequest);
    const { lazyReports, reportValue } = openReportValues(eventsRoot, reviewsRoot, taskId, !inspectReviewHistory);
    const settings = readAuditWorkflowSettings(repoRoot);
    const taskMetadata = readTaskQueueMetadata(repoRoot, taskId, taskQueueEntries);
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    const taskFileExists = fs.existsSync(taskPath) && fs.statSync(taskPath).isFile();
    const taskEventFile = path.join(eventsRoot, `${taskId}.jsonl`);
    const timeline = readAuditTimeline(taskEventFile, taskId, inspectReviewHistory);
    const events = timeline.ordered.events;
    const aggregate = buildNativeAggregateAudit(options, reads, timeline, taskMetadata, inspectReviewHistory,
        childTaskId => buildTaskAuditSummaryForPurpose({ repoRoot, taskId: childTaskId }, reads, inspectReviewHistory));
    if (aggregate) return aggregate;

    const cycle = resolveAuditedCycle({ repoRoot, eventsRoot, reviewsRoot, taskId, taskEventFile, timeline });
    const { currentCycle, lifecycleEvents } = cycle;
    const fullSuiteRequired = resolveFullSuiteValidationRequirementForCurrentCycle(
        events, currentCycle, repoRoot, settings.fullSuiteValidationEnabled) && !cycle.zeroDiffScope;
    const projectMemory = resolveProjectMemoryObligation(repoRoot, reviewsRoot, taskId, cycle);
    const getWorkspaceStatus = reportValue('task-cycle-status', () => getTaskCycleStatusSnapshot(
        repoRoot, taskId, undefined, taskQueueEntries));
    const { gates, blockers, integrityStatus, completionPassed, orchestratorDefectCapture, lostSupersededReviews } = evaluateLifecycle({
        repoRoot, reviewsRoot, taskId, taskEventFile, events, cycle, fullSuiteRequired, inspectReviewHistory,
        projectMemoryRequired: projectMemory.requiredForCycle
    });
    const readProjectMemory = reportValue('project-memory-impact', () => projectMemory.artifact.read(
        completionPassed ? findFinishedMemoryAssessment(events) : null));

    const change = readAuditedChange(repoRoot, reviewsRoot, taskId, taskMetadata);
    const { preflight: preflightSummary, changedFiles, docsSummary, fullSuiteValidation } = change;
    if (change.selectionBlocker) blockers.push(change.selectionBlocker);
    const { raw: preflight, requiredReviews, scopeCategory } = preflightSummary;
    const getChangeMetrics = reportValue('change-metrics', () => buildFinalCloseoutChangeMetrics({
        repoRoot,
        preflightChangedFiles: preflightSummary.changedFiles,
        preflightChangedLinesTotal: preflightSummary.changedLinesTotal,
        finalTrackedChangedFiles: changedFiles,
        workspaceSnapshotRequest
    }));
    const getChangedLinesTotal = () => getChangeMetrics().final_tracked_changed_lines_total ?? preflightSummary.changedLinesTotal;
    const closeoutPaths = resolveCloseoutPaths(reviewsRoot, taskId);
    const { hasMaterializedCloseout, blocker: acceptedContentBlocker, recoveredContentHash, readKeptCloseout } = inspectMaterializedCloseout({
        repoRoot, taskId, change, closeoutPaths, workspaceSnapshotRequest, events, completionPassed, lazyReports,
        isolatedTaskCommit: options.isolatedTaskCommit,
        acceptedEvents: !lazyReports && integrityStatus === 'PASS' ? cycle.fileOrderedEvents : null
    });
    if (acceptedContentBlocker) blockers.push(acceptedContentBlocker);

    const reviewPolicy = resolveAuditedReviewPolicy({ repoRoot, preflight, events, currentCycle, liveMode: settings.reviewExecutionPolicyMode });
    const taskMode = safeReadJson(taskModePath);
    const profileReviewDecisions = readProfileReviewDecisions(taskMode, preflight, scopeCategory, requiredReviews);
    const reviews = readAuditReviewSnapshot({
        repoRoot, reviewsRoot, taskId, taskEventFile, preflight: preflightSummary, events, currentCycle,
        timelineIntegrityStatus: integrityStatus,
        evidenceRequirements: { fullSuiteRequired, compileGateRequired: !cycle.noOp, completionGatePassed: completionPassed },
        projectMemoryImpact: lazyReports ? projectMemory.artifact : readProjectMemory(),
        excludedAttemptReviewTypes: settings.reviewCycleExcludedReviewTypes,
        taskQueueEntries, reportValue
    });
    const { reviewIntegrityAttestation } = reviews;
    // Reviews are proven against the reviewed files; once those files moved on, the published closeout keeps that proof.
    const reviewCoverageSummary = (reviews.reviewCoverageSummary.status === 'INCOMPLETE'
        ? readKeptCloseout()?.review_coverage_summary : null) ?? reviews.reviewCoverageSummary;
    blockers.push(...change.docViolations.map((reason) => (countNextStepWork('visit:task-audit-summary:717'), ({ gate: 'doc-impact-gate', reason }))));
    if (!completionPassed) blockers.push(...reviews.requiredReviewBlockers);
    if (reviewCoverageSummary.status === 'INCOMPLETE' && hasCurrentCycleReviewProgress(events)) {
        blockers.push({ gate: 'review-coverage', reason: reviewCoverageSummary.visible_summary_line });
    }
    const projectMemoryBlockerIndex = blockers.length;
    const reviewOrderBlocker = buildCompletionReviewOrderBlocker(
        requiredReviews, lifecycleEvents, currentCycle, repoRoot, reviewPolicy.dependencyGraph, integrityStatus === 'PASS',
        lane => readAuthenticatedCompileReplay(taskEventFile, taskId, lane)?.firstSequence ?? null);
    if (reviewOrderBlocker) blockers.push(reviewOrderBlocker);
    const getTokenEconomy = reportValue('token-economy', () => buildTokenEconomySummary(taskId, events, repoRoot, reviewsRoot));
    const getTaskCycleDiagnostics = reportValue('task-cycle-diagnostics', () => buildTaskCycleDiagnostics({
        taskId, workspaceStatusSnapshot: getWorkspaceStatus()
    }));
    const verdict = readVerdictFacts({ reviewsRoot, taskId, integrityStatus, blockers, completionPassed, timeline, gates, requiredReviews,
        reviewIntegrityAttestation, ignoreFinalizationLock: options.ignoreActiveCompletionFinalizationLock });
    const getCommitPresentation = reportValue('commit-presentation', () => buildCommitPresentation({
        repoRoot, taskId, taskMetadata, preflight, preflightChangedFiles: preflightSummary.changedFiles, changedFiles,
        commitGuardEnabled: (lazyReports ? readTaskCommitGuard(repoRoot) : getWorkspaceStatus().enforceNoAutoCommit) === true,
        workspaceSnapshotRequest
    }));
    const getOptionalSkills = reportValue('optional-skills', () => readAuditOptionalSkills({
        reviewsRoot, taskId, taskEventFile, preflight: preflightSummary, taskMetadata, taskFileExists
    }));
    // Navigation requests this verdict only after selecting a route that needs it.
    const getAuditStatus = reportValue('audit-status', () => settleStatusWithProjectMemory(verdict, {
        repoRoot, projectMemory, readProjectMemory, projectMemoryBlockerIndex, lazyReports, gates, integrityStatus,
        pendingGroupedLanes: reviewCoverageSummary.pending_grouped_follow_up_lanes || []
    }));
    const finalReportContract = createFinalReportContract(getAuditStatus, getCommitPresentation, verdict, [
        'path mode',
        'review result status',
        'docs updated',
        ...(projectMemory.artifact.required ? ['project memory status'] : [])
    ]);
    const getFinalCloseout = reportValue('closeout', () => (getAuditStatus() === 'PASS' ? readKeptCloseout() : null) ?? buildFinalCloseoutArtifact({
        repoRoot,
        eventsRoot,
        taskId,
        auditStatus: getAuditStatus(),
        finalReportContract,
        finalCloseoutJsonPath: closeoutPaths.json,
        finalCloseoutMarkdownPath: closeoutPaths.markdown,
        finalUserReportPath: closeoutPaths.report,
        currentCycle,
        preflight,
        taskMode,
        pathMode: preflightSummary.pathMode,
        reviewVerdicts: reviews.reviewVerdicts,
        docsSummary,
        changedFiles,
        changedFilesCount: changedFiles.length,
        changedLinesTotal: getChangedLinesTotal(),
        changeMetrics: getChangeMetrics(),
        scopeCategory,
        reviewTrustSummary: reviews.reviewTrustSummary,
        reviewTimingAudit: reviews.reviewTimingAudit,
        reviewIntegrityAttestation,
        reviewAttemptSummary: reviews.reviewAttemptSummary,
        reviewFindingsAudit: reviews.reviewFindingsAudit,
        reviewCoverageSummary,
        optionalSkillsSummary: getOptionalSkills(),
        fullSuiteValidation,
        fullSuiteValidationRequiredForLifecycle: fullSuiteRequired,
        ...readReportOnlyCloseoutFacts({ repoRoot, reviewsRoot, eventsRoot, taskId, cycle, events, gates, preflight,
            fullSuiteValidation, taskQueueEntries }),
        reviewExecutionPolicyMode: reviewPolicy.mode,
        projectMemoryImpactEvidence: readProjectMemory(),
        orchestratorDefectCapture,
        lostSupersededReviews,
        tokenEconomy: getTokenEconomy(),
        taskCycleDiagnostics: getTaskCycleDiagnostics(),
        workspaceStatusSnapshot: getWorkspaceStatus(),
        commitCommandTemplate: getCommitPresentation().commitCommandTemplate,
        commitCommandSuggestion: getCommitPresentation().commitCommandSuggestion,
        workspaceSnapshotRequest,
        recoveredContentHash
    }));

    let inspectedLegacyCloseout = false;
    const result: TaskAuditSummaryResult = {
        task_id: taskId,
        get generated_utc() { return getFinalCloseout().generated_utc; },
        get status() {
            if (lazyReports && !inspectedLegacyCloseout && completionPassed && !hasMaterializedCloseout
                && !fs.existsSync(closeoutPaths.report) && !fs.existsSync(closeoutPaths.ledger)) {
                inspectedLegacyCloseout = true;
                countNextStepWork('terminal_legacy_without_materialized_result');
                getFinalCloseout(); // An older task has no materialized result, so its closeout is computed here.
            }
            return getAuditStatus();
        },
        events_count: timeline.ordered.count,
        first_event_utc: timeline.ordered.firstEventUtc,
        last_event_utc: timeline.ordered.lastEventUtc,
        integrity_status: integrityStatus,
        gates,
        changed_files: changedFiles,
        changed_files_count: changedFiles.length,
        get changed_lines_total() { return getChangedLinesTotal(); },
        required_reviews: requiredReviews,
        scope_category: scopeCategory,
        profile_review_decisions: profileReviewDecisions,
        evidence: reviews.evidence,
        get blockers() { getAuditStatus(); return blockers; },
        point_in_time_snapshot: verdict.pointInTimeSnapshot,
        get task_cycle_diagnostics() { return getTaskCycleDiagnostics(); },
        get review_attempt_summary() { return reviews.reviewAttemptSummary; },
        get review_findings_audit() { return reviews.reviewFindingsAudit; },
        review_coverage_summary: reviewCoverageSummary,
        final_report_contract: finalReportContract,
        get final_closeout() { return getFinalCloseout(); }
    };
    if (lazyReports) {
        bindNavigationAuditCycle(result, buildNavigationCycleBinding(cycle));
        return result;
    }
    return { ...result, final_report_contract: { ...result.final_report_contract } };
}
