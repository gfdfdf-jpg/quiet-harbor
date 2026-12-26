import * as path from 'node:path';
import type { TaskEventIntegrity } from '../../gate-runtime/task-events';
import { emitMandatoryLifecycleEvent, LIFECYCLE_EVENT_TYPES } from '../../gate-runtime/lifecycle-events';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import {
    DEFAULT_REVIEW_EXECUTION_POLICY_MODE,
    getReviewExecutionDependencies,
    resolveReviewExecutionPolicyModeFromPreflight,
    type EffectiveReviewExecutionPolicyMode
} from '../../core/review-execution-policy';
import {
    resolveCompiledReviewDependencyGraphFromPreflight,
    type CompiledReviewDependencyGraph
} from '../../core/review-dependency-graph';
import * as gateHelpers from '../shared/helpers';
import { findLatestTimelineSequence } from '../required-reviews/required-reviews-check-dependencies';
import type { RuntimeReviewerIdentity } from './reviewer-routing';
import { restoreProvenLaneReviewerInputs } from './review-prompt-artifact';
import { findLostReviewGateEvidence } from './review-artifact-recovery';
import { noDependencyEdgeStatus, type ReviewDependencyStatus } from './review-dependency-status';
import { assessUpstreamReviewDependencyStatus, resolveRepoRootFromPreflightPath } from './review-dependency-upstream-status';

export {
    REVIEW_DEPENDENCY_BLOCKER_CODES,
    resolveValidatedUpstreamReviewDependencyStatus,
    type ReviewDependencyBlockerCode,
    type ReviewDependencyStatus
} from './review-dependency-status';
export { assessUpstreamReviewDependencyStatus } from './review-dependency-upstream-status';

export interface ReviewDependencyTimelineEvent {
    event_type: string;
    task_id?: string;
    actor?: string;
    outcome?: string;
    sequence: number;
    details: Record<string, unknown> | null;
    integrity?: TaskEventIntegrity | null;
}

export interface ReviewDependencyDiagnostics {
    reviewType: string;
    reviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode;
    requiredUpstreamReviews: string[];
    statuses: ReviewDependencyStatus[];
}

export function normalizeRequiredReviewRecord(value: unknown): Record<string, boolean> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {};
    }
    const source = value as Record<string, unknown>;
    const result: Record<string, boolean> = {};
    for (const [key, rawValue] of Object.entries(source)) {
        result[String(key).trim().toLowerCase()] = rawValue === true;
    }
    return result;
}

export function getReviewDependencyTypes(
    reviewType: string,
    requiredReviewRecord: Record<string, boolean>,
    reviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode = DEFAULT_REVIEW_EXECUTION_POLICY_MODE,
    dependencyGraph?: CompiledReviewDependencyGraph | null
): string[] {
    return getReviewExecutionDependencies(
        reviewType,
        requiredReviewRecord,
        reviewExecutionPolicyMode,
        dependencyGraph
    );
}

export function getRequiredUpstreamReviewsFromRecord(
    reviewType: string,
    requiredReviewRecord: Record<string, boolean>,
    reviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode = DEFAULT_REVIEW_EXECUTION_POLICY_MODE,
    dependencyGraph?: CompiledReviewDependencyGraph | null
): string[] {
    return getReviewDependencyTypes(
        reviewType,
        requiredReviewRecord,
        reviewExecutionPolicyMode,
        dependencyGraph
    );
}

export function getRequiredUpstreamReviews(
    reviewType: string,
    requiredReviews: unknown,
    reviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode = DEFAULT_REVIEW_EXECUTION_POLICY_MODE,
    dependencyGraph?: CompiledReviewDependencyGraph | null
): string[] {
    const requiredReviewRecord = normalizeRequiredReviewRecord(requiredReviews);
    return getRequiredUpstreamReviewsFromRecord(
        reviewType,
        requiredReviewRecord,
        reviewExecutionPolicyMode,
        dependencyGraph
    );
}

export function buildLatestRecordedReviewEventMap(
    events: readonly ReviewDependencyTimelineEvent[],
    latestCompilePassSequence: number | null
): Map<string, ReviewDependencyTimelineEvent> {
    const result = new Map<string, ReviewDependencyTimelineEvent>();
    if (latestCompilePassSequence == null) {
        return result;
    }
    for (let index = events.length - 1; index >= 0; index -= 1) {
        const entry = events[index];
        if (entry.sequence <= latestCompilePassSequence) {
            break;
        }
        if (entry.event_type !== 'REVIEW_RECORDED') {
            continue;
        }
        const normalizedReviewType = String(entry.details?.review_type || entry.details?.reviewType || '').trim().toLowerCase();
        if (!normalizedReviewType || result.has(normalizedReviewType)) {
            continue;
        }
        result.set(normalizedReviewType, entry);
    }
    return result;
}

export function buildReviewDependencyDiagnostics(options: {
    taskId: string;
    preflightPath: string;
    preflightPayload: Record<string, unknown>;
    reviewType: string;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    taskModePath?: string | null;
    runtimeReviewerIdentity?: RuntimeReviewerIdentity | null;
}): ReviewDependencyDiagnostics {
    const reviewExecutionPolicyMode = resolveReviewExecutionPolicyModeFromPreflight(options.preflightPayload);
    const dependencyGraph = resolveCompiledReviewDependencyGraphFromPreflight(
        options.preflightPayload,
        reviewExecutionPolicyMode
    );
    const upstreamReviewTypes = getRequiredUpstreamReviews(
        options.reviewType,
        options.preflightPayload.required_reviews,
        reviewExecutionPolicyMode,
        dependencyGraph
    );
    if (upstreamReviewTypes.length === 0) {
        return {
            reviewType: options.reviewType,
            reviewExecutionPolicyMode,
            requiredUpstreamReviews: [],
            statuses: [noDependencyEdgeStatus(options.reviewType)]
        };
    }
    const latestCompilePassSequence = findLatestTimelineSequence(
        options.timelineEvents,
        (entry) => entry.event_type === 'COMPILE_GATE_PASSED'
    );
    const latestRecordedReviewByType = buildLatestRecordedReviewEventMap(options.timelineEvents, latestCompilePassSequence);
    // Without a compile pass no recorded review counts, not even as history.
    const latestAnyRecordedReviewByType = buildLatestRecordedReviewEventMap(
        options.timelineEvents,
        latestCompilePassSequence == null ? null : Number.NEGATIVE_INFINITY
    );
    const currentPreflightHashSha256 = String(readReviewArtifactFileSha256(options.preflightPath) || '').trim().toLowerCase() || null;
    const dependencyStatuses = upstreamReviewTypes.map((upstreamReviewType) => assessUpstreamReviewDependencyStatus({
        taskId: options.taskId,
        preflightPath: options.preflightPath,
        preflightPayload: options.preflightPayload,
        preflightHashSha256: currentPreflightHashSha256,
        latestRecordedReviewByType,
        latestAnyRecordedReviewByType,
        upstreamReviewType,
        timelineEvents: options.timelineEvents,
        taskModePath: String(options.taskModePath || '').trim(),
        runtimeReviewerIdentity: options.runtimeReviewerIdentity || null
    }));
    return {
        reviewType: options.reviewType,
        reviewExecutionPolicyMode,
        requiredUpstreamReviews: upstreamReviewTypes,
        statuses: dependencyStatuses
    };
}

export function assertRequiredUpstreamReviewDependencies(options: {
    taskId: string;
    preflightPath: string;
    preflightPayload: Record<string, unknown>;
    reviewType: string;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    taskModePath?: string | null;
    runtimeReviewerIdentity?: RuntimeReviewerIdentity | null;
}): void {
    let dependencyDiagnostics = buildReviewDependencyDiagnostics(options);
    let restored = false;
    for (const status of dependencyDiagnostics.statuses) {
        if (!status.dependencyEdge || status.ready) continue;
        // The upstream reviewer already ran: only inputs its recorded result proved intact may be restored.
        restored = restoreProvenLaneReviewerInputs({ repoRoot: resolveRepoRootFromPreflightPath(options.preflightPath),
            taskId: options.taskId, reviewType: status.reviewType, reviewsRoot: path.dirname(options.preflightPath) }) || restored;
    }
    if (restored) dependencyDiagnostics = buildReviewDependencyDiagnostics(options);
    const dependencyStatuses = dependencyDiagnostics.statuses.filter((status) => status.dependencyEdge);
    const blockedDependencies = dependencyStatuses.filter((status) => !status.ready);
    if (blockedDependencies.length === 0) {
        return;
    }

    const lostInputs = blockedDependencies.find(status => findLostReviewGateEvidence([status.reason]));
    if (lostInputs) {
        const contextPath = path.join(path.dirname(options.preflightPath), `${options.taskId}-${lostInputs.reviewType}-review-context.json`);
        const contextSha256 = readReviewArtifactFileSha256(contextPath);
        if (contextSha256) {
            // An old task may have no disposable input copy. Record the actual gate's refusal even when the
            // downstream context does not exist yet; next-step must recover this upstream lane, not retry build.
            emitMandatoryLifecycleEvent(gateHelpers.joinOrchestratorPath(resolveRepoRootFromPreflightPath(options.preflightPath), ''),
                options.taskId, LIFECYCLE_EVENT_TYPES.REVIEWER_HANDOFF_INPUTS_REJECTED, 'FAIL',
                `Upstream reviewer inputs rejected for '${options.reviewType}'.`, {
                    task_id: options.taskId,
                    review_type: options.reviewType,
                    gate: 'upstream-review-dependency',
                    upstream_review_type: lostInputs.reviewType,
                    review_context_path: gateHelpers.normalizePath(contextPath),
                    review_context_sha256: contextSha256,
                    reason: lostInputs.reason.slice(0, 2000)
                });
        }
    }

    const dependencyList = blockedDependencies.map((status) => status.reviewType).join(', ');
    const taxonomyList = blockedDependencies
        .map((status) => `${status.blockerCode || 'unknown'}=${status.reviewType}`)
        .join(', ');
    const detailList = blockedDependencies
        .map((status) => `${status.reviewType}: [${status.blockerCode || 'unknown'}] ${status.reason}`)
        .join('; ');
    throw new Error(
        `ReviewType '${options.reviewType}' is blocked until upstream reviews pass for the current cycle: ${dependencyList}. ` +
        `Run and record those reviews first. DependencyPolicy: ${dependencyDiagnostics.reviewExecutionPolicyMode}. ` +
        `BlockerTaxonomy: ${taxonomyList}. Details: ${detailList}.`
    );
}
