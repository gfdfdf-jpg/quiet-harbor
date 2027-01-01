import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { toPosix } from '../../gates/shared/helpers';
import {
    buildFullSuiteTimeoutForecast,
    formatFullSuiteTimeoutForecast,
    isFullSuiteNotRequiredForZeroDiffNoReviewableScope,
    type FullSuiteTimeoutAttemptEvidence,
    type FullSuiteTimeoutPolicyEvidence,
    type FullSuiteTimeoutRepairTaskProposal,
    type FullSuiteValidationResult,
    type loadFullSuiteValidationConfig
} from '../../gates/full-suite/full-suite-validation';
import { loadTaskFullSuiteConfig, MISSING_TASK_TEST_SELECTION, STALE_TASK_TEST_SELECTION } from '../../gates/full-suite/task-full-suite-config';
import type { ReportFullSuiteFreshness, ReportFullSuiteState, ReportFullSuiteSummary } from './types';

function fileSha256(filePath: string): string | null {
    try {
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            return null;
        }
        return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    } catch {
        return null;
    }
}

function safeReadJsonRecord(filePath: string): Record<string, unknown> | null {
    try {
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            return null;
        }
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

function toStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.map((entry) => String(entry || '').trim()).filter(Boolean);
}

function normalizeStatus(value: unknown): FullSuiteValidationResult['status'] | null {
    const normalized = String(value || '').trim().toUpperCase();
    if (normalized === 'PASSED' || normalized === 'FAILED' || normalized === 'WARNED' || normalized === 'SKIPPED') {
        return normalized;
    }
    return null;
}

function normalizeDurationMs(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? Math.round(value)
        : null;
}

function normalizeTimeoutRetryCount(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.floor(value)
        : 0;
}

function normalizeTimeoutAttempts(value: unknown): FullSuiteTimeoutAttemptEvidence[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const attempts: FullSuiteTimeoutAttemptEvidence[] = [];
    for (const entry of value) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            continue;
        }
        const record = entry as Record<string, unknown>;
        const attempt = typeof record.attempt === 'number' && Number.isFinite(record.attempt)
            ? Math.floor(record.attempt)
            : null;
        if (attempt == null || attempt <= 0) {
            continue;
        }
        attempts.push({
            attempt,
            exit_code: typeof record.exit_code === 'number' && Number.isFinite(record.exit_code)
                ? Math.trunc(record.exit_code)
                : null,
            timed_out: record.timed_out === true,
            ...(typeof record.cancelled === 'boolean' ? { cancelled: record.cancelled } : {})
        });
    }
    return attempts;
}

function normalizeTimeoutRepairTaskProposal(value: unknown): FullSuiteTimeoutRepairTaskProposal | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null;
    }
    const record = value as Record<string, unknown>;
    const suggestedTaskId = String(record.suggested_task_id || '').trim();
    const title = String(record.title || '').trim();
    const area = String(record.area || '').trim();
    const rationale = String(record.rationale || '').trim();
    return suggestedTaskId && title && area && rationale
        ? {
            suggested_task_id: suggestedTaskId,
            title,
            area,
            rationale
        }
        : null;
}

function normalizeTimeoutPolicy(
    value: unknown,
    config: ReturnType<typeof loadFullSuiteValidationConfig>
): FullSuiteTimeoutPolicyEvidence {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        const retryCount = normalizeTimeoutRetryCount(config.timeout_retry_count);
        return {
            timeout_blocker: config.timeout_blocker !== false,
            timeout_retry_count: retryCount,
            max_attempts: retryCount + 1,
            attempts: [],
            attempts_exhausted: false,
            warning_only_continuation: false,
            repair_task_proposal: null
        };
    }
    const record = value as Record<string, unknown>;
    const retryCount = normalizeTimeoutRetryCount(record.timeout_retry_count);
    const maxAttempts = typeof record.max_attempts === 'number' && Number.isFinite(record.max_attempts) && record.max_attempts > 0
        ? Math.floor(record.max_attempts)
        : retryCount + 1;
    return {
        timeout_blocker: record.timeout_blocker !== false,
        timeout_retry_count: retryCount,
        max_attempts: maxAttempts,
        attempts: normalizeTimeoutAttempts(record.attempts),
        attempts_exhausted: record.attempts_exhausted === true,
        warning_only_continuation: record.warning_only_continuation === true,
        repair_task_proposal: normalizeTimeoutRepairTaskProposal(record.repair_task_proposal)
    };
}

function formatDurationMs(durationMs: number | null): string | null {
    if (durationMs == null) {
        return null;
    }
    if (durationMs < 1000) {
        return `${durationMs} ms`;
    }
    const secondsText = (seconds: number): string => seconds.toFixed(1).replace(/\.0$/, '');
    const totalSeconds = durationMs / 1000;
    if (totalSeconds < 60) {
        return `${secondsText(totalSeconds)}s`;
    }
    const totalMinutes = Math.floor(totalSeconds / 60);
    const remainingSeconds = totalSeconds - totalMinutes * 60;
    if (totalMinutes < 60) {
        return `${totalMinutes}m ${secondsText(remainingSeconds)}s`;
    }
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${hours}h ${minutes}m ${secondsText(remainingSeconds)}s`;
}

function readLatestCompileGateTimestamp(eventsRoot: string, taskId: string): string | null {
    const eventFile = path.join(eventsRoot, `${taskId}.jsonl`);
    if (!fs.existsSync(eventFile) || !fs.statSync(eventFile).isFile()) {
        return null;
    }
    let latest: string | null = null;
    const lines = fs.readFileSync(eventFile, 'utf8').split(/\r?\n/);
    for (const line of lines) {
        if (!line.trim()) {
            continue;
        }
        try {
            const event = JSON.parse(line) as Record<string, unknown>;
            if (event.event_type === 'COMPILE_GATE_PASSED') {
                latest = String(event.timestamp_utc || '').trim() || latest;
            }
        } catch {
            // Ignore malformed event lines; the timeline summary reports them separately.
        }
    }
    return latest;
}

function normalizePathText(value: unknown): string | null {
    const text = String(value || '').trim();
    return text ? toPosix(text) : null;
}

function summarizeFullSuiteFreshness(options: {
    required: boolean;
    artifactExists: boolean;
    preflightPath: string;
    preflightSha256: string | null;
    latestCompileGateTimestamp: string | null;
    cycleBinding: Record<string, unknown> | null;
}): { freshness: ReportFullSuiteFreshness; mismatchReason: string | null } {
    if (!options.required) {
        return { freshness: 'not_required', mismatchReason: null };
    }
    if (!options.artifactExists) {
        return { freshness: 'missing', mismatchReason: 'Task-test validation evidence artifact is missing.' };
    }
    if (!options.cycleBinding) {
        return { freshness: 'stale', mismatchReason: 'Task-test validation artifact is missing cycle_binding.' };
    }
    const preflightPathMatches = normalizePathText(options.cycleBinding.preflight_path) === toPosix(options.preflightPath);
    const preflightShaMatches = !!options.preflightSha256
        && String(options.cycleBinding.preflight_sha256 || '').trim().toLowerCase() === options.preflightSha256;
    const compileTimestamp = options.cycleBinding.compile_gate_timestamp == null
        ? null
        : String(options.cycleBinding.compile_gate_timestamp || '').trim() || null;
    const compileMatches = !!options.latestCompileGateTimestamp
        && compileTimestamp === options.latestCompileGateTimestamp;
    if (preflightPathMatches && preflightShaMatches && compileMatches) {
        return { freshness: 'current', mismatchReason: null };
    }
    if (preflightPathMatches && preflightShaMatches && options.cycleBinding.scope_binding) {
        return {
            freshness: 'reused_current_scope',
            mismatchReason: 'Task-test validation artifact is reused for the current preflight scope.'
        };
    }
    const mismatches: string[] = [];
    if (!preflightPathMatches || !preflightShaMatches) {
        mismatches.push('preflight artifact');
    }
    if (!compileMatches) {
        mismatches.push('compile gate cycle');
    }
    return {
        freshness: 'stale',
        mismatchReason: `Task-test validation cycle binding does not match the current ${mismatches.join(', ')}.`
    };
}

function resolveFullSuiteState(options: {
    required: boolean;
    artifactExists: boolean;
    freshness: ReportFullSuiteFreshness;
    status: FullSuiteValidationResult['status'] | null;
    timedOut: boolean | null;
}): ReportFullSuiteState {
    if (!options.required) {
        return 'not_required';
    }
    if (!options.artifactExists) {
        return 'not_run';
    }
    if (options.freshness === 'stale') {
        return 'stale';
    }
    if (options.timedOut === true) {
        return 'timed_out';
    }
    if (options.status === 'PASSED') {
        return 'passed';
    }
    if (options.status === 'WARNED') {
        return 'warned';
    }
    if (options.status === 'FAILED') {
        return 'failed';
    }
    if (options.status === 'SKIPPED') {
        return 'skipped';
    }
    return 'unavailable';
}

export function buildFullSuiteSummary(
    taskId: string,
    repoRoot: string,
    eventsRoot: string,
    reviewsRoot: string
): ReportFullSuiteSummary {
    const taskFullSuite = loadTaskFullSuiteConfig(repoRoot, taskId);
    const config = taskFullSuite.config;
    const timeoutForecast = buildFullSuiteTimeoutForecast(repoRoot, config);
    const preflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
    const preflight = safeReadJsonRecord(preflightPath);
    const fullSuiteRequired = config.enabled && !(preflight && isFullSuiteNotRequiredForZeroDiffNoReviewableScope(preflight));
    const artifactPath = path.join(reviewsRoot, `${taskId}-full-suite-validation.json`);
    const artifactExists = fs.existsSync(artifactPath) && fs.statSync(artifactPath).isFile();
    const artifact = artifactExists ? safeReadJsonRecord(artifactPath) : null;
    const status = normalizeStatus(artifact?.status);
    const durationMs = normalizeDurationMs(artifact?.duration_ms);
    const timedOut = typeof artifact?.timed_out === 'boolean' ? artifact.timed_out : null;
    const timeoutPolicy = normalizeTimeoutPolicy(artifact?.timeout_policy, config);
    const cycleBinding = artifact && artifact.cycle_binding && typeof artifact.cycle_binding === 'object' && !Array.isArray(artifact.cycle_binding)
        ? artifact.cycle_binding as Record<string, unknown>
        : null;
    const freshness = summarizeFullSuiteFreshness({
        required: fullSuiteRequired,
        artifactExists,
        preflightPath,
        preflightSha256: fileSha256(preflightPath),
        latestCompileGateTimestamp: readLatestCompileGateTimestamp(eventsRoot, taskId),
        cycleBinding
    });
    if (fullSuiteRequired && taskFullSuite.selection.status !== 'current') {
        freshness.freshness = 'stale';
        freshness.mismatchReason = taskFullSuite.selection.status === 'stale' ? STALE_TASK_TEST_SELECTION : MISSING_TASK_TEST_SELECTION;
    } else if (artifact && typeof artifact.command === 'string' && artifact.command !== config.command) {
        freshness.freshness = 'stale';
        freshness.mismatchReason = 'Task-test artifact command does not match the current task command.';
    }
    const stat = artifactExists ? fs.statSync(artifactPath) : null;
    return {
        state: resolveFullSuiteState({
            required: fullSuiteRequired,
            artifactExists,
            freshness: freshness.freshness,
            status,
            timedOut
        }),
        freshness: freshness.freshness,
        enabled: config.enabled,
        required: fullSuiteRequired,
        status,
        command: typeof artifact?.command === 'string' && artifact.command.trim() ? artifact.command : config.command,
        placement: config.placement,
        duration_ms: durationMs,
        duration_human: formatDurationMs(durationMs),
        timed_out: timedOut,
        exit_code: typeof artifact?.exit_code === 'number' && Number.isFinite(artifact.exit_code) ? artifact.exit_code : null,
        timeout_blocker: timeoutPolicy.timeout_blocker,
        timeout_retry_count: timeoutPolicy.timeout_retry_count,
        timeout_max_attempts: timeoutPolicy.max_attempts,
        timeout_attempts: timeoutPolicy.attempts,
        timeout_attempts_exhausted: artifact?.timeout_policy ? timeoutPolicy.attempts_exhausted : null,
        timeout_warning_only_continuation: artifact?.timeout_policy ? timeoutPolicy.warning_only_continuation : null,
        timeout_repair_task_proposal: timeoutPolicy.repair_task_proposal,
        artifact_path: toPosix(artifactPath),
        artifact_exists: artifactExists,
        artifact_sha256: fileSha256(artifactPath),
        output_artifact_path: normalizePathText(artifact?.output_artifact_path),
        updated_at_utc: stat ? stat.mtime.toISOString() : null,
        compact_summary: toStringArray(artifact?.compact_summary),
        violations: toStringArray(artifact?.violations),
        warnings: toStringArray(artifact?.warnings),
        skip_reason: typeof artifact?.skip_reason === 'string' && artifact.skip_reason.trim() ? artifact.skip_reason : null,
        mismatch_reason: freshness.mismatchReason,
        timeout_forecast: timeoutForecast,
        timeout_forecast_label: formatFullSuiteTimeoutForecast(timeoutForecast)
    };
}
