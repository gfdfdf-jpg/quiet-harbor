import * as fs from 'node:fs';
import * as path from 'node:path';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { buildTaskStats, type TaskStatsResult } from '../../cli/commands/stats';
import { joinOrchestratorPath, toPosix } from '../../gates/shared/helpers';
import {
    buildCompactLatestCycleTaskEventsSummary,
    buildTaskEventsSummary,
    type CompactLatestCycleTaskEventsSummary,
    type TaskEventsSummaryResult
} from '../../gates/task-events-summary';
import { buildTaskAuditSummary, type TaskAuditSummaryResult } from '../../gates/task-audit/task-audit-summary';
import { getTaskModeEvidence, readOptionalMarkdownWorkingPlan } from '../../gates/task-mode';
import { resolveReviewFollowUpTaskClosurePolicy } from '../../core/review-follow-up-task-closure-policy';
import { readCanonicalActiveQueueRows } from './task-queue';
import { buildTaskClosurePolicyDetail } from './task-closure-policy-detail';
import { buildFullSuiteSummary } from './task-full-suite-summary';
import { buildTaskQualityChecklist, withQualityChecklistArtifactLink } from './task-quality-checklist';
import { buildTaskProgress } from './task-progress';
import { buildReportTaskTimeline, type ReportTaskTimeline } from './task-timeline';
import type {
    BuildReportTaskDetailOptions,
    ReportArtifactLink,
    ReportDataUnavailableEntry,
    ReportTaskDetail,
    ReportTaskQueueRow
} from './types';
import { DEFAULT_REPORT_MAX_DETAILED_TASKS } from './types';
import {
    resolveWorkspaceSnapshotRequest,
    type WorkspaceSnapshotRequest
} from '../../gates/workspace/workspace-snapshot-cache';

const TERMINAL_TASK_STATUS_TOKENS = new Set(['DONE']);

function readTaskEventViews(
    taskId: string,
    repoRoot: string,
    eventsRoot: string,
    reviewsRoot: string,
    unavailable: ReportDataUnavailableEntry[]
): { latestCycle: CompactLatestCycleTaskEventsSummary | null; timeline: ReportTaskTimeline | null } {
    try {
        const summary = buildTaskEventsSummary({
            taskId,
            eventsRoot,
            repoRoot,
            reviewsRoot
        }) as TaskEventsSummaryResult;
        const latestCycle = buildCompactLatestCycleTaskEventsSummary(summary);
        return {
            latestCycle,
            timeline: buildReportTaskTimeline(summary, toPosix(path.relative(repoRoot, summary.source_path)), latestCycle)
        };
    } catch (error: unknown) {
        unavailable.push({
            scope: `task:${taskId}:events`,
            reason: error instanceof Error ? error.message : String(error)
        });
        return { latestCycle: null, timeline: null };
    }
}

function readTaskAuditSummary(
    taskId: string,
    repoRoot: string,
    eventsRoot: string,
    reviewsRoot: string,
    unavailable: ReportDataUnavailableEntry[],
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): TaskAuditSummaryResult | null {
    try {
        return buildTaskAuditSummary({
            taskId,
            repoRoot,
            eventsRoot,
            reviewsRoot,
            workspaceSnapshotRequest
        });
    } catch (error: unknown) {
        unavailable.push({
            scope: `task:${taskId}:audit`,
            reason: error instanceof Error ? error.message : String(error)
        });
        return null;
    }
}

function summarizeTaskAudit(audit: TaskAuditSummaryResult): ReportTaskDetail['audit'] {
    return {
        status: audit.status,
        gates: audit.gates,
        blockers: audit.blockers,
        required_reviews: audit.required_reviews,
        changed_files: audit.changed_files,
        review_attempt_summary: audit.review_attempt_summary,
        review_findings_audit: audit.review_findings_audit,
        final_report_contract_status: audit.final_report_contract.status,
        final_closeout_artifact_state: audit.final_closeout.artifact_state
    };
}

function buildArtifactLinksFromAudit(audit: TaskAuditSummaryResult | null): ReportArtifactLink[] {
    if (!audit) {
        return [];
    }
    return audit.evidence.map((artifact) => ({
        kind: artifact.kind,
        path: toPosix(artifact.path),
        exists: artifact.exists,
        sha256: artifact.sha256
    }));
}

function readPlanMarkdown(repoRoot: string, planPath: string | null): string | null {
    if (!planPath) {
        return null;
    }
    const resolvedPath = path.resolve(repoRoot, planPath);
    if (!resolvedPath.startsWith(path.resolve(repoRoot) + path.sep) && resolvedPath !== path.resolve(repoRoot)) {
        return null;
    }
    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
        return null;
    }
    return fs.readFileSync(resolvedPath, 'utf8');
}

function buildTaskPlanDetail(
    repoRoot: string,
    taskId: string,
    taskRow: ReportTaskQueueRow | null,
    evidence: ReturnType<typeof getTaskModeEvidence>
): ReportTaskDetail['plan'] {
    const fallbackMarkdownPlan = readOptionalMarkdownWorkingPlan(repoRoot, taskId);
    const markdownPath = evidence.markdown_working_plan?.working_plan_path || fallbackMarkdownPlan?.working_plan_path || null;
    const planPath = evidence.plan?.plan_path || null;
    const markdown = readPlanMarkdown(repoRoot, markdownPath);
    return {
        available: Boolean(markdown || evidence.plan || evidence.markdown_working_plan),
        task_id: taskId,
        task_title: taskRow?.title || evidence.task_summary || null,
        task_status: taskRow?.status_token || taskRow?.status || null,
        summary: evidence.plan?.plan_summary || evidence.task_summary || null,
        plan_path: planPath,
        markdown_path: markdownPath,
        markdown
    };
}

export function buildReportTaskDetail(options: BuildReportTaskDetailOptions): ReportTaskDetail {
    const repoRoot = path.resolve(options.repoRoot);
    const workspaceSnapshotRequest = resolveWorkspaceSnapshotRequest(
        repoRoot,
        options.workspaceSnapshotRequest
    );
    const eventsRoot = options.eventsRoot
        ? path.resolve(options.eventsRoot)
        : joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    const reviewsRoot = options.reviewsRoot
        ? path.resolve(options.reviewsRoot)
        : joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    const taskId = options.taskId;
    const unavailable: ReportDataUnavailableEntry[] = [];
    const queueState = readCanonicalActiveQueueRows(repoRoot);
    const queueRow = queueState.rows.find((row) => row.task_id === taskId) || null;
    const taskModeEvidence = getTaskModeEvidence(repoRoot, taskId);
    let stats: TaskStatsResult | null = null;
    try {
        stats = buildTaskStats(taskId, repoRoot, eventsRoot, reviewsRoot, {
            includeReviewAttemptSummary: true
        });
    } catch (error: unknown) {
        unavailable.push({
            scope: `task:${taskId}:stats`,
            reason: error instanceof Error ? error.message : String(error)
        });
    }
    const audit = readTaskAuditSummary(
        taskId,
        repoRoot,
        eventsRoot,
        reviewsRoot,
        unavailable,
        workspaceSnapshotRequest
    );
    const qualityChecklist = buildTaskQualityChecklist(
        taskId,
        repoRoot,
        eventsRoot,
        reviewsRoot,
        workspaceSnapshotRequest
    );
    const eventViews = readTaskEventViews(taskId, repoRoot, eventsRoot, reviewsRoot, unavailable);

    return {
        task_id: taskId,
        detail_status: 'loaded',
        progress: buildTaskProgress({ repoRoot, taskId, eventsRoot, reviewsRoot, taskKnown: !!queueRow, audit }),
        stats,
        latest_cycle_events: eventViews.latestCycle,
        timeline: eventViews.timeline,
        full_suite_validation: buildFullSuiteSummary(taskId, repoRoot, eventsRoot, reviewsRoot),
        review_follow_up_task_closure_policy: buildTaskClosurePolicyDetail(
            repoRoot,
            queueRow,
            queueState.rows,
            taskModeEvidence
        ),
        audit: audit ? summarizeTaskAudit(audit) : null,
        plan: buildTaskPlanDetail(repoRoot, taskId, queueRow, taskModeEvidence),
        artifact_links: withQualityChecklistArtifactLink(buildArtifactLinksFromAudit(audit), taskId, reviewsRoot),
        quality_checklist: qualityChecklist,
        unavailable
    };
}

export function isLazyReportDetailEntry(entry: ReportDataUnavailableEntry): boolean {
    return /^task:[^:]+:detail$/u.test(entry.scope)
        && (
            entry.reason.includes('Deep task details are lazy')
            || entry.reason.includes('detail collection is limited')
        );
}

export function buildSkippedTaskDetail(taskId: string, maxDetailedTasks: number): ReportTaskDetail {
    const detailLimitReason = maxDetailedTasks === 0
        ? 'Deep task details are lazy for static reports and are not collected by default'
        : `Initial report detail collection is limited to ${maxDetailedTasks} task(s)`;
    return {
        task_id: taskId,
        detail_status: 'skipped',
        progress: null,
        stats: null,
        latest_cycle_events: null,
        timeline: null,
        full_suite_validation: {
            state: 'not_required',
            freshness: 'not_required',
            enabled: false,
            required: false,
            status: null,
            command: '',
            placement: 'after_compile_before_reviews',
            duration_ms: null,
            duration_human: null,
            timed_out: null,
            exit_code: null,
            timeout_blocker: false,
            timeout_retry_count: 0,
            timeout_max_attempts: 1,
            timeout_attempts: [],
            timeout_attempts_exhausted: null,
            timeout_warning_only_continuation: null,
            timeout_repair_task_proposal: null,
            artifact_path: '',
            artifact_exists: false,
            artifact_sha256: null,
            output_artifact_path: null,
            updated_at_utc: null,
            compact_summary: [],
            violations: [],
            warnings: [],
            skip_reason: null,
            mismatch_reason: null,
            timeout_forecast: {
                history_path: '',
                sample_count: 0,
                excluded_sample_count: 0,
                excluded_sample_reasons: {},
                average_duration_seconds: null,
                high_watermark_duration_seconds: null,
                recommended_timeout_seconds: 0,
                safety_margin_seconds: null,
                recommendation_source: 'config_timeout',
                configured_timeout_seconds: 0,
                warning: null
            },
            timeout_forecast_label: ''
        },
        review_follow_up_task_closure_policy: {
            stored: resolveReviewFollowUpTaskClosurePolicy(undefined),
            effective: resolveReviewFollowUpTaskClosurePolicy(undefined),
            effective_source: 'task_metadata',
            state: 'inapplicable',
            editable: false,
            editable_reason: 'Task details must be loaded before closure policy controls are available.',
            metadata_path: TASK_QUEUE_FILENAME,
            drift_detected: false,
            diagnostics: ['Task details must be loaded before closure policy controls are available.']
        },
        audit: null,
        plan: {
            available: false,
            task_id: taskId,
            task_title: null,
            task_status: null,
            summary: null,
            plan_path: null,
            markdown_path: null,
            markdown: null
        },
        artifact_links: [],
        quality_checklist: {
            latest: null,
            action_required_history: []
        },
        unavailable: [{
            scope: `task:${taskId}:detail`,
            reason: `${detailLimitReason} to keep garda html responsive; use --max-detailed-tasks N for a heavier snapshot or garda task "${taskId}" stats/events for focused inspection.`
        }]
    };
}

export function normalizeMaxDetailedTasks(value: number | null | undefined): number {
    if (value === null || value === undefined) {
        return DEFAULT_REPORT_MAX_DETAILED_TASKS;
    }
    if (!Number.isInteger(value) || value < 0) {
        throw new Error('maxDetailedTasks must be a non-negative integer.');
    }
    return value;
}

export function selectDetailedTaskIds(rows: ReportTaskQueueRow[], maxDetailedTasks: number): Set<string> {
    const selected = new Set<string>();
    if (maxDetailedTasks < 1) {
        return selected;
    }
    const addIfRoom = (row: ReportTaskQueueRow): void => {
        if (selected.size < maxDetailedTasks) {
            selected.add(row.task_id);
        }
    };
    for (const row of rows) {
        if (!TERMINAL_TASK_STATUS_TOKENS.has(row.status_token || '')) {
            addIfRoom(row);
        }
    }
    for (const row of rows) {
        addIfRoom(row);
    }
    return selected;
}
