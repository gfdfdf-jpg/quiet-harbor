import * as path from 'node:path';
import {
    getGateOutputCompactionLabel,
    getReviewContextOutputLabel,
    summarizeOutputCompactionBreakdown
} from '../../gate-runtime/output-compaction-reporting';
import { coerceIntLike } from '../../gate-runtime/token-telemetry';
import { joinOrchestratorPath, toPosix } from '../shared/helpers';
import { readJsonArtifactForSummary, resolveArtifactPathForRead, safeReadJson } from './task-events-summary-artifacts';
import {
    buildTaskCycleBindingKey,
    getCurrentCycleReviewContextPaths,
    getCycleBindingSnapshotFromPayload,
    normalizeCycleBindingPath,
    resolveTaskCycleBindingSnapshot,
    shouldIncludeTelemetryForCurrentCycle,
    type TaskCycleBindingSnapshot
} from './task-events-summary-cycle-binding';
import { resolveEffectiveReviewLaneSetOrLegacy } from '../../policy/effective-review-lane-set';

interface TokenContributionEntry {
    label: string;
    estimated_saved_chars: number;
    estimated_saved_tokens: number;
    raw_char_count: number;
    output_char_count: number | null;
    raw_token_count_estimate: number;
    output_token_count_estimate: number | null;
    source_kind: string;
    source_key: string;
    source_path?: string | null;
    source_event_type?: string | null;
    source_index?: number | null;
}

/** Keyed by source: a later contribution of the same source replaces the earlier one in its place. */
type TokenContributions = Map<string, TokenContributionEntry>;

export function getOutputTelemetryFromPayload(payload: Record<string, unknown> | null | undefined) {
    if (!payload || typeof payload !== 'object') {
        return null;
    }
    const candidate = (payload.output_telemetry && typeof payload.output_telemetry === 'object'
        ? payload.output_telemetry
        : payload) as Record<string, unknown>;
    const savedTokens = coerceIntLike(candidate.estimated_saved_tokens);
    const savedChars = coerceIntLike(candidate.estimated_saved_chars);
    if ((savedTokens == null || savedTokens <= 0) && (savedChars == null || savedChars <= 0)) {
        return null;
    }
    const rawTokenEstimate = coerceIntLike(candidate.raw_token_count_estimate);
    const outputTokenEstimate = coerceIntLike(candidate.filtered_token_count_estimate);
    const rawCharCount = coerceIntLike(candidate.raw_char_count);
    const outputCharCount = coerceIntLike(candidate.filtered_char_count);
    return {
        raw_token_count_estimate: rawTokenEstimate != null && rawTokenEstimate > 0 ? rawTokenEstimate : 0,
        output_token_count_estimate: outputTokenEstimate != null && outputTokenEstimate >= 0 ? outputTokenEstimate : null,
        estimated_saved_tokens: savedTokens != null && savedTokens > 0 ? savedTokens : 0,
        raw_char_count: rawCharCount != null && rawCharCount > 0 ? rawCharCount : 0,
        output_char_count: outputCharCount != null && outputCharCount >= 0 ? outputCharCount : null,
        estimated_saved_chars: savedChars != null && savedChars > 0 ? savedChars : 0,
        baseline_known: rawTokenEstimate != null && rawTokenEstimate > 0,
        char_baseline_known: rawCharCount != null && rawCharCount > 0
    };
}

function getReviewContextSummary(payload: Record<string, unknown> | null | undefined) {
    if (!payload || typeof payload !== 'object') {
        return null;
    }
    const ruleContext = payload.rule_context as Record<string, unknown> | null | undefined;
    if (!ruleContext || typeof ruleContext !== 'object') {
        return null;
    }
    const summary = ruleContext.summary as Record<string, unknown> | null | undefined;
    if (!summary || typeof summary !== 'object') {
        return null;
    }
    const savedTokens = coerceIntLike(summary.estimated_saved_tokens);
    const savedChars = coerceIntLike(summary.estimated_saved_chars);
    if ((savedTokens == null || savedTokens <= 0) && (savedChars == null || savedChars <= 0)) {
        return null;
    }
    const rawTokenEstimate = coerceIntLike(summary.original_token_count_estimate);
    const outputTokenEstimate = coerceIntLike(summary.output_token_count_estimate);
    const rawCharCount = coerceIntLike(summary.original_char_count);
    const outputCharCount = coerceIntLike(summary.output_char_count);
    return {
        raw_token_count_estimate: rawTokenEstimate != null && rawTokenEstimate > 0 ? rawTokenEstimate : 0,
        output_token_count_estimate: outputTokenEstimate != null && outputTokenEstimate >= 0 ? outputTokenEstimate : null,
        estimated_saved_tokens: savedTokens != null && savedTokens > 0 ? savedTokens : 0,
        raw_char_count: rawCharCount != null && rawCharCount > 0 ? rawCharCount : 0,
        output_char_count: outputCharCount != null && outputCharCount >= 0 ? outputCharCount : null,
        estimated_saved_chars: savedChars != null && savedChars > 0 ? savedChars : 0,
        baseline_known: rawTokenEstimate != null && rawTokenEstimate > 0,
        char_baseline_known: rawCharCount != null && rawCharCount > 0
    };
}

function addTokenEconomyContribution(
    contributions: TokenContributions,
    contribution: Partial<TokenContributionEntry> & {
        estimated_saved_tokens?: number;
        estimated_saved_chars?: number;
        source_key?: string;
        label?: string;
    }
): void {
    if (
        !contribution
        || ((contribution.estimated_saved_tokens || 0) <= 0 && (contribution.estimated_saved_chars || 0) <= 0)
    ) {
        return;
    }
    const sourceKey = String(contribution.source_key || '').trim();
    if (!sourceKey) {
        return;
    }
    contributions.set(sourceKey, {
        label: contribution.label || '',
        estimated_saved_chars: contribution.estimated_saved_chars || 0,
        estimated_saved_tokens: contribution.estimated_saved_tokens || 0,
        raw_char_count: contribution.raw_char_count || 0,
        output_char_count: contribution.output_char_count ?? null,
        raw_token_count_estimate: contribution.raw_token_count_estimate || 0,
        output_token_count_estimate: contribution.output_token_count_estimate ?? null,
        source_kind: contribution.source_kind || '',
        source_key: sourceKey,
        source_path: contribution.source_path || null,
        source_event_type: contribution.source_event_type || null,
        source_index: contribution.source_index || null
    });
}

function addReviewContextContribution(
    contributions: TokenContributions,
    payload: Record<string, unknown>,
    fallbackReviewType: unknown,
    contextPath: string
): void {
    const summary = getReviewContextSummary(payload);
    if (!summary) {
        return;
    }
    addTokenEconomyContribution(contributions, {
        label: getReviewContextOutputLabel(String(payload.review_type || fallbackReviewType || '')),
        ...summary,
        source_kind: 'review_context',
        source_key: `review-context:${contextPath}`,
        source_path: contextPath
    });
}

function collectReviewContextContributions(
    container: Record<string, unknown>,
    repoRoot: string | null,
    contributions: TokenContributions
): void {
    if (!container || typeof container !== 'object') {
        return;
    }
    const artifactEvidence = container.artifact_evidence as Record<string, unknown> | null | undefined;
    const checked = artifactEvidence && Array.isArray((artifactEvidence as Record<string, unknown>).checked)
        ? (artifactEvidence as Record<string, unknown>).checked as Record<string, unknown>[]
        : [];
    for (const entry of checked) {
        if (!entry || typeof entry !== 'object' || !entry.review_context_path) {
            continue;
        }
        const reviewContextArtifact = readJsonArtifactForSummary(entry.review_context_path, repoRoot);
        if (!reviewContextArtifact) {
            continue;
        }
        addReviewContextContribution(contributions, reviewContextArtifact.payload, entry.review, reviewContextArtifact.path);
    }
}

function getCommandOutputSourceKey(
    eventType: string,
    details: Record<string, unknown>,
    index: number,
    repoRoot: string | null
): string {
    const normalizedEventType = String(eventType || '').trim().toUpperCase();
    if (normalizedEventType.startsWith('FULL_SUITE_VALIDATION_')) {
        const cycleKey = buildTaskCycleBindingKey(getCycleBindingSnapshotFromPayload(details, repoRoot));
        if (cycleKey) {
            return `command-output:full-suite-cycle:${cycleKey}`;
        }
        if (typeof details.artifact_path === 'string' && details.artifact_path.trim()) {
            const normalizedPath = normalizeCycleBindingPath(details.artifact_path, repoRoot);
            if (normalizedPath) {
                return `command-output:${normalizedPath}`;
            }
        }
    }
    return `command-output:event:${index}:${eventType}`;
}

function addEventContributions(
    contributions: TokenContributions,
    event: Record<string, unknown>,
    eventNumber: number,
    currentCycle: TaskCycleBindingSnapshot | null,
    repoRoot: string | null
): void {
    const rawDetails = event && typeof event === 'object' ? event.details : null;
    if (!rawDetails || typeof rawDetails !== 'object') {
        return;
    }
    const details = rawDetails as Record<string, unknown>;
    const eventType = String(event.event_type || 'UNKNOWN');
    const reviewEvidence = typeof details.review_evidence_path === 'string' && details.review_evidence_path.trim()
        ? readJsonArtifactForSummary(details.review_evidence_path, repoRoot)
        : null;
    // Missing or empty review evidence leaves the telemetry that the event itself carries.
    const evidencePath = reviewEvidence?.payload ? reviewEvidence.path : null;
    const payload = reviewEvidence?.payload || details;
    const telemetry = getOutputTelemetryFromPayload(payload);
    if (!shouldIncludeTelemetryForCurrentCycle(eventType, event.timestamp_utc, payload, currentCycle, repoRoot)) {
        return;
    }
    if (telemetry) {
        addTokenEconomyContribution(contributions, {
            label: getGateOutputCompactionLabel(eventType),
            ...telemetry,
            source_kind: 'command_output',
            source_key: evidencePath
                ? `command-output:${evidencePath}`
                : getCommandOutputSourceKey(eventType, details, eventNumber, repoRoot),
            source_path: evidencePath,
            source_event_type: eventType,
            source_index: eventNumber
        });
    }
    collectReviewContextContributions(payload, repoRoot, contributions);
}

/** Before a compile gate no recorded cycle names the contexts, so the selected review lanes do. */
function resolveReviewContextPaths(
    taskId: string,
    events: Record<string, unknown>[],
    currentCycle: TaskCycleBindingSnapshot | null,
    repoRoot: string | null,
    reviewsRootOverride?: string | null
): Map<string, string> {
    const resolvedReviewsRoot = reviewsRootOverride
        ? path.resolve(String(reviewsRootOverride))
        : repoRoot
            ? joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'))
            : null;
    const contextPaths = currentCycle?.compile_gate_timestamp && repoRoot
        ? getCurrentCycleReviewContextPaths(events, currentCycle, repoRoot)
        : new Map<string, string>();
    if (!currentCycle?.compile_gate_timestamp && resolvedReviewsRoot) {
        let reviewTypeIds: readonly string[] = [];
        try {
            reviewTypeIds = resolveEffectiveReviewLaneSetOrLegacy(
                safeReadJson(path.join(resolvedReviewsRoot, `${taskId}-preflight.json`))
            ).selected_review_ids;
        } catch {
            reviewTypeIds = [];
        }
        for (const reviewType of reviewTypeIds) {
            contextPaths.set(reviewType, path.join(resolvedReviewsRoot, `${taskId}-${reviewType}-review-context.json`));
        }
    }
    return contextPaths;
}

export function buildTokenEconomySummary(
    taskId: string,
    events: Record<string, unknown>[],
    repoRoot: string | null,
    reviewsRootOverride?: string | null
) {
    const contributions: TokenContributions = new Map();
    const currentCycle = resolveTaskCycleBindingSnapshot(taskId, events, repoRoot, reviewsRootOverride);
    for (let index = 0; index < events.length; index += 1) {
        addEventContributions(contributions, events[index], index + 1, currentCycle, repoRoot);
    }

    const reviewContextPaths = resolveReviewContextPaths(taskId, events, currentCycle, repoRoot, reviewsRootOverride);
    for (const [reviewType, contextPath] of reviewContextPaths.entries()) {
        const resolvedPath = resolveArtifactPathForRead(contextPath, repoRoot);
        if (!resolvedPath || contributions.has(`review-context:${toPosix(resolvedPath)}`)) {
            continue;
        }
        const payload = safeReadJson(resolvedPath);
        if (payload) {
            addReviewContextContribution(contributions, payload, reviewType, toPosix(resolvedPath));
        }
    }

    const breakdown = [...contributions.values()];
    const aggregateSummary = summarizeOutputCompactionBreakdown(breakdown);

    return {
        total_estimated_saved_chars: aggregateSummary.total_estimated_saved_chars,
        total_raw_char_count: aggregateSummary.total_raw_char_count,
        total_output_char_count: aggregateSummary.total_output_char_count,
        total_estimated_saved_tokens: aggregateSummary.total_estimated_saved_tokens,
        total_raw_token_count_estimate: aggregateSummary.total_raw_token_count_estimate,
        total_output_token_count_estimate: aggregateSummary.total_output_token_count_estimate,
        baseline_known: aggregateSummary.baseline_known,
        char_baseline_known: aggregateSummary.char_baseline_known,
        measurable_part_count: aggregateSummary.measurable_part_count,
        breakdown,
        visible_summary_line: aggregateSummary.visible_summary_line
    };
}
