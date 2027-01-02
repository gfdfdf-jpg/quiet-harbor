import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { deliverReviewerOutput, markSubmittedOutput } from '../../../gates/review/review-output-copy';
import { withReviewerLaunchLaneTransaction } from '../gate-review-handlers/launch/reviewer-launch-lane-transaction';
import { assertOutputMatchesPinnedHandoff } from '../gate-review-handlers/launch/review-launch-completion-output';
import { runReviewOutputSelfCheck } from '../gate-review-handlers/result/review-output-self-check';
import { resolveCanonicalReviewPaths, assertReviewContextContractOrThrow, getReviewTreeStateSha256 } from '../gate-review-handlers/support/review-handler-public-support';
import { resolveReviewerLaunchArtifactPathForWrite } from '../gate-review-handlers/launch/review-artifact-path-support';
import { getStringField } from '../gate-review-handlers/launch/review-launch-artifact-fields';
import { parseReviewLaneCommand } from '../gate-review-handlers/result/review-lane-command';
import { runTaskComposite } from './task-composite-runner';

/** A blocking client can only register the actual reviewer after this command returns. */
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
    const current = () => {
        const launch = JSON.parse(readFileSync(launchPath, 'utf8')) as Record<string, unknown>;
        if (launch.reviewer_launch_attempt_id !== options.attempt || launch.task_id !== taskId || launch.review_type !== reviewType) {
            throw new Error('This review attempt is no longer current. Stop and notify the launcher.');
        }
        return launch;
    };
    const lane = { repoRoot, taskId, reviewType };
    const original = current();
    if (original.attestation_state !== 'prepared') return finishSubmittedReview(lane, original, true);

    // Drain stdin before locking. The start and this write are ordered by the same lane transaction.
    const { readReviewOutputFromStdin } = await import('../gate-review-handlers');
    const report = await readReviewOutputFromStdin(16 * 1024 * 1024);
    if (!report.trim()) throw new Error('REVIEW_SUBMISSION_UNAVAILABLE: supply the complete report on stdin.');
    const started = await withReviewerLaunchLaneTransaction(launchPath, async () => {
        const launch = current();
        if (!['prepared', 'delegation_started'].includes(String(launch.attestation_state))) {
            throw new Error('REVIEW_SUBMISSION_CHECK_RECEIPT: This delegation is no longer open.');
        }
        await runReviewOutputSelfCheck(lane, { reviewOutputStdin: true }, {
            resolveCanonicalReviewPaths, assertReviewContextContractOrThrow, getReviewTreeStateSha256,
            readReviewOutputFromStdin: async () => report
        }, true);
        const output = getStringField(launch, 'review_output_path');
        assertOutputMatchesPinnedHandoff(repoRoot, getStringField(launch, 'reviewer_launch_input_artifact_path'), launch, output, output);
        try {
            const digest = deliverReviewerOutput(repoRoot, taskId, reviewType, output, Buffer.from(report));
            markSubmittedOutput(repoRoot, output, digest);
        } catch (error) {
            if (['EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')
                && !existsSync(path.resolve(repoRoot, output))) {
                throw new Error('REVIEW_SUBMISSION_UNAVAILABLE: Return the unchanged JSON to the launcher. ' + String(error));
            }
            throw new Error('REVIEW_SUBMISSION_CHECK_RECEIPT: Could not confirm delivery. ' + String(error));
        }
        return launch.attestation_state === 'delegation_started' ? launch : null;
    });
    if (started) return finishSubmittedReview(lane, started);
    console.log(`REVIEW_SUBMITTED ${taskId} ${reviewType} ${options.attempt} AWAITING_START`);
}

export async function finishSubmittedReview(
    { repoRoot, taskId, reviewType }: { repoRoot: string; taskId: string; reviewType: string },
    launch: Record<string, unknown>, stdin = false
): Promise<void> {
    const field = (key: string) => getStringField(launch, key);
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
            reviewOutputPath: field('review_output_path'), reviewOutputStdin: stdin, forkContext: false
        }
    });
    if (!result.completed.some(step => step.operation_id === 'record-review-result')) {
        const diagnostics = result.failed?.error || result.failed?.output_lines.join('\n') || result.stop?.reason;
        if (result.completed.some(step => step.operation_id === 'complete-reviewer-launch')) {
            if (!result.failed && diagnostics?.startsWith('No current navigator action matches')) {
                console.log(`REVIEW_SUBMITTED ${taskId} ${reviewType} ${field('reviewer_launch_attempt_id')} RECEIPT_PENDING`);
                return;
            }
            throw new Error('REVIEW_SUBMISSION_CHECK_RECEIPT: Completion saved. Stop and have the launcher resume this attempt. ' + (diagnostics || ''));
        }
        throw new Error(diagnostics || 'No receipt confirmed. Ask the launcher to inspect this attempt.');
    }
    console.log(`REVIEW_SUBMITTED ${taskId} ${reviewType} ${field('reviewer_launch_attempt_id')}`);
}
