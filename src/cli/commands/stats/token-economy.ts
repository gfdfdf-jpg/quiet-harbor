import * as path from 'node:path';
import {
    getGateOutputCompactionLabel,
    getReviewContextOutputLabel,
    summarizeOutputCompactionBreakdown
} from '../../../gate-runtime/output-compaction-reporting';
import { coerceIntLike } from '../../../gate-runtime/token-telemetry';
import { toPosix } from '../../../gates/shared/helpers';
import {
    buildTaskCycleBindingKey,
    getCurrentCycleReviewContextPaths,
    getCycleBindingSnapshotFromPayload,
    getOutputTelemetryFromPayload,
    resolveTaskCycleBindingSnapshot,
    shouldIncludeTelemetryForCurrentCycle,
    type TaskCycleBindingSnapshot
} from '../../../gates/task-events-summary/task-events-summary';
import {
    readJsonArtifactForSummary,
    resolveArtifactPathForRead,
    safeReadJson
} from '../../../gates/task-events-summary/task-events-summary-artifacts';
import { resolveEffectiveReviewLaneSetOrLegacy } from '../../../policy/effective-review-lane-set';
import type { TokenContribution, TokenEconomySummary } from './types';

/** Contributions by source: a later one replaces the earlier value but keeps its place in the breakdown. */
type ContributionsBySource = Map<string, TokenContribution>;

function getReviewContextSummary(payload: Record<string, unknown> | null | undefined): TokenContribution | null {
    if (!payload || typeof payload !== 'object') return null;
    const ruleContext = payload.rule_context as Record<string, unknown> | null | undefined;
    if (!ruleContext || typeof ruleContext !== 'object') return null;
    const summary = ruleContext.summary as Record<string, unknown> | null | undefined;
    if (!summary || typeof summary !== 'object') return null;
    const savedTokens = coerceIntLike(summary.estimated_saved_tokens);
    const savedChars = coerceIntLike(summary.estimated_saved_chars);
    if ((savedTokens == null || savedTokens <= 0) && (savedChars == null || savedChars <= 0)) return null;
    const rawTokenEstimate = coerceIntLike(summary.original_token_count_estimate);
    const rawCharCount = coerceIntLike(summary.original_char_count);
    const outputCharCount = coerceIntLike(summary.output_char_count);
    const reviewType = String(payload.review_type || '').trim().toLowerCase();
    return {
        label: getReviewContextOutputLabel(reviewType),
        estimated_saved_chars: savedChars != null && savedChars > 0 ? savedChars : 0,
        estimated_saved_tokens: savedTokens != null && savedTokens > 0 ? savedTokens : 0,
        raw_char_count: rawCharCount != null && rawCharCount > 0 ? rawCharCount : 0,
        output_char_count: outputCharCount != null && outputCharCount >= 0 ? outputCharCount : null,
        raw_token_count_estimate: rawTokenEstimate != null && rawTokenEstimate > 0 ? rawTokenEstimate : 0
    };
}

function getCommandOutputSourceKey(
    eventType: string,
    details: Record<string, unknown>,
    eventNumber: number,
    repoRoot: string
): string {
    if (eventType.trim().toUpperCase().startsWith('FULL_SUITE_VALIDATION_')) {
        const cycleKey = buildTaskCycleBindingKey(getCycleBindingSnapshotFromPayload(details, repoRoot));
        if (cycleKey) {
            return `command-output:full-suite-cycle:${cycleKey}`;
        }
        if (typeof details.artifact_path === 'string' && details.artifact_path.trim()) {
            const resolved = resolveArtifactPathForRead(details.artifact_path, repoRoot);
            return `command-output:${resolved ? toPosix(resolved) : details.artifact_path.trim()}`;
        }
    }
    return `command-output:event:${eventNumber}:${eventType}`;
}

function addReviewContextContributions(
    contributions: ContributionsBySource,
    container: Record<string, unknown>,
    repoRoot: string
): void {
    const artifactEvidence = container.artifact_evidence as Record<string, unknown> | null | undefined;
    const checked = artifactEvidence && Array.isArray(artifactEvidence.checked)
        ? artifactEvidence.checked as Record<string, unknown>[]
        : [];
    for (const entry of checked) {
        if (!entry || typeof entry !== 'object' || !entry.review_context_path) continue;
        const artifact = readJsonArtifactForSummary(entry.review_context_path, repoRoot);
        if (!artifact) continue;
        const summary = getReviewContextSummary(artifact.payload);
        if (summary) contributions.set(`review-context:${artifact.path}`, summary);
    }
}

function addEventContributions(
    contributions: ContributionsBySource,
    event: Record<string, unknown>,
    eventNumber: number,
    currentCycle: TaskCycleBindingSnapshot | null,
    repoRoot: string
): void {
    const rawDetails = event && typeof event === 'object' ? event.details : null;
    if (!rawDetails || typeof rawDetails !== 'object') return;
    const details = rawDetails as Record<string, unknown>;
    const eventType = String(event.event_type || 'UNKNOWN');
    const reviewEvidence = typeof details.review_evidence_path === 'string' && details.review_evidence_path.trim()
        ? readJsonArtifactForSummary(details.review_evidence_path, repoRoot)
        : null;
    const payload = reviewEvidence?.payload || details;
    if (!shouldIncludeTelemetryForCurrentCycle(eventType, event.timestamp_utc, payload, currentCycle, repoRoot)) return;

    const telemetry = getOutputTelemetryFromPayload(payload);
    if (telemetry) {
        const sourceKey = reviewEvidence?.payload
            ? `command-output:${reviewEvidence.path}`
            : getCommandOutputSourceKey(eventType, details, eventNumber, repoRoot);
        contributions.set(sourceKey, {
            label: getGateOutputCompactionLabel(eventType),
            estimated_saved_chars: telemetry.estimated_saved_chars,
            estimated_saved_tokens: telemetry.estimated_saved_tokens,
            raw_char_count: telemetry.raw_char_count,
            output_char_count: telemetry.output_char_count,
            raw_token_count_estimate: telemetry.raw_token_count_estimate
        });
    }
    addReviewContextContributions(contributions, payload, repoRoot);
}

function readSelectedReviewTypeIds(reviewsRoot: string, taskId: string): readonly string[] {
    try {
        return resolveEffectiveReviewLaneSetOrLegacy(
            safeReadJson(path.join(reviewsRoot, `${taskId}-preflight.json`))
        ).selected_review_ids;
    } catch {
        return [];
    }
}

export function buildTokenEconomy(
    events: Record<string, unknown>[],
    repoRoot: string,
    reviewsRoot: string,
    taskId: string
): TokenEconomySummary {
    const contributions: ContributionsBySource = new Map();
    const currentCycle = resolveTaskCycleBindingSnapshot(taskId, events, repoRoot, reviewsRoot);
    events.forEach((event, index) => {
        addEventContributions(contributions, event, index + 1, currentCycle, repoRoot);
    });

    const selectedReviewTypeIds = readSelectedReviewTypeIds(reviewsRoot, taskId);
    const reviewContextPaths = currentCycle?.compile_gate_timestamp
        ? [...getCurrentCycleReviewContextPaths(events, currentCycle, repoRoot).values()]
        : selectedReviewTypeIds.map((reviewType) => path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`));
    for (const contextPath of reviewContextPaths) {
        const contextKey = `review-context:${toPosix(contextPath)}`;
        if (contributions.has(contextKey)) continue;
        const summary = getReviewContextSummary(safeReadJson(contextPath));
        if (summary) contributions.set(contextKey, summary);
    }

    const breakdown = [...contributions.values()];
    const aggregateSummary = summarizeOutputCompactionBreakdown(breakdown);
    return {
        total_estimated_saved_chars: aggregateSummary.total_estimated_saved_chars,
        total_raw_char_count: aggregateSummary.total_raw_char_count,
        total_output_char_count: aggregateSummary.total_output_char_count,
        total_estimated_saved_tokens: aggregateSummary.total_estimated_saved_tokens,
        total_raw_token_count_estimate: aggregateSummary.total_raw_token_count_estimate,
        chars_savings_percent: aggregateSummary.chars_savings_percent,
        savings_percent: aggregateSummary.savings_percent,
        breakdown,
        visible_summary_line: aggregateSummary.visible_summary_line
    };
}
