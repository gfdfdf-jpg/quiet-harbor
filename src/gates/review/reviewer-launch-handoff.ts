import * as path from 'node:path';
import { normalizePath } from '../shared/helpers';

/** What the main agent needs to launch one prepared reviewer; every other detail stays in the launch file. */
export interface PreparedReviewerLaunch {
    review_type: string;
    /** The one line to hand to the new reviewer, who reads its prompt from the named input file itself. */
    handoff_line: string;
    /** The main-agent launch file with every path, hash, command variant and the copy-paste prompt. */
    launch_file: string;
}

export function describePreparedReviewerLaunch(launch: {
    repoRoot: string;
    reviewType: string;
    launchArtifactPath: string;
    launchInputArtifactPath: string;
}): PreparedReviewerLaunch {
    const repoRoot = path.resolve(launch.repoRoot);
    return {
        review_type: launch.reviewType,
        handoff_line: `Read the UTF-8 file "${normalizePath(path.resolve(repoRoot, launch.launchInputArtifactPath))}" in full `
            + 'and follow its copy_paste_reviewer_launch_prompt exactly.',
        launch_file: normalizePath(path.relative(repoRoot, path.resolve(repoRoot, launch.launchArtifactPath)))
    };
}

export function formatReviewerLaunchDemand(reviewType: string): string {
    return `Launch a new '${reviewType}' reviewer now, no operator decision is needed.`;
}

/** The complete launch text for the main agent; the caller prints the one command to run after the launch below it. */
export function formatPreparedReviewerLaunchLines(launch: PreparedReviewerLaunch): string[] {
    return [
        `Next: ${formatReviewerLaunchDemand(launch.review_type)} Only the designated launcher delegates. Verify the receipt after direct submission. Relay JSON only as fallback. `
            + 'Hand the reviewer exactly the one line between the markers, then run the command below.',
        '--- BEGIN LINE FOR THE REVIEWER ---',
        launch.handoff_line,
        '--- END LINE FOR THE REVIEWER ---',
        'Use a fresh independent reviewer in this client. Use the actual returned ID or canonical session path as --provider-invocation-id, agent:<id> as --reviewer-identity and the actual launch source as --attestation-source. Never invent an ID. If the reply says AWAITING_START, run the start command below once and check the receipt.',
        `Details: ${launch.launch_file}. Only if this client cannot give the reviewer a file path, paste its `
            + 'copy_paste_reviewer_launch_prompt instead and run its record_reviewer_delegation_started_copy_paste_prompt_command.'
    ];
}
