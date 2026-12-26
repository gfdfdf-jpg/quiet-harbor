import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildReviewerLaunchTransitionCommands } from '../../../../src/gates/next-step/next-step-reviewer-launch-command-binding';
import type { CurrentReviewerLaunchArtifactEvidence } from '../../../../src/gates/next-step/next-step-reviewer-launch-evidence';

const NAVIGATOR_COMMAND = 'node bin/garda.js next-step "T-LAUNCH" --repo-root "."';
const RECOVERY_SHA256 = 'a'.repeat(64);
const INPUT_SHA256 = 'b'.repeat(64);
const INPUT_ARTIFACT_SHA256 = 'c'.repeat(64);
const PROMPT_SHA256 = 'd'.repeat(64);
const LANE_ARGUMENTS = '--task-id "T-LAUNCH" --review-type "code" --reviewer-execution-mode "delegated_subagent" '
    + '--reviewer-identity "agent:reviewer" --reviewer-launch-artifact-path "runtime/reviews/launch.json"';
const RECORDED_ARGUMENTS = `${LANE_ARGUMENTS} --provider-invocation-id "provider-invocation" `
    + '--attestation-source "provider-receipt" --launch-input-mode "launch_artifact_path" '
    + `--launch-input-artifact-path "runtime/reviews/launch-input.json" --launch-input-sha256 "${INPUT_SHA256}" --fork-context false`;

function build(launch: Partial<CurrentReviewerLaunchArtifactEvidence>, recoverPublicationSha256: string | null = null) {
    return buildReviewerLaunchTransitionCommands({
        cliPrefix: 'node bin/garda.js',
        taskId: 'T-LAUNCH',
        reviewType: 'code',
        reviewerIdentity: 'agent:reviewer',
        launchArtifactPath: 'runtime/reviews/launch.json',
        launch: {
            state: 'delegation_started',
            path: 'runtime/reviews/launch.json',
            sha256: RECOVERY_SHA256,
            launchInputArtifactPath: 'runtime/reviews/launch-input.json',
            launchInputArtifactSha256: INPUT_ARTIFACT_SHA256,
            launchInputMode: 'launch_artifact_path',
            launchInputSha256: INPUT_SHA256,
            copyPasteReviewerLaunchPromptSha256: PROMPT_SHA256,
            reviewOutputPath: null,
            reviewerIdentity: 'agent:reviewer',
            reviewContextSha256: null,
            orphanedReason: null,
            providerInvocationId: 'provider-invocation',
            controllerInvocationId: null,
            attestationSource: 'provider-receipt',
            ...launch
        },
        reviewerProvider: 'Codex',
        recoverPublicationSha256,
        navigatorCommand: NAVIGATOR_COMMAND
    });
}

describe('gates/next-step reviewer launch commands', () => {
    it('offers both launch inputs in order, each with its own pinned digest and no recovery digest', () => {
        const start = `node bin/garda.js gate record-reviewer-delegation-started ${LANE_ARGUMENTS} `
            + '--provider-invocation-id "provider-invocation" --attestation-source "provider-receipt" --reviewer-provider "Codex"';
        assert.deepEqual(build({}, RECOVERY_SHA256).recordDelegationStartedChoices, [
            {
                label: 'Record delegated reviewer start from reviewer-facing launch artifact',
                command: `${start} --launch-input-mode "launch_artifact_path" `
                    + '--launch-input-artifact-path "runtime/reviews/launch-input.json" '
                    + `--launch-input-sha256 "${INPUT_ARTIFACT_SHA256}" --fork-context false --repo-root "."`
            },
            {
                label: 'Record delegated reviewer start from exact copy-paste prompt',
                command: `${start} --launch-input-mode "copy_paste_prompt" `
                    + `--launch-input-sha256 "${PROMPT_SHA256}" --fork-context false --repo-root "."`
            }
        ]);
    });

    it('replays the recorded launch input and adds the recovery digest only when recovering', () => {
        for (const [digest, recovery] of [[null, ''], [RECOVERY_SHA256, ` --recover-publication-sha256 "${RECOVERY_SHA256}"`]] as const) {
            const commands = build({}, digest);
            assert.deepEqual(commands.recordDelegationStarted, {
                label: 'Record delegated reviewer start',
                command: `node bin/garda.js gate record-reviewer-delegation-started ${RECORDED_ARGUMENTS}${recovery} --repo-root "."`
            });
            assert.deepEqual(commands.completeLaunch, {
                label: 'Complete delegated reviewer launch metadata',
                command: `node bin/garda.js gate complete-reviewer-launch ${RECORDED_ARGUMENTS}${recovery} --record-invocation --repo-root "."`
            });
        }
    });

    it('falls back to the navigator when the launch recorded no input mode', () => {
        const commands = build({ launchInputMode: null }, RECOVERY_SHA256);
        assert.deepEqual(commands.recordDelegationStarted, { label: 'Record delegated reviewer start', command: NAVIGATOR_COMMAND });
        assert.deepEqual(commands.completeLaunch, { label: 'Complete delegated reviewer launch metadata', command: NAVIGATOR_COMMAND });
        assert.equal(commands.recordDelegationStartedChoices.length, 2);
    });
});
