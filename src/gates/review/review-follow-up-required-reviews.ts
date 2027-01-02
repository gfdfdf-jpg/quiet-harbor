import * as fs from 'node:fs';
import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import { inspectTaskEventFile } from '../../gate-runtime/task-events';
import { isValidatedCompletionFinalizationFailure } from '../completion/completion-finalization-retry';
import { readFreshGroupedCompletion } from '../completion/grouped-completion-evidence';
import { getCompletionGateFinalizationLockPath } from '../locks/finalization-lock';
import { reviewStateHasSatisfiedEvidence } from '../next-step/next-step-review-evidence';
import { readReviewArtifactState } from '../next-step/next-step-review-artifact-readers';
import { fileSha256, joinOrchestratorPath } from '../shared/helpers';
import { normalizeText, readJsonFile } from './review-follow-up-input-files';
import { normalizeSha256 } from './review-follow-up-obligations';
import type { FollowUpMaterializationContext } from './review-follow-up-queue-rows';

/** What the task timeline recorded since the latest compile. */
export interface GroupedCompletionTimeline {
    completionPassed: boolean;
    groupedCloseout: boolean;
    recordedReceipts: ReadonlyMap<string, string>;
}

function readGroupedCompletionTimeline(eventsRoot: string, taskId: string): GroupedCompletionTimeline {
    let completionPassed = false;
    let groupedCloseout = false;
    const recordedReceipts = new Map<string, string>();
    const inspection = inspectTaskEventFile(path.join(eventsRoot, taskId + '.jsonl'), taskId, { onIntegrityEvent(event) {
        switch (event.event_type) {
        case 'COMPLETION_GATE_PASSED':
            completionPassed = event.outcome === 'PASS' && event.actor === 'gate';
            groupedCloseout = isPlainRecord(event.details) && event.details.grouped_follow_up_closeout === true;
            break;
        case 'COMPLETION_GATE_FAILED':
            // A retry still needs a fresh completion PASS, but the reviewed inputs have not changed.
            if (!isValidatedCompletionFinalizationFailure(event)) recordedReceipts.clear();
            completionPassed = false;
            break;
        case 'TASK_MODE_ENTERED':
        case 'PREFLIGHT_CLASSIFIED':
        case 'COMPILE_GATE_PASSED':
        case 'COMPILE_GATE_FAILED':
            recordedReceipts.clear();
            completionPassed = false;
            break;
        case 'REVIEW_RECORDED': {
            const details = isPlainRecord(event.details) ? event.details : {};
            const lane = normalizeText(details.review_type ?? details.reviewType).toLowerCase();
            const receiptHash = normalizeSha256(details.receipt_sha256 ?? details.receiptSha256);
            if (event.actor === 'gate' && event.outcome === 'PASS' && lane && receiptHash) {
                recordedReceipts.set(lane, receiptHash);
            } else if (lane) recordedReceipts.delete(lane);
            completionPassed = false;
            break;
        }
        case 'REVIEW_GATE_FAILED':
        case 'REVIEW_GATE_PASSED':
        case 'REVIEW_GATE_PASSED_WITH_OVERRIDE':
            completionPassed = false;
        }
    } });
    return { completionPassed: completionPassed && inspection.violations.length === 0, groupedCloseout, recordedReceipts };
}

function needsCompleteGroup(
    supplied: readonly string[], expected: ReadonlySet<string>, requireExactSet: boolean
): boolean {
    return [...expected].some(type => !supplied.includes(type))
        || (requireExactSet && supplied.some(type => !expected.has(type)));
}

/**
 * Checks that every required review of the current cycle is complete before a grouped child is published.
 * The timeline is null when an earlier mismatch already stopped the check.
 */
export function inspectGroupedRequiredReviews(params: {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    reviewTypes: readonly string[];
    materializationContext: FollowUpMaterializationContext;
    requireWholeGroup?: boolean;
}): { violations: string[]; timeline: GroupedCompletionTimeline | null } {
    const { repoRoot, reviewsRoot, taskId, reviewTypes, materializationContext } = params;
    const stopped = (...violations: string[]) => ({ violations, timeline: null });
    if (materializationContext.mode !== 'grouped_by_parent') {
        return stopped();
    }
    const canonicalReviewsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    if (path.resolve(reviewsRoot) !== path.resolve(canonicalReviewsRoot)) {
        return stopped('Grouped follow-up publication requires the canonical reviews root.');
    }
    const preflightPath = path.join(canonicalReviewsRoot, `${taskId}-preflight.json`);
    const preflightRead = readJsonFile(preflightPath, 'Preflight artifact');
    if (!preflightRead.value) {
        return stopped(...preflightRead.violations, 'Grouped follow-up materialization requires the current preflight artifact.');
    }
    const preflightSha256 = fileSha256(preflightPath);
    if (!preflightSha256 || preflightSha256 !== materializationContext.preflight_sha256) {
        return stopped('Grouped follow-up preflight changed before required review completion could be verified.');
    }
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    const requiredReviews = isPlainRecord(preflightRead.value.required_reviews)
        ? preflightRead.value.required_reviews
        : {};
    const violations: string[] = [];
    const configuredRequiredReviewTypes = Object.keys(requiredReviews)
        .filter((key) => requiredReviews[key] === true)
        .sort();
    const timeline = readGroupedCompletionTimeline(eventsRoot, taskId);
    const requiresBoundCompletion = timeline.groupedCloseout || configuredRequiredReviewTypes.length > 0;
    if (!timeline.completionPassed
        || (requiresBoundCompletion && !readFreshGroupedCompletion(repoRoot, taskId))
        || fs.existsSync(getCompletionGateFinalizationLockPath(reviewsRoot, taskId))) {
        violations.push('Grouped follow-up publication requires a current passing completion gate with finalization finished.');
    }
    for (const reviewType of reviewTypes) {
        if (configuredRequiredReviewTypes.length && requiredReviews[reviewType] !== true) {
            violations.push(`Grouped follow-up review lane '${reviewType}' is not configured in current required_reviews.`);
        }
    }
    const expectedLaneTypes = new Set<string>();
    for (const reviewType of configuredRequiredReviewTypes) {
        const state = readReviewArtifactState(
            reviewsRoot, taskId, reviewType, preflightPath, preflightSha256, preflightRead.value, repoRoot
        );
        if (!state.ready || !reviewStateHasSatisfiedEvidence(repoRoot, eventsRoot, taskId, state)) {
            violations.push(
                `Grouped follow-up required review lane '${reviewType}' is not complete with independently ` +
                'attested evidence for the current cycle: ' +
                `${state.violations.join(' ') || state.failureReason || 'review evidence is not ready'}.`
            );
        }
        if ((state.reviewFindingsDisposition?.counts_by_action.create_follow_up ?? 0) > 0 || state.retainedPendingFollowUpCount) {
            expectedLaneTypes.add(reviewType);
        }
    }
    if (params.requireWholeGroup && needsCompleteGroup(reviewTypes, expectedLaneTypes, requiresBoundCompletion)) {
        violations.push('Grouped follow-up publication requires every deferred review lane: ' +
            [...expectedLaneTypes].sort().join(', ') + '.');
    }
    return { violations, timeline };
}
