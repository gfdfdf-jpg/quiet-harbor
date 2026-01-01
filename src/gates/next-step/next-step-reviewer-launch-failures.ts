import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { ReviewDependencyTimelineEvent } from '../review/review-dependencies';

/** After this many failed launches without a result, only the operator decides whether to try again. */
export const MAX_LAUNCH_FAILURES_WITHOUT_RESULT = 2;

/** Launch evidence of a started reviewer that left no report before the controller session resumed. */
export const SILENT_LAUNCH_ORPHANED_REASON = 'controller_resume_after_delegation_start_with_missing_review_output';

/** Launch evidence whose control artifact or lane reservation is lost, so no launch gate accepts the attempt any more. */
export const LOST_LAUNCH_CONTROL_ORPHANED_REASON = 'launch_control_lost';

/** Launch evidence of a completed review whose report file is lost; the reviewer may still have the report. */
export const LOST_REVIEW_OUTPUT_ORPHANED_REASON = 'completed_launch_missing_review_output';

export interface LaunchFailureHistory {
    /** Failed or abandoned launches before the latest started one. */
    failures: number;
    /** The latest started launch has no completion, failure or result yet. */
    open: boolean;
}

/**
 * Launches of one review of the same code that brought no report since its last recorded result. A restart does not
 * clear them: it is the retry itself, and a started launch it leaves behind is abandoned. Another version of the code
 * clears them, and a launch prepared for the earlier version does not count when it fails later. A delivered report
 * that failed validation has its own correction route and is not counted.
 */
export function readLaunchFailuresWithoutResult(
    events: readonly ReviewDependencyTimelineEvent[], reviewType: string
): LaunchFailureHistory {
    let failures = 0;
    let codeVersion = '';
    let openAttempt: string | null = null;
    let latestPrepared: unknown = null;
    let preparedForEarlierCode: unknown = null;
    for (const { event_type: type, details } of events) {
        if (type === 'TASK_RESET') {
            failures = 0;
            openAttempt = null;
        } else if (type === 'PREFLIGHT_CLASSIFIED') {
            const classified = String(details?.scope_content_sha256 || '');
            if (classified && codeVersion && classified !== codeVersion) {
                failures = 0;
                openAttempt = null;
                preparedForEarlierCode = latestPrepared;
            }
            codeVersion = classified || codeVersion;
        } else if (String(details?.review_type || '').trim().toLowerCase() !== reviewType) {
            continue;
        } else if (type === 'REVIEWER_LAUNCH_PREPARED') {
            latestPrepared = details?.reviewer_launch_attempt_id;
        } else if (type === 'REVIEWER_DELEGATION_STARTED') {
            const attempt = String(details?.reviewer_launch_attempt_id || '');
            if (openAttempt !== null && openAttempt !== attempt) failures += 1;
            openAttempt = attempt;
        } else if (type === 'REVIEWER_LAUNCH_COMPLETED') {
            openAttempt = null;
        } else if (type === 'REVIEW_RECORDED') {
            failures = 0;
            openAttempt = null;
        } else if (type === 'REVIEWER_LAUNCH_FAILED') {
            if (details?.launch_failure_stage !== 'review_findings_validation'
                && details?.reviewer_launch_attempt_id !== preparedForEarlierCode) failures += 1;
            openAttempt = null;
        }
    }
    return { failures, open: openAttempt !== null };
}

/** Preparing another launch leaves the open one behind, which uses up the allowance like a recorded failure. */
export function requireOperatorBeforeAnotherLaunch(
    route: NextStepDecisionRoutePayload | null, reviewType: string, readEvents: () => readonly ReviewDependencyTimelineEvent[]
): NextStepDecisionRoutePayload | null {
    if (route?.nextGate !== 'prepare-reviewer-launch') return route;
    const { failures, open } = readLaunchFailuresWithoutResult(readEvents(), reviewType);
    if (!open || failures + 1 < MAX_LAUNCH_FAILURES_WITHOUT_RESULT) return route;
    return {
        ...route,
        status: 'BLOCKED',
        decision: 'operator',
        title: `Ask the operator whether to launch the '${reviewType}' reviewer again.`,
        reason: `${failures + 1} launches of the '${reviewType}' reviewer were started without a recorded result, the latest one left no report, `
            + 'so Garda does not repeat it again by itself. Ask the operator to fix the reviewer access or provider, or to allow one more attempt. '
            + `Run the command only after their explicit approval. Finished reviews of other lanes stay valid. ${route.reason}`
    };
}
