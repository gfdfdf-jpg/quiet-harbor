import * as path from 'node:path';
import type {
    NextStepRecordReviewRoutingArguments, NextStepReviewerBookkeepingArguments, NextStepReviewerBookkeepingOperation
} from '../../../gates/next-step/next-step-command-execution';
import type { TaskCompositeReviewerInputs } from '../../../gates/next-step/next-step-composite-action';
import { reviewerLaunchPathsEqual } from '../gate-review-handlers/launch/reviewer-launch-lane-transaction';
import { findInvalidDefaultPreflight } from '../gate-reset-preflight';
import { captureHandlerOutput, type TaskCompositeOperationOutcome } from './task-composite-handler-output';

function boundPathsMatch(repoRoot: string, actual: string | null, expected: string | null): boolean {
    if (actual === null || expected === null) return actual === expected;
    return reviewerLaunchPathsEqual(path.resolve(repoRoot, actual), path.resolve(repoRoot, expected));
}

function delegatedLaneArgv(args: NextStepRecordReviewRoutingArguments, repoRoot: string): string[] {
    return [
        `--task-id=${args.task_id}`, `--review-type=${args.review_type}`, `--repo-root=${repoRoot}`,
        '--reviewer-execution-mode=delegated_subagent',
        ...(args.task_mode_path ? [`--task-mode-path=${args.task_mode_path}`] : [])
    ];
}

/** The inputs an interrupted publication already persisted, in place of the ones an agent would supply. */
function readPersistedLaunchInputs(
    gate: NextStepReviewerBookkeepingOperation['operation_id'],
    args: NextStepReviewerBookkeepingArguments
): TaskCompositeReviewerInputs {
    if ((gate !== 'record-reviewer-delegation-started' && gate !== 'complete-reviewer-launch')
        || !args.reviewer_identity || !args.attestation_source || !args.launch_input_mode || !args.launch_input_sha256
        || !(args.controller_invocation_id || args.provider_invocation_id)
        || (gate === 'complete-reviewer-launch' && !args.review_output_path)) {
        throw new Error('Reviewer publication recovery requires the persisted launch inputs. Run next-step again.');
    }
    return {
        phase: gate === 'complete-reviewer-launch' ? 'returned' : 'started',
        reviewType: args.review_type,
        reviewerIdentity: args.reviewer_identity,
        providerInvocationId: args.controller_invocation_id ? null : args.provider_invocation_id,
        controllerInvocationId: args.controller_invocation_id,
        attestationSource: args.attestation_source,
        launchInputMode: args.launch_input_mode,
        launchInputSha256: args.launch_input_sha256,
        launchInputArtifactPath: args.launch_input_artifact_path,
        reviewOutputPath: args.review_output_path,
        forkContext: false
    };
}

function buildReviewerGateArgv(
    { operation_id: gate, arguments: args }: NextStepReviewerBookkeepingOperation,
    repoRoot: string,
    inputs: TaskCompositeReviewerInputs | null | undefined
): string[] {
    const gateArgv = [
        ...delegatedLaneArgv(args, repoRoot),
        ...(gate === 'record-review-result' ? [] : [`--reviewer-launch-artifact-path=${args.launch_artifact_path}`])
    ];
    if (gate === 'prepare-reviewer-launch') return gateArgv;
    if (!inputs) throw new Error('Explicit reviewer bookkeeping inputs are required.');
    if (!boundPathsMatch(repoRoot, inputs.launchInputArtifactPath, args.launch_input_artifact_path)
        || (inputs.phase === 'returned' && (inputs.reviewOutputPath || !inputs.reviewOutputStdin)
            && !boundPathsMatch(repoRoot, inputs.reviewOutputPath, args.review_output_path))) {
        throw new Error('Reviewer input or output path does not match the current navigator action.');
    }
    gateArgv.push(`--reviewer-identity=${inputs.reviewerIdentity}`);
    if (gate === 'record-reviewer-delegation-started' || gate === 'complete-reviewer-launch') {
        const recoverySha256 = args.recover_publication_sha256;
        if (gate === 'complete-reviewer-launch' && inputs.reviewOutputStdin) gateArgv.push('--review-output-stdin');
        gateArgv.push(
            ...(inputs.providerInvocationId ? [`--provider-invocation-id=${inputs.providerInvocationId}`] : []),
            ...(inputs.controllerInvocationId ? [`--controller-invocation-id=${inputs.controllerInvocationId}`] : []),
            `--attestation-source=${inputs.attestationSource}`,
            `--launch-input-mode=${inputs.launchInputMode}`, `--launch-input-sha256=${inputs.launchInputSha256}`,
            ...(inputs.launchInputArtifactPath ? [`--launch-input-artifact-path=${inputs.launchInputArtifactPath}`] : []),
            `--fork-context=${inputs.forkContext}`,
            ...(recoverySha256 ? [`--recover-publication-sha256=${recoverySha256}`] : []),
            // The stated recovery command always records the invocation; agent-supplied inputs send the same argv.
            ...(recoverySha256 && gate === 'complete-reviewer-launch' ? ['--record-invocation'] : []),
            ...(gate === 'record-reviewer-delegation-started' && inputs.reviewerProvider
                ? [`--reviewer-provider=${inputs.reviewerProvider}`] : []),
            ...(gate === 'record-reviewer-delegation-started' && inputs.reviewerModel
                ? [`--reviewer-model=${inputs.reviewerModel}`] : [])
        );
    } else if (gate === 'record-review-result') {
        gateArgv.push(`--preflight-path=${args.preflight_path}`, `--review-output-path=${args.review_output_path}`);
    }
    return gateArgv;
}

export async function runReviewerBookkeeping(
    operation: NextStepReviewerBookkeepingOperation,
    repoRoot: string,
    suppliedInputs: TaskCompositeReviewerInputs | null | undefined
): Promise<TaskCompositeOperationOutcome> {
    const args = operation.arguments;
    const gate = operation.operation_id;
    const inputs = args.recover_publication_sha256 && !suppliedInputs ? readPersistedLaunchInputs(gate, args) : suppliedInputs;
    const gateArgv = buildReviewerGateArgv(operation, repoRoot, inputs);
    return captureHandlerOutput(async () => {
        if (gate !== 'record-review-result') {
            const preflightError = findInvalidDefaultPreflight(repoRoot, args.task_id);
            if (preflightError) throw preflightError;
        }
        const handlers = await import('../gate-review-handlers');
        switch (gate) {
            case 'prepare-reviewer-launch':
                await handlers.handlePrepareReviewerLaunch(gateArgv);
                break;
            case 'record-reviewer-delegation-started':
                await handlers.handleRecordReviewerDelegationStarted(gateArgv);
                break;
            case 'complete-reviewer-launch': {
                const outputPath = inputs?.reviewOutputPath || (inputs?.reviewOutputStdin ? args.review_output_path : null);
                if (!outputPath) throw new Error('Reviewer completion requires the returned output path.');
                await handlers.handleCompleteReviewerLaunch(gateArgv, outputPath);
                break;
            }
            case 'record-review-invocation':
                await handlers.handleRecordReviewInvocation(gateArgv);
                break;
            case 'record-review-result':
                await handlers.handleRecordReviewResult(gateArgv);
                break;
        }
    });
}

export async function runReviewRouting(
    args: NextStepRecordReviewRoutingArguments,
    repoRoot: string
): Promise<TaskCompositeOperationOutcome> {
    const gateArgv = delegatedLaneArgv(args, repoRoot);
    return captureHandlerOutput(async () => {
        // Like the gate command: inspect the canonical preflight before the handler can record any evidence.
        const preflightError = findInvalidDefaultPreflight(repoRoot, args.task_id);
        if (preflightError) throw preflightError;
        await (await import('../gate-review-handlers')).handleRecordReviewRouting(gateArgv);
    });
}
