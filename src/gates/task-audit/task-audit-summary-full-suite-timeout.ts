import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import type { FinalCloseoutFullSuiteTimeoutSummary } from './task-audit-summary-types';

function normalizeOptionalBoolean(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

function normalizeOptionalNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .map((entry) => String(entry || '').trim())
        .filter(Boolean);
}

function normalizeForecastExcludedReasons(value: unknown): Record<string, number> {
    if (!isPlainRecord(value)) {
        return {};
    }
    const entries: [string, number][] = [];
    for (const [reason, count] of Object.entries(value)) {
        countNextStepWork('visit:task-audit-summary-closeout-artifact:event:300');
        const normalizedCount = normalizeOptionalNumber(count);
        if (normalizedCount != null && normalizedCount > 0) {
            entries.push([reason, normalizedCount]);
        }
    }
    return Object.fromEntries(entries.sort(([left], [right]) => (countNextStepWork('visit:task-audit-summary-closeout-artifact:event:306'), left.localeCompare(right))));
}

function normalizeRepairTaskProposal(value: unknown): FinalCloseoutFullSuiteTimeoutSummary['repair_task_proposal'] {
    if (!isPlainRecord(value)) {
        return null;
    }
    const suggestedTaskId = String(value.suggested_task_id || '').trim();
    const title = String(value.title || '').trim();
    const area = String(value.area || '').trim();
    const rationale = String(value.rationale || '').trim();
    if (!suggestedTaskId || !title || !area || !rationale) {
        return null;
    }
    return {
        suggested_task_id: suggestedTaskId,
        title,
        area,
        rationale
    };
}

function formatForecastExcludedReasons(reasons: Record<string, number>): string {
    const parts = Object.entries(reasons)
        .map(([reason, count]) => (countNextStepWork('visit:task-audit-summary-closeout-artifact:event:329'), `${reason}=${count}`));
    return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

export function buildFullSuiteTimeoutSummary(
    artifact: Record<string, unknown> | null
): FinalCloseoutFullSuiteTimeoutSummary | null {
    if (!artifact) {
        return null;
    }
    const timeoutPolicy = isPlainRecord(artifact.timeout_policy) ? artifact.timeout_policy : {};
    const timeoutForecast = isPlainRecord(artifact.timeout_forecast) ? artifact.timeout_forecast : {};
    const attempts = Array.isArray(timeoutPolicy.attempts) ? timeoutPolicy.attempts : [];
    const forecastExcludedSampleReasons = normalizeForecastExcludedReasons(timeoutForecast.excluded_sample_reasons);
    const forecastExcludedSampleCount = normalizeOptionalNumber(timeoutForecast.excluded_sample_count);
    const summary: FinalCloseoutFullSuiteTimeoutSummary = {
        artifact_present: true,
        ...(isPlainRecord(artifact.command_provenance) && artifact.command_provenance.source === 'task_scoped_test_selection'
            ? { task_selection: true } : {}),
        status: typeof artifact.status === 'string' && artifact.status.trim() ? artifact.status.trim() : null,
        timed_out: normalizeOptionalBoolean(artifact.timed_out),
        timeout_blocker: normalizeOptionalBoolean(timeoutPolicy.timeout_blocker),
        timeout_retry_count: normalizeOptionalNumber(timeoutPolicy.timeout_retry_count),
        max_attempts: normalizeOptionalNumber(timeoutPolicy.max_attempts),
        attempts_count: attempts.length,
        attempts_exhausted: normalizeOptionalBoolean(timeoutPolicy.attempts_exhausted),
        warning_only_continuation: normalizeOptionalBoolean(timeoutPolicy.warning_only_continuation),
        repair_task_proposal: normalizeRepairTaskProposal(timeoutPolicy.repair_task_proposal),
        warnings: normalizeStringArray(artifact.warnings),
        forecast_warning: typeof timeoutForecast.warning === 'string' && timeoutForecast.warning.trim()
            ? timeoutForecast.warning.trim()
            : null,
        forecast_excluded_sample_count: forecastExcludedSampleCount,
        forecast_excluded_sample_reasons: forecastExcludedSampleReasons,
        visible_summary_line: ''
    };
    const attemptsText = summary.max_attempts != null
        ? `${summary.attempts_count}/${summary.max_attempts}`
        : String(summary.attempts_count);
    const warningsCount = summary.warnings.length + (summary.forecast_warning ? 1 : 0);
    summary.visible_summary_line =
        `Full-suite timeout: status=${summary.status || 'unknown'}; timed_out=${summary.timed_out ?? 'unknown'}; ` +
        `blocker=${summary.timeout_blocker ?? 'unknown'}; retry_count=${summary.timeout_retry_count ?? 'unknown'}; ` +
        `attempts=${attemptsText}; exhausted=${summary.attempts_exhausted ?? 'unknown'}; ` +
        `warning_only=${summary.warning_only_continuation ?? 'unknown'}; ` +
        `forecast_excluded=${summary.forecast_excluded_sample_count ?? 0}${formatForecastExcludedReasons(summary.forecast_excluded_sample_reasons)}; ` +
        `warnings=${warningsCount}`;
    return summary;
}
