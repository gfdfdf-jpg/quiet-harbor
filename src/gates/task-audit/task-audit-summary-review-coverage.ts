import * as path from 'node:path';
import { isInvocationReadObservationActive } from '../../core/invocation-read-observation';
import { countNextStepArrayCopy, countNextStepWork, measureNextStepPhase } from '../../core/next-step-measurement';
import { readTaskQueueEntries, type TaskQueueEntry } from '../../core/task-queue-read';
import { readTaskQueueStatusToken } from '../../core/task-queue/task-queue-status';
import type { validateReviewFindingsDispositionEvidence } from '../review/review-findings-disposition-evidence';
import { checkGroupedPublicationRegistry, readGroupedCompletionMarker } from '../review/review-follow-up-lineage';
import { getValidationTerminalViolations } from '../review/validation-terminal';
import { joinOrchestratorPath } from '../shared/helpers';
import { resolveCurrentNoOpPreflightPath } from '../task-mode/no-op';
import { auditCoverageLane, type CoverageAuditScope, type ReviewCoverageAuditEntry } from './task-audit-summary-coverage-lane';
import {
    safeReadJson,
    safeReviewArtifactFileSha256
} from './task-audit-summary-review-common';

export { resolveAuditedReviewCoverageScope, type ReviewCoverageAuditEntry } from './task-audit-summary-coverage-lane';

export interface ReviewCoverageAuditSummary {
    pending_grouped_follow_up_lanes?: string[];
    validation_violations?: string[];
    status: 'COMPLETE' | 'INCOMPLETE' | 'NOT_REQUIRED';
    entries: ReviewCoverageAuditEntry[];
    omitted_obligation_ids: string[];
    review_execution_modes: {
        full_count: number;
        delta_count: number;
        legacy_unknown_count: number;
    };
    visible_summary_line: string;
}

/** Grouped follow-ups published for the current completion. The registry is read once, for the first lane that asks. */
function createNativePublicationCheck(repoRoot: string, taskId: string, taskQueueRows: CoverageAuditScope['taskQueueRows']): (reviewType: string) => boolean {
    let publishedLanes: ReadonlySet<string> | undefined;
    return (reviewType) => {
        if (!publishedLanes) {
            const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
            const completion = readGroupedCompletionMarker(eventsRoot, taskId);
            if (!completion) return true;
            const publications = checkGroupedPublicationRegistry(repoRoot, taskId, taskQueueRows);
            publishedLanes = new Set([...publications?.values() || []]
                .filter(publication => publication.completion_event_sha256 === completion.eventSha256)
                .flatMap(publication => publication.lanes.map(lane => lane.review_type)));
        }
        return publishedLanes.has(reviewType);
    };
}

export function buildReviewCoverageAuditSummary(options: {
    reviewsRoot: string;
    taskId: string;
    requiredReviews: Record<string, boolean>;
    completionPassed?: boolean;
    orderedEvents?: readonly Record<string, unknown>[];
    taskQueueEntries?: ReadonlyMap<string, TaskQueueEntry>;
}): ReviewCoverageAuditSummary {
    return measureNextStepPhase('review_coverage', () => {
    const reuseObservedCoverage = isInvocationReadObservationActive();
    const entries: ReviewCoverageAuditEntry[] = [];
    const pendingGroupedLanes: string[] = [];
    const dispositionEvidence: Record<string, ReturnType<typeof validateReviewFindingsDispositionEvidence> | null> = {};
    const repoRoot = path.resolve(options.reviewsRoot, '..', '..', '..');
    let preflightPath = path.join(options.reviewsRoot, `${options.taskId}-preflight.json`);
    let preflightResolutionError: unknown;
    try { preflightPath = resolveCurrentNoOpPreflightPath(repoRoot, options.taskId); }
    catch (error) { preflightResolutionError = error; }
    const preflight = safeReadJson(preflightPath);
    const preflightSha256 = safeReviewArtifactFileSha256(preflightPath);
    const taskQueueEntries = preflight
        ? options.taskQueueEntries ?? readTaskQueueEntries(repoRoot)
        : null;
    const taskQueueRows = taskQueueEntries
        ? countNextStepArrayCopy('visit:task-audit-summary-review-coverage:copy:132', [...taskQueueEntries.values()]).map(({ taskId, notes }) => (countNextStepWork('visit:task-audit-summary-review-coverage:event:132'), ({ taskId, notes })))
        : undefined;
    const inspection = preflight
        && readTaskQueueStatusToken(taskQueueEntries?.get(options.taskId)?.status ?? null) === 'DONE'
        ? 'retained_completed' : 'active';
    const scope: CoverageAuditScope = {
        repoRoot, reviewsRoot: options.reviewsRoot, taskId: options.taskId, completionPassed: options.completionPassed,
        orderedEvents: options.orderedEvents, preflightPath, preflight, preflightSha256, preflightResolutionError,
        reuseObservedCoverage, inspection, taskQueueRows,
        hasNativePublication: createNativePublicationCheck(repoRoot, options.taskId, taskQueueRows)
    };
    for (const reviewType of Object.keys(options.requiredReviews).filter((key) => options.requiredReviews[key]).sort()) {
        const lane = auditCoverageLane(scope, reviewType);
        entries.push(lane.entry);
        if (lane.disposition) dispositionEvidence[reviewType] = lane.disposition;
        if (lane.pendingPublication) pendingGroupedLanes.push(reviewType);
    }
    const validationViolations = getValidationTerminalViolations({ repoRoot, taskId: options.taskId, preflight, preflightPath,
        requiredReviews: options.requiredReviews,
        inspection, dispositionEvidence,
        artifacts: Object.fromEntries(Object.keys(options.requiredReviews).map(lane => [lane, {
            content: JSON.stringify(safeReadJson(path.join(options.reviewsRoot, `${options.taskId}-${lane}.md`))),
            receipt: safeReadJson(path.join(options.reviewsRoot, `${options.taskId}-${lane}-receipt.json`))
        }])) });
    const incomplete = entries.filter((entry) => (countNextStepWork('visit:task-audit-summary-review-coverage:event:373'), entry.status === 'INCOMPLETE'));
    const omitted = [...new Set(incomplete.flatMap((entry) =>
        entry.omitted_obligation_ids.map((id) => `${entry.review_type}:${id}`)
    ))].sort();
    const status = validationViolations.length > 0 ? 'INCOMPLETE' : entries.length === 0
        ? 'NOT_REQUIRED'
        : incomplete.length > 0 ? 'INCOMPLETE' : 'COMPLETE';
    const totals = entries.reduce((acc, entry) => (countNextStepWork('visit:task-audit-summary-review-coverage:event:380'), ({
        completed: acc.completed + entry.completed_obligation_count,
        required: acc.required + entry.obligation_count
    })), { completed: 0, required: 0 });
    const executionModes = entries.reduce((acc, entry) => {
        countNextStepWork('visit:task-audit-summary-review-coverage:event:384');
        if (entry.review_execution_mode === 'FULL') acc.full_count += 1;
        else if (entry.review_execution_mode === 'DELTA') acc.delta_count += 1;
        else acc.legacy_unknown_count += 1;
        return acc;
    }, { full_count: 0, delta_count: 0, legacy_unknown_count: 0 });
    return {
        status,
        pending_grouped_follow_up_lanes: pendingGroupedLanes,
        validation_violations: validationViolations,
        entries,
        omitted_obligation_ids: omitted,
        review_execution_modes: executionModes,
        visible_summary_line:
            `Review coverage: status=${status}; obligations=${totals.completed}/${totals.required}; ` +
            `modes=FULL:${executionModes.full_count},DELTA:${executionModes.delta_count},legacy_unknown:${executionModes.legacy_unknown_count}; ` +
            `incomplete_reviews=${incomplete.map((entry) => entry.review_type).join(',') || 'none'}; ` +
            `omitted=${omitted.join(',') || 'none'}` + (validationViolations.length ? `; ${validationViolations.join(' | ')}` : '')
    };

    });
}
