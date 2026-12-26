import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    readNextStepCommandExecution,
    type NextStepCommandExecution
} from '../../../../src/gates/next-step/next-step-command-execution';
import { bindReviewerLaunchCommandExecution } from '../../../../src/gates/next-step/next-step-reviewer-launch-command-binding';
import type { CurrentReviewerLaunchArtifactEvidence } from '../../../../src/gates/next-step/next-step-reviewer-launch-evidence';

const CURRENT_LAUNCH_PATH = 'runtime/reviews/current-launch.json';
const DEFAULT_LAUNCH_PATH = 'runtime/reviews/default-launch.json';
const RECOVERY_SHA256 = 'a'.repeat(64);
const INPUT_SHA256 = 'b'.repeat(64);
const INPUT_ARTIFACT_SHA256 = 'c'.repeat(64);
const PROMPT_SHA256 = 'd'.repeat(64);
const OUTPUT_SHA256 = 'e'.repeat(64);
const LANE = {
    task_id: 'T-BINDING',
    preflight_path: 'runtime/reviews/preflight.json',
    task_mode_path: 'runtime/custom/task-mode.json',
    review_type: 'code'
};
const RECORDED_ARGUMENTS = {
    ...LANE,
    launch_artifact_path: CURRENT_LAUNCH_PATH,
    reviewer_identity: 'agent:context-reviewer',
    provider_invocation_id: 'provider-invocation',
    controller_invocation_id: null,
    launch_input_mode: 'launch_artifact_path',
    launch_input_sha256: INPUT_SHA256,
    launch_input_artifact_path: 'runtime/reviews/launch-input.json',
    review_output_path: 'runtime/reviews/output.md',
    attestation_source: 'provider-receipt'
};
const RECOVERY_ARGUMENTS = {
    ...RECORDED_ARGUMENTS,
    reviewer_identity: 'agent:delegated-reviewer',
    recover_publication_sha256: RECOVERY_SHA256
};
const RETURNED_REVIEW_GATES = ['complete-reviewer-launch', 'record-review-invocation', 'record-review-result'];

type LaunchOverrides = Partial<CurrentReviewerLaunchArtifactEvidence>;

function bind(nextGate: string | null, launch: LaunchOverrides, options: {
    recoverPublicationSha256?: string;
    reviewerIdentity?: string;
    commandCount?: number;
} = {}): Array<NextStepCommandExecution | null> {
    const commands = Array.from({ length: options.commandCount ?? 1 }, (_, index) => (
        { label: `Command ${index}`, command: `command-${index}` }
    ));
    bindReviewerLaunchCommandExecution({
        route: { nextGate, commands },
        lane: LANE,
        identity: {
            delegatedReviewerIdentity: 'agent:delegated-reviewer',
            reviewerIdentity: options.reviewerIdentity ?? 'agent:context-reviewer'
        },
        launch: {
            state: 'launched',
            path: CURRENT_LAUNCH_PATH,
            sha256: RECOVERY_SHA256,
            launchInputArtifactPath: 'runtime/reviews/launch-input.json',
            launchInputArtifactSha256: INPUT_ARTIFACT_SHA256,
            launchInputMode: 'launch_artifact_path',
            launchInputSha256: INPUT_SHA256,
            copyPasteReviewerLaunchPromptSha256: PROMPT_SHA256,
            reviewOutputPath: 'runtime/reviews/output.md',
            reviewOutputSha256: OUTPUT_SHA256,
            reviewerIdentity: 'agent:delegated-reviewer',
            reviewContextSha256: null,
            orphanedReason: null,
            providerInvocationId: 'provider-invocation',
            controllerInvocationId: null,
            attestationSource: 'provider-receipt',
            ...launch
        },
        currentLaunchArtifactPath: CURRENT_LAUNCH_PATH,
        defaultLaunchArtifactPath: DEFAULT_LAUNCH_PATH,
        reviewerProvider: 'Codex',
        recoverPublicationSha256: options.recoverPublicationSha256 ?? null
    });
    return commands.map((command) => readNextStepCommandExecution(command));
}

function execution(
    boundary: NextStepCommandExecution['boundary'], operationId: string, args: object, commandIndex = 0
): object {
    return {
        boundary,
        operation: { operation_id: operationId, arguments: args },
        rendered_command: `command-${commandIndex}`
    };
}

describe('gates/next-step reviewer launch command binding', () => {
    it('binds routing without a reviewer identity or launch inputs', () => {
        assert.deepEqual(bind('record-review-routing', {}), [
            execution('mechanical', 'record-review-routing', {
                task_id: LANE.task_id, review_type: LANE.review_type, task_mode_path: LANE.task_mode_path
            })
        ]);
    });

    it('prepares a launch at the default artifact path instead of the current one', () => {
        assert.deepEqual(bind('prepare-reviewer-launch', {}), [
            execution('mechanical', 'prepare-reviewer-launch', { ...RECORDED_ARGUMENTS, launch_artifact_path: DEFAULT_LAUNCH_PATH })
        ]);
    });

    it('records an empty reviewer identity as null', () => {
        const [bound] = bind('prepare-reviewer-launch', {}, { reviewerIdentity: '' });
        assert.deepEqual(bound?.operation?.arguments, {
            ...RECORDED_ARGUMENTS, launch_artifact_path: DEFAULT_LAUNCH_PATH, reviewer_identity: null
        });
    });

    it('offers both prepared launch inputs as agent choices in route order', () => {
        const prepared = bind('record-reviewer-delegation-started', {
            state: 'prepared', launchInputMode: null, launchInputSha256: null, reviewOutputSha256: null,
            providerInvocationId: null, attestationSource: null
        }, { commandCount: 2 });
        const preparedArguments = { ...RECORDED_ARGUMENTS, provider_invocation_id: null, attestation_source: null, reviewer_provider: 'Codex' };
        assert.deepEqual(prepared, [
            execution('agent', 'record-reviewer-delegation-started', {
                ...preparedArguments, launch_input_mode: 'launch_artifact_path', launch_input_sha256: INPUT_ARTIFACT_SHA256
            }),
            execution('agent', 'record-reviewer-delegation-started', {
                ...preparedArguments, launch_input_mode: 'copy_paste_prompt', launch_input_artifact_path: null,
                launch_input_sha256: PROMPT_SHA256
            }, 1)
        ]);
    });

    it('keeps an ordinary delegation start with the agent and requires a recorded input mode', () => {
        assert.deepEqual(bind('record-reviewer-delegation-started', { state: 'delegation_started' }), [
            execution('agent', 'record-reviewer-delegation-started', RECORDED_ARGUMENTS)
        ]);
        assert.deepEqual(bind('record-reviewer-delegation-started', { state: 'delegation_started', launchInputMode: null }), [null]);
    });

    it('replays a recovered delegation start mechanically with the delegated identity', () => {
        assert.deepEqual(bind('record-reviewer-delegation-started', { state: 'delegation_start_recovery' },
            { recoverPublicationSha256: RECOVERY_SHA256 }), [
            execution('mechanical', 'record-reviewer-delegation-started', RECOVERY_ARGUMENTS)
        ]);
        const [controllerOwned] = bind('record-reviewer-delegation-started', {
            state: 'delegation_start_recovery', providerInvocationId: null, controllerInvocationId: 'controller-invocation'
        }, { recoverPublicationSha256: RECOVERY_SHA256 });
        assert.deepEqual(controllerOwned?.operation?.arguments, {
            ...RECOVERY_ARGUMENTS, provider_invocation_id: null, controller_invocation_id: 'controller-invocation'
        });
    });

    it('leaves a recovery unbound when any recorded launch value is missing', () => {
        const incomplete: LaunchOverrides[] = [
            { launchInputMode: null }, { launchInputSha256: null }, { attestationSource: null }, { providerInvocationId: null }
        ];
        for (const missing of incomplete) {
            for (const [gate, state] of [
                ['record-reviewer-delegation-started', 'delegation_start_recovery'],
                ['complete-reviewer-launch', 'completion_recovery']
            ] as const) {
                assert.deepEqual(bind(gate, { state, completionRecoveryOutputVerified: true, ...missing },
                    { recoverPublicationSha256: RECOVERY_SHA256 }), [null], `${gate}: ${Object.keys(missing).join()}`);
            }
        }
    });

    it('completes a recovery mechanically only for a verified report and never without a bound one', () => {
        const recover = (launch: LaunchOverrides) => bind('complete-reviewer-launch',
            { state: 'completion_recovery', ...launch }, { recoverPublicationSha256: RECOVERY_SHA256 });
        assert.deepEqual(recover({ completionRecoveryOutputVerified: true }), [
            execution('mechanical', 'complete-reviewer-launch', RECOVERY_ARGUMENTS)
        ]);
        assert.deepEqual(recover({}), [execution('agent', 'complete-reviewer-launch', RECOVERY_ARGUMENTS)]);
        assert.deepEqual(recover({ completionRecoveryOutputVerified: true, reviewOutputPath: null }), [null]);
        assert.deepEqual(recover({ completionRecoveryOutputVerified: true, reviewOutputSha256: null }), [null]);
    });

    it('binds returned-review steps to the agent only for a started launch or a recorded report', () => {
        for (const gate of RETURNED_REVIEW_GATES) {
            const bound = [execution('agent', gate, RECORDED_ARGUMENTS)];
            assert.deepEqual(bind(gate, { state: 'delegation_started', reviewOutputSha256: null }), bound, gate);
            assert.deepEqual(bind(gate, { state: 'launched' }), bound, gate);
            assert.deepEqual(bind(gate, { state: 'launched', reviewOutputSha256: null }), [null], gate);
            assert.deepEqual(bind(gate, { state: 'delegation_started', reviewOutputPath: null }), [null], gate);
            assert.deepEqual(bind(gate, { state: 'delegation_started', launchInputMode: null }), [null], gate);
        }
        for (const gate of ['record-review-invocation', 'record-review-result']) {
            assert.deepEqual(bind(gate, {}, { recoverPublicationSha256: RECOVERY_SHA256 }), [null], gate);
        }
    });

    it('leaves routes outside the launch gates unbound', () => {
        for (const gate of ['restart-review-cycle', '', null]) {
            assert.deepEqual(bind(gate, {}), [null], String(gate));
        }
    });
});
