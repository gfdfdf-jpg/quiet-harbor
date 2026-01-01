import * as path from 'node:path';
import { fileSha256 } from '../../core/file-hashing';

import { readJsonFile } from '../../core/json';
import { isPlainRecord } from '../../core/records';
import { isPathRealpathInsideRoot } from '../../core/orchestrator-paths';
import {
    isAcceptedReviewTimelineRecord,
    resolveReviewDependencyDownstreamReachability,
    reviewDependenciesInvalidateDownstream,
    type CompiledReviewDependencyGraph
} from '../../core/review-dependency-graph';
import { inspectTaskEventFile } from '../../gate-runtime/task-events';
import { readInvocationVerifiedTaskEventTimeline } from '../../gate-runtime/timeline/task-events-integrity';
import { readRestartReviewClassification } from './review-remediation-classification-evidence';
import { getReviewFindingsValidationArtifactSnapshotPath } from '../review/review-findings-validation-artifact';
import { validateReviewRemediationBaselineArtifact } from './review-remediation-baseline';
import {
    resolvePersistedReviewRemediationLaneDecision,
    type ReviewRemediationDecisionClassification,
    type ReviewRemediationLaneDecision
} from './review-remediation-recovery-routing';

const TASK_ENTRY_BOUNDARY_EVENT_TYPES = new Set(['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED']);

function readVerifiedTaskEvents(timelinePath: string, taskId: string): readonly Readonly<Record<string, unknown>>[] | null {
    const verified = readInvocationVerifiedTaskEventTimeline(timelinePath, taskId);
    if (verified) {
        return verified.result.status.startsWith('PASS') ? verified.events.map((entry) => entry.event) : null;
    }
    const events: Readonly<Record<string, unknown>>[] = [];
    const inspection = inspectTaskEventFile(timelinePath, taskId, {
        onIntegrityEvent: (event) => { events.push(event); }
    });
    return inspection.status.startsWith('PASS') ? events : null;
}

const FAILED_VERDICT = /(?:^|\s)FAILED$/u;

/**
 * REVIEW_RECORDED is always written with outcome PASS, a failed review included: the verdict lives in the details
 * (the sealed cadence flag, the verdict token and the findings disposition).
 */
export function isPassedReviewRecordedEvent(event: Readonly<Record<string, unknown>>): boolean {
    const details = isPlainRecord(event.details) ? event.details : {};
    return event.event_type === 'REVIEW_RECORDED' && event.actor === 'gate' && event.outcome === 'PASS'
        && details.cadence_failed !== true
        && !FAILED_VERDICT.test(String(details.verdict_token || details.status || '').trim().toUpperCase())
        && isAcceptedReviewTimelineRecord(event as unknown as Parameters<typeof isAcceptedReviewTimelineRecord>[0]);
}

function readLaneReviewType(lane: Readonly<Record<string, unknown>>): string {
    return String(lane.review_type || '').trim().toLowerCase();
}

// Lanes are read as the receipt readers read them: an older restart can repeat more lanes than it recorded.
function readRestartInvalidatedReviewTypes(
    details: Readonly<Record<string, unknown>>,
    reviewsRoot: string,
    taskId: string
): string[] {
    const decision = details.authoritative_review_decision;
    const lanes = isPlainRecord(decision) && Array.isArray(decision.lane_decisions)
        ? decision.lane_decisions.filter(isPlainRecord)
        : [];
    if (lanes.length === 0) {
        return Array.isArray(details.invalidated_review_types)
            ? details.invalidated_review_types.map((entry) => String(entry || '').trim().toLowerCase())
            : [];
    }
    let classification: unknown;
    try {
        classification = readRestartReviewClassification({ reviewsRoot, taskId, details });
    } catch {
        return lanes.map(readLaneReviewType);
    }
    return lanes
        .map((lane) => resolvePersistedReviewRemediationLaneDecision(
            classification as ReviewRemediationDecisionClassification | undefined,
            lane as unknown as ReviewRemediationLaneDecision
        ))
        .filter((lane) => lane.invalidated && !lane.satisfied)
        .map((lane) => lane.review_type);
}

/**
 * Required reviews that a restart of this task entry invalidated and that have no fresh PASS since.
 * A materialized reuse is not a pass here: it is exactly what such a lane must not rely on. Every required
 * review is returned when the timeline cannot be authenticated, so an unreadable history repeats in FULL.
 */
export function collectUnpassedRestartInvalidatedReviewTypes(options: {
    reviewsRoot: string;
    taskId: string;
    requiredReviewTypes: readonly string[];
}): string[] {
    const timelinePath = path.join(path.dirname(options.reviewsRoot), 'task-events', `${options.taskId}.jsonl`);
    const events = readVerifiedTaskEvents(timelinePath, options.taskId);
    if (!events) {
        return [...options.requiredReviewTypes];
    }
    const unpassed = new Set<string>();
    for (const event of events) {
        const eventType = String(event.event_type || '');
        const details = isPlainRecord(event.details) ? event.details : {};
        if (TASK_ENTRY_BOUNDARY_EVENT_TYPES.has(eventType)) {
            unpassed.clear();
        } else if (eventType === 'REVIEW_RECORDED') {
            if (isPassedReviewRecordedEvent(event) && details.reused_existing_review !== true) {
                unpassed.delete(String(details.review_type || '').trim().toLowerCase());
            }
        } else if (eventType === 'REVIEW_CYCLE_RESTARTED' && event.outcome === 'PASS'
            && details.task_id === options.taskId && details.status === 'PASSED') {
            for (const reviewType of readRestartInvalidatedReviewTypes(details, options.reviewsRoot, options.taskId)) {
                unpassed.add(reviewType);
            }
        }
    }
    return options.requiredReviewTypes.filter((reviewType) => unpassed.has(reviewType));
}

function fileMatchesSha256(filePath: string, expectedSha256: string): boolean {
    try {
        return fileSha256(filePath) === expectedSha256;
    } catch {
        return false;
    }
}

/**
 * A DELTA pass covers only the fix. The rest of the scope stands on earlier results: the lane's own back to its last
 * FULL review, and the failed review the fix was measured from. Without their evidence the pass proves nothing.
 */
function standsOnLostReview(
    options: { repoRoot: string; taskId: string },
    records: readonly Readonly<Record<string, unknown>>[],
    recorded: Readonly<Record<string, unknown>>
): boolean {
    const reviewType = String(recorded.review_type);
    let index = records.indexOf(recorded);
    while (index >= 0 && records[index].reused_existing_review === true) {
        const reusedFrom = records[index].reused_from_receipt_sha256;
        index = records.slice(0, index).map(entry => entry.review_type === reviewType && entry.receipt_sha256 === reusedFrom)
            .lastIndexOf(true);
    }
    if (records[index]?.review_execution_mode !== 'DELTA') return false;
    const isLost = (artifactPath: unknown, expectedArtifactSha256: unknown, expectedReviewType: unknown): boolean =>
        !!artifactPath && !validateReviewRemediationBaselineArtifact({
            artifactPath: path.resolve(options.repoRoot, String(artifactPath)), expectedTaskId: options.taskId,
            expectedArtifactSha256: String(expectedArtifactSha256), expectedReviewType: String(expectedReviewType)
        }).valid;
    for (index -= 1; index >= 0; index -= 1) {
        const earlier = records[index];
        if (earlier.review_type !== reviewType || earlier.reused_existing_review === true) continue;
        if (isLost(earlier.remediation_baseline_snapshot_path, earlier.remediation_baseline_snapshot_sha256, reviewType)) return true;
        if (earlier.review_execution_mode === 'FULL') break;
    }
    let context: unknown = null;
    try {
        context = readJsonFile(path.resolve(options.repoRoot, String(recorded.review_context_path || '')));
    } catch { /* A lost context has its own recovery. */ }
    const execution = isPlainRecord(context) && isPlainRecord(context.review_execution) ? context.review_execution : {};
    return isPlainRecord(execution.base) && isPlainRecord(execution.delta)
        && isLost(execution.base.baseline_artifact_path, execution.base.baseline_artifact_sha256, execution.delta.origin_review_type);
}

/**
 * Reviews whose latest gate REVIEW_RECORDED in the current task entry passed, but its receipt, review artifact or an
 * immutable copy of them is missing or no longer holds the recorded bytes, or it is a DELTA result that stands on such
 * a loss. A later failed record supersedes an earlier pass. A coherent restart records lost evidence, so the next
 * cycle cannot bring the old result back from an immutable snapshot.
 */
export function collectLostRecordedReviewEvidenceTypes(options: {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    /** Names only DELTA results that stand on a lost earlier result; the result's own files are left to the caller. */
    earlierResultsOnly?: boolean;
}): string[] {
    const timelinePath = path.join(path.dirname(options.reviewsRoot), 'task-events', `${options.taskId}.jsonl`);
    const events = readVerifiedTaskEvents(timelinePath, options.taskId);
    if (!events) {
        return [];
    }
    const latest = new Map<string, Readonly<Record<string, unknown>>>();
    for (const event of events) {
        if (TASK_ENTRY_BOUNDARY_EVENT_TYPES.has(String(event.event_type || ''))) {
            latest.clear();
        } else if (event.event_type === 'REVIEW_RECORDED' && event.actor === 'gate') {
            const details = isPlainRecord(event.details) ? event.details : {};
            latest.set(String(details.review_type || '').trim().toLowerCase(), event);
        }
    }
    const records = events.filter(event => event.event_type === 'REVIEW_RECORDED' && event.actor === 'gate')
        .map(event => isPlainRecord(event.details) ? event.details : {});
    const lost: string[] = [];
    const matchesBoundFile = (value: unknown, sha256: string): boolean => {
        const resolved = path.resolve(options.repoRoot, String(value).trim());
        return isPathRealpathInsideRoot(resolved, options.repoRoot, { allowMissing: true })
            && isPathRealpathInsideRoot(resolved, options.reviewsRoot, { allowMissing: true })
            && fileMatchesSha256(resolved, sha256);
    };
    for (const [reviewType, event] of latest) {
        if (!isPassedReviewRecordedEvent(event)) continue;
        const details = isPlainRecord(event.details) ? event.details : {};
        if (options.earlierResultsOnly) {
            if (standsOnLostReview(options, records, details)) lost.push(reviewType);
            continue;
        }
        const bound = [['receipt_path', 'receipt_sha256'], ['review_artifact_path', 'review_artifact_sha256'],
            ['receipt_snapshot_path', 'receipt_snapshot_sha256'], ['review_artifact_snapshot_path', 'review_artifact_snapshot_sha256']
        ].filter(([pathKey, shaKey]) => (
            String(details[pathKey] || '').trim() && /^[0-9a-f]{64}$/u.test(String(details[shaKey] || '').trim().toLowerCase())
        ));
        const validation = isPlainRecord(details.review_findings_validation) ? details.review_findings_validation : null;
        const validationPath = String(validation?.artifact_path || '').trim();
        const validationSha = String(validation?.artifact_sha256 || '').trim().toLowerCase();
        // A later rejected recording rewrites the canonical validation; the hash-named snapshot keeps the bound bytes.
        // Only the expected hash-named snapshot of that canonical validation, bound to the same digest, counts.
        const validationSnapshotPath = String(validation?.snapshot_path || '').trim();
        const recordedIndex = events.indexOf(event);
        const correction = events.slice(recordedIndex + 1).reverse().find(later =>
            (later.event_type === 'REVIEW_OUTPUT_CORRECTION_REQUIRED'
                || later.event_type === 'REVIEW_OUTPUT_CORRECTION_FULL_REVIEW_REQUIRED')
            // A transport change can request a full review without writing another validation.
            && isPlainRecord(later.details) && later.details.validation_artifact_path
            && String(later.details.review_type || '').trim().toLowerCase() === reviewType);
        const replacement = correction?.details;
        const rewrittenByRejectedRecording = isPlainRecord(replacement)
            && typeof replacement.validation_artifact_path === 'string'
            && path.resolve(options.repoRoot, replacement.validation_artifact_path) === path.resolve(options.repoRoot, validationPath)
            && typeof replacement.validation_artifact_sha256 === 'string'
            && matchesBoundFile(validationPath, replacement.validation_artifact_sha256);
        const snapshotBound = rewrittenByRejectedRecording && !!validationSnapshotPath
            && String(validation?.snapshot_sha256 || '').trim().toLowerCase() === validationSha
            && path.resolve(options.repoRoot, validationSnapshotPath) === path.resolve(options.repoRoot,
                getReviewFindingsValidationArtifactSnapshotPath(validationPath, validationSha))
            && matchesBoundFile(validationSnapshotPath, validationSha);
        const validationLost = !!validationPath && /^[0-9a-f]{64}$/u.test(validationSha)
            && (!matchesBoundFile(validationPath, validationSha) && !snapshotBound
                || !!validationSnapshotPath && !matchesBoundFile(validationSnapshotPath, validationSha));
        if (reviewType && (validationLost || bound.some(([pathKey, shaKey]) => !matchesBoundFile(
            details[pathKey], String(details[shaKey]).trim().toLowerCase()
        )) || standsOnLostReview(options, records, details))) {
            lost.push(reviewType);
        }
    }
    return lost.sort();
}

export interface ReviewEvidenceOnlyRestartScope {
    /** Every review the restart repeats, in the order of requiredReviewTypes. */
    reviewTypes: string[];
    carriedReviewTypes: string[];
    dependentReviewTypes: string[];
}

/**
 * Dependents repeat only under a graph declared by the profile: an implied graph orders reviews,
 * it does not say that one review depends on the result of another.
 */
export function resolveReviewEvidenceOnlyRestartScope(options: {
    reviewType: string;
    requiredReviewTypes: readonly string[];
    carriedReviewTypes?: readonly string[];
    dependencyGraph?: CompiledReviewDependencyGraph | null;
}): ReviewEvidenceOnlyRestartScope {
    const carriedReviewTypes = options.requiredReviewTypes.filter((reviewType) => (
        reviewType !== options.reviewType && options.carriedReviewTypes?.includes(reviewType)
    ));
    const seeds = [options.reviewType, ...carriedReviewTypes];
    const reached = options.dependencyGraph && reviewDependenciesInvalidateDownstream(options.dependencyGraph)
        ? resolveReviewDependencyDownstreamReachability(options.dependencyGraph, seeds).affected_review_ids
        : seeds;
    const reviewTypes = options.requiredReviewTypes.filter((reviewType) => reached.includes(reviewType));
    return {
        reviewTypes,
        carriedReviewTypes,
        dependentReviewTypes: reviewTypes.filter((reviewType) => !seeds.includes(reviewType))
    };
}

function quoteReviewTypes(reviewTypes: readonly string[]): string {
    return reviewTypes.map((reviewType) => `'${reviewType}'`).join(', ');
}

/** The exact repeat set, for route texts and pending reasons: "only 'code'", or the review and what it brings along. */
export function describeReviewEvidenceOnlyRestartRepeats(
    reviewType: string,
    scope: Pick<ReviewEvidenceOnlyRestartScope, 'carriedReviewTypes' | 'dependentReviewTypes'>
): string {
    const additions = [
        scope.carriedReviewTypes.length > 0
            ? `the reviews an earlier restart invalidated that have not passed since (${quoteReviewTypes(scope.carriedReviewTypes)}, `
                + 'in the mode that restart chose)'
            : '',
        scope.dependentReviewTypes.length > 0
            ? `the reviews that depend on ${scope.carriedReviewTypes.length > 0 ? 'them' : 'it'} in the declared review graph `
                + `(${quoteReviewTypes(scope.dependentReviewTypes)})`
            : ''
    ].filter(Boolean);
    return additions.length > 0 ? `'${reviewType}' and ${additions.join(' and ')}` : `only '${reviewType}'`;
}
