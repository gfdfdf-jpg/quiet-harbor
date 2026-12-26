import * as fs from 'node:fs';
import * as path from 'node:path';
import { withReviewArtifactReadBarrier } from '../../gate-runtime/review-artifacts';
import { assertValidTaskId, forEachJsonlLine } from '../../gate-runtime/task-events';
import { parseTimestamp } from '../../core/event-timestamps';
import { parseTaskIdJsonlFileName } from '../../core/task-ids';
import { buildBudgetComparison, type BudgetForecast } from '../../gate-runtime/budget-preflight';
import { joinOrchestratorPath, resolvePathInsideRepo } from '../../gates/shared/helpers';
import { buildReviewAttemptSummary } from '../../gates/task-audit/task-audit-summary-collectors';
import type { ReviewReuseTelemetryEventLike } from '../../gates/review-reuse/review-reuse-telemetry';
import { safeReadJson } from '../../gates/task-events-summary/task-events-summary-artifacts';
import { GATE_FAIL_EVENTS, GATE_PASS_EVENTS } from './stats/constants';
import { buildTokenEconomy } from './stats/token-economy';
import type { AggregateStatsResult, ReviewExecutionModeSummary, TaskStatsResult } from './stats/types';

export type {
    AggregateStatsResult,
    ReviewExecutionModeSummary,
    TaskStatsResult,
    TokenEconomySummary
} from './stats/types';
export {
    formatAggregateStatsJson,
    formatAggregateStatsText,
    formatTaskStatsJson,
    formatTaskStatsText
} from './stats/formatting';

function buildReviewExecutionModeSummary(
    events: readonly Record<string, unknown>[]
): ReviewExecutionModeSummary {
    const byReviewType: ReviewExecutionModeSummary['by_review_type'] = {};
    let fullCount = 0;
    let deltaCount = 0;
    let legacyUnknownCount = 0;
    for (const event of events) {
        if (String(event.event_type || '').trim().toUpperCase() !== 'REVIEW_RECORDED') continue;
        const details = event.details && typeof event.details === 'object' && !Array.isArray(event.details)
            ? event.details as Record<string, unknown>
            : {};
        if (details.reused_existing_review === true) continue;
        const reviewType = String(details.review_type || 'unknown').trim().toLowerCase() || 'unknown';
        const entry = byReviewType[reviewType] ||= {
            full_count: 0,
            delta_count: 0,
            legacy_unknown_count: 0
        };
        const mode = String(details.review_execution_mode || '').trim().toUpperCase();
        if (mode === 'FULL') {
            fullCount += 1;
            entry.full_count += 1;
        } else if (mode === 'DELTA') {
            deltaCount += 1;
            entry.delta_count += 1;
        } else {
            legacyUnknownCount += 1;
            entry.legacy_unknown_count += 1;
        }
    }
    const totalAttempts = fullCount + deltaCount + legacyUnknownCount;
    return {
        total_attempts: totalAttempts,
        full_count: fullCount,
        delta_count: deltaCount,
        legacy_unknown_count: legacyUnknownCount,
        by_review_type: Object.fromEntries(Object.entries(byReviewType).sort(([left], [right]) => left.localeCompare(right))),
        visible_summary_line:
            `Review execution modes: total=${totalAttempts}; FULL=${fullCount}; DELTA=${deltaCount}; ` +
            `legacy_unknown=${legacyUnknownCount}`
    };
}

function resolveRuntimeRoot(
    override: string | null | undefined,
    repoRoot: string,
    directoryName: 'task-events' | 'reviews'
): string {
    return override
        ? resolvePathInsideRepo(override, repoRoot, { allowMissing: true }) || override
        : joinOrchestratorPath(repoRoot, path.join('runtime', directoryName));
}

function readTaskEventsByTime(taskEventFile: string): Record<string, unknown>[] {
    const events: Record<string, unknown>[] = [];
    if (fs.existsSync(taskEventFile) && fs.statSync(taskEventFile).isFile()) {
        forEachJsonlLine(taskEventFile, (line: string) => {
            try {
                const event = JSON.parse(line);
                if (event != null) events.push(event);
            } catch {
                // skip parse errors
            }
        });
    }
    return events.sort((a, b) => {
        const ta = parseTimestamp(a.timestamp_utc);
        const tb = parseTimestamp(b.timestamp_utc);
        return ta.getTime() - tb.getTime();
    });
}

function summarizeEventSpan(
    events: readonly Record<string, unknown>[]
): Pick<TaskStatsResult, 'first_event_utc' | 'last_event_utc' | 'wall_clock_seconds'> {
    const firstMs = events.length > 0 ? parseTimestamp(events[0].timestamp_utc).getTime() : 0;
    const lastMs = events.length > 0 ? parseTimestamp(events[events.length - 1].timestamp_utc).getTime() : 0;
    return {
        first_event_utc: firstMs > 0 ? new Date(firstMs).toISOString() : null,
        last_event_utc: lastMs > 0 ? new Date(lastMs).toISOString() : null,
        wall_clock_seconds: firstMs > 0 && lastMs > 0 ? Math.round((lastMs - firstMs) / 1000) : null
    };
}

function countGateEvents(events: readonly Record<string, unknown>[], gateEvents: ReadonlySet<string>): number {
    return events.filter((event) => gateEvents.has(String(event.event_type || ''))).length;
}

function summarizePreflightScope(
    preflight: Record<string, unknown> | null
): Pick<TaskStatsResult, 'path_mode' | 'required_reviews' | 'changed_files_count' | 'changed_lines_total'> {
    const requiredReviews = preflight?.required_reviews;
    const metrics = preflight?.metrics as Record<string, unknown> | null | undefined;
    return {
        path_mode: typeof preflight?.mode === 'string' ? preflight.mode : null,
        required_reviews: requiredReviews && typeof requiredReviews === 'object'
            ? Object.entries(requiredReviews).filter(([, required]) => required === true).map(([reviewType]) => reviewType)
            : [],
        changed_files_count: Array.isArray(preflight?.changed_files) ? preflight.changed_files.length : 0,
        changed_lines_total: Number(metrics?.changed_lines_total) || 0
    };
}

/** Each depth comes from the first source that has it: budget forecast, depth escalation, then task mode. */
function resolveTaskDepth(
    preflight: Record<string, unknown> | null,
    taskMode: Record<string, unknown> | null
): Pick<TaskStatsResult, 'requested_depth' | 'effective_depth' | 'depth_escalated'> {
    const forecast = preflight?.budget_forecast as Record<string, unknown> | null | undefined;
    const escalation = preflight?.depth_escalation as Record<string, unknown> | null | undefined;
    const firstDepth = (key: 'requested_depth' | 'effective_depth'): number | null =>
        [forecast, escalation, taskMode]
            .map((source) => source?.[key])
            .find((depth) => typeof depth === 'number') ?? null;
    const requestedDepth = firstDepth('requested_depth');
    const effectiveDepth = firstDepth('effective_depth');
    return {
        requested_depth: requestedDepth,
        effective_depth: effectiveDepth,
        depth_escalated: forecast?.depth_escalated === true
            || escalation?.escalated === true
            || (!!taskMode && requestedDepth != null && effectiveDepth != null && effectiveDepth > requestedDepth)
    };
}

export function buildTaskStats(
    taskId: string,
    repoRoot: string,
    eventsRoot?: string | null,
    reviewsRoot?: string | null,
    options: { includeReviewAttemptSummary?: boolean } = {}
): TaskStatsResult {
    const resolvedRepoRoot = path.resolve(repoRoot);
    const safeTaskId = assertValidTaskId(taskId);
    const resolvedEventsRoot = resolveRuntimeRoot(eventsRoot, resolvedRepoRoot, 'task-events');
    const resolvedReviewsRoot = resolveRuntimeRoot(reviewsRoot, resolvedRepoRoot, 'reviews');

    const events = readTaskEventsByTime(path.join(resolvedEventsRoot, `${safeTaskId}.jsonl`));
    const preflight = safeReadJson(path.join(resolvedReviewsRoot, `${safeTaskId}-preflight.json`));
    const taskMode = safeReadJson(path.join(resolvedReviewsRoot, `${safeTaskId}-task-mode.json`));
    const budgetForecast = preflight?.budget_forecast && typeof preflight.budget_forecast === 'object'
        ? preflight.budget_forecast as BudgetForecast
        : null;

    const tokenEconomy = buildTokenEconomy(events, resolvedRepoRoot, resolvedReviewsRoot, safeTaskId);
    const reviewAttemptSummary = options.includeReviewAttemptSummary === false
        ? null
        : withReviewArtifactReadBarrier(resolvedReviewsRoot, () => buildReviewAttemptSummary({
            reviewsRoot: resolvedReviewsRoot,
            taskId: safeTaskId,
            timelineEvents: events as ReviewReuseTelemetryEventLike[]
        }), { readOnly: true });
    const reviewExecutionModeSummary = options.includeReviewAttemptSummary === false
        ? null
        : buildReviewExecutionModeSummary(events);

    const budgetComparison = buildBudgetComparison(
        safeTaskId,
        budgetForecast,
        tokenEconomy.total_estimated_saved_tokens,
        tokenEconomy.total_raw_token_count_estimate
    );

    return {
        task_id: safeTaskId,
        events_count: events.length,
        ...summarizeEventSpan(events),
        gate_pass_count: countGateEvents(events, GATE_PASS_EVENTS),
        gate_fail_count: countGateEvents(events, GATE_FAIL_EVENTS),
        ...summarizePreflightScope(preflight),
        ...resolveTaskDepth(preflight, taskMode),
        review_attempt_summary: reviewAttemptSummary,
        review_execution_mode_summary: reviewExecutionModeSummary,
        budget_forecast: budgetForecast,
        budget_comparison: budgetComparison,
        token_economy: tokenEconomy
    };
}

export function buildAggregateStats(
    repoRoot: string,
    eventsRoot?: string | null,
    reviewsRoot?: string | null
): AggregateStatsResult {
    const resolvedRepoRoot = path.resolve(repoRoot);
    const resolvedEventsRoot = resolveRuntimeRoot(eventsRoot, resolvedRepoRoot, 'task-events');

    const taskIds: string[] = [];
    if (fs.existsSync(resolvedEventsRoot) && fs.statSync(resolvedEventsRoot).isDirectory()) {
        for (const entry of fs.readdirSync(resolvedEventsRoot)) {
            const taskId = parseTaskIdJsonlFileName(entry);
            if (taskId) taskIds.push(taskId);
        }
    }
    taskIds.sort();

    const perTask: TaskStatsResult[] = [];
    for (const tid of taskIds) {
        perTask.push(buildTaskStats(tid, resolvedRepoRoot, eventsRoot, reviewsRoot, {
            includeReviewAttemptSummary: false
        }));
    }

    const totalEvents = perTask.reduce((sum, t) => sum + t.events_count, 0);
    const totalWall = perTask.reduce((sum, t) => sum + (t.wall_clock_seconds || 0), 0);
    const totalPass = perTask.reduce((sum, t) => sum + t.gate_pass_count, 0);
    const totalFail = perTask.reduce((sum, t) => sum + t.gate_fail_count, 0);
    const totalSavedChars = perTask.reduce((sum, t) => sum + t.token_economy.total_estimated_saved_chars, 0);
    const totalRawChars = perTask.reduce((sum, t) => sum + t.token_economy.total_raw_char_count, 0);
    const totalSaved = perTask.reduce((sum, t) => sum + t.token_economy.total_estimated_saved_tokens, 0);
    const totalRaw = perTask.reduce((sum, t) => sum + t.token_economy.total_raw_token_count_estimate, 0);
    const aggregateCharCoverageComplete = perTask.every((task) => {
        const tokenEconomy = task.token_economy;
        if (tokenEconomy.total_estimated_saved_chars <= 0 && tokenEconomy.total_estimated_saved_tokens <= 0) {
            return true;
        }
        if (tokenEconomy.total_estimated_saved_chars <= 0) {
            return false;
        }
        return tokenEconomy.chars_savings_percent != null;
    });
    const aggCharsPercent = aggregateCharCoverageComplete && totalRawChars > 0
        ? Math.round((totalSavedChars * 100.0) / totalRawChars)
        : null;
    const aggPercent = totalRaw > 0 ? Math.round((totalSaved * 100.0) / totalRaw) : null;

    return {
        tasks_analyzed: perTask.length,
        total_events: totalEvents,
        total_wall_clock_seconds: totalWall,
        total_gate_pass: totalPass,
        total_gate_fail: totalFail,
        total_estimated_saved_chars: totalSavedChars,
        total_raw_char_count: totalRawChars,
        aggregate_chars_savings_percent: aggCharsPercent,
        total_estimated_saved_tokens: totalSaved,
        total_raw_token_count_estimate: totalRaw,
        aggregate_savings_percent: aggPercent,
        per_task: perTask
    };
}
