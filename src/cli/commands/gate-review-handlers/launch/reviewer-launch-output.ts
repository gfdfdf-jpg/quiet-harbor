import { describePreparedReviewerLaunch, formatPreparedReviewerLaunchLines } from '../../../../gates/review/reviewer-launch-handoff';
import type { PreparedReviewerLaunchCommandSet, ReviewerLaunchAttempt } from './reviewer-launch-attempt';

/** The launch file keeps every path, hash, command variant and the prompt; the reviewer reads its prompt itself. */
export function printPreparedReviewerLaunch(attempt: ReviewerLaunchAttempt, commands: PreparedReviewerLaunchCommandSet): void {
    console.log([
        `REVIEWER_LAUNCH_PREPARED: ${attempt.identity.reviewType}`,
        ...formatPreparedReviewerLaunchLines(describePreparedReviewerLaunch({ ...attempt, reviewType: attempt.identity.reviewType })),
        `Next action: ${commands.recordDelegationStartedLaunchArtifactPath}`
    ].join('\n'));
}
