import { readFileSync } from 'node:fs';
import { resolveReviewerLaunchArtifactPathForWrite } from '../gate-review-handlers/launch/review-artifact-path-support';
import { getStringField } from '../gate-review-handlers/launch/review-launch-artifact-fields';
import { parseReviewLaneCommand } from '../gate-review-handlers/result/review-lane-command';
import { runTaskComposite } from './task-composite-runner';

/**
 * The reviewer supplies only its attempt and JSON. The launcher has already recorded the provider identity.
 * The normal returned phase rechecks the pinned input, delegation, paths and lane before consuming stdin.
 */
export async function submitReviewerReport(argv: string[]): Promise<void> {
    const { taskId, reviewType, repoRoot, options } = parseReviewLaneCommand(argv, {
        '--task-id': { key: 'taskId', type: 'string' },
        '--review-type': { key: 'reviewType', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' },
        '--submit-attempt': { key: 'attempt', type: 'string' },
        '--review-output-stdin': { key: 'reviewOutputStdin', type: 'boolean' }
    });
    if (!options.attempt || options.reviewOutputStdin !== true) {
        throw new Error('Direct submission requires --submit-attempt <launch-id> and --review-output-stdin.');
    }
    const launchPath = resolveReviewerLaunchArtifactPathForWrite({ repoRoot, taskId, reviewType, artifactPathValue: undefined });
    const launch = JSON.parse(readFileSync(launchPath, 'utf8')) as Record<string, unknown>;
    const field = (key: string) => getStringField(launch, key);
    if (field('reviewer_launch_attempt_id') !== options.attempt || field('task_id') !== taskId || field('review_type') !== reviewType) {
        throw new Error('This review attempt is no longer current. Stop and notify the launcher.');
    }
    if (field('attestation_state') === 'prepared') {
        throw new Error('REVIEW_SUBMISSION_UNAVAILABLE: delegation start pending. Return the original JSON to the launcher.');
    }
    const mode = field('launch_input_mode');
    if (field('attestation_state') !== 'delegation_started' || (mode !== 'launch_artifact_path' && mode !== 'copy_paste_prompt')) {
        throw new Error('REVIEW_SUBMISSION_CHECK_RECEIPT: No open delegation for this attempt. Stop and have the launcher verify its receipt.');
    }
    const result = await runTaskComposite({
        repoRoot, taskId, mode: 'advance', entryInputs: null,
        reviewerInputs: {
            phase: 'returned', reviewType, reviewerIdentity: field('reviewer_identity'),
            providerInvocationId: field('provider_invocation_id') || null,
            controllerInvocationId: field('controller_invocation_id') || null,
            attestationSource: field('attestation_source'), launchInputMode: mode,
            launchInputSha256: field('launch_input_sha256'),
            launchInputArtifactPath: mode === 'launch_artifact_path' ? field('launch_input_artifact_path') : null,
            reviewOutputPath: field('review_output_path'), reviewOutputStdin: true, forkContext: false
        }
    });
    if (!result.completed.some(step => step.operation_id === 'record-review-result')) {
        const diagnostics = result.failed?.error || result.failed?.output_lines.join('\n') || result.stop?.reason;
        if (result.completed.some(step => step.operation_id === 'complete-reviewer-launch')) {
            throw new Error('REVIEW_SUBMISSION_CHECK_RECEIPT: Completion saved. Stop and have the launcher resume this attempt. ' + (diagnostics || ''));
        }
        throw new Error(diagnostics || 'No receipt confirmed. Ask the launcher to inspect this attempt.');
    }
    console.log(`REVIEW_SUBMITTED ${taskId} ${reviewType} ${options.attempt}`);
}
