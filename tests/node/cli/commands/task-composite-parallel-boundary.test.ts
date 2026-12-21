import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runTaskComposite } from '../../../../src/cli/commands/task-composite/task-composite-runner';
import {
    attachNextStepCommandExecution, type NextStepCommandOperation, type NextStepReviewerBookkeepingOperation
} from '../../../../src/gates/next-step/next-step-command-execution';
import type { TaskCompositeReviewerInputs } from '../../../../src/gates/next-step/next-step-composite-action';
import type { NextStepResult } from '../../../../src/gates/next-step/next-step';
import { InvocationFileObservationChangedError } from '../../../../src/core/invocation-file-observation';

const taskId = 'T-1';
const inputSha256 = 'c'.repeat(64);
const started: TaskCompositeReviewerInputs = {
    phase: 'started', reviewType: 'code', reviewerIdentity: 'agent:fixture',
    providerInvocationId: 'provider-launch-fixture', controllerInvocationId: null, attestationSource: 'test_provider_controller',
    launchInputMode: 'launch_artifact_path', launchInputSha256: inputSha256,
    launchInputArtifactPath: 'launch-input.json', reviewOutputPath: null, forkContext: false
};
const returnedTest: TaskCompositeReviewerInputs = { ...started, phase: 'returned', reviewType: 'test', reviewOutputPath: 'review.md' };

function route(operation: NextStepCommandOperation, boundary: 'mechanical' | 'agent'): NextStepResult {
    return { task_id: taskId, status: 'BLOCKED', next_gate: operation.operation_id,
        navigator_command: `garda next-step "${taskId}" --repo-root "."`,
        commands: [attachNextStepCommandExecution({ label: operation.operation_id, command: 'display only' }, boundary, operation)]
    } as NextStepResult;
}

function reviewerRoute(operationId: NextStepReviewerBookkeepingOperation['operation_id'], reviewType: string): NextStepResult {
    return route({ operation_id: operationId, arguments: {
        task_id: taskId, preflight_path: 'preflight.json', task_mode_path: null, review_type: reviewType,
        launch_artifact_path: 'launch.json', reviewer_identity: started.reviewerIdentity,
        provider_invocation_id: started.providerInvocationId, controller_invocation_id: null,
        launch_input_mode: started.launchInputMode, launch_input_sha256: inputSha256,
        launch_input_artifact_path: started.launchInputArtifactPath, review_output_path: returnedTest.reviewOutputPath
    } }, 'agent');
}

function contextRoute(reviewType: string): NextStepResult {
    return route({ operation_id: 'build-review-context', arguments: {
        task_id: taskId, preflight_path: 'preflight.json', task_mode_path: null, review_type: reviewType, depth: 2
    } }, 'mechanical');
}

describe('composite parallel reviewer boundaries', () => {
    it('does not tell the caller to wait when another lane is eligible after a start', async () => {
        const routes = [reviewerRoute('record-reviewer-delegation-started', 'code'), contextRoute('security')];
        const result = await runTaskComposite({
            taskId, repoRoot: '.', mode: 'advance', entryInputs: null, reviewerInputs: started,
            resolve: () => routes.shift()!,
            execute: async () => ({ passed: true, outputLines: [] })
        });
        assert.deepEqual(result.completed.map(({ gate }) => gate), ['record-reviewer-delegation-started']);
        assert.equal(result.stop?.kind, 'agent');
        assert.doesNotMatch(result.stop!.reason, /^Wait for the delegated reviewer/u);
        assert.match(result.stop!.reason, /do not wait.*next eligible reviewer lane/su);
        assert.equal(result.next?.next_gate, 'build-review-context');
    });

    it('keeps the wait boundary when only the started lane remains', async () => {
        const routes = [reviewerRoute('record-reviewer-delegation-started', 'code'), reviewerRoute('complete-reviewer-launch', 'code')];
        const result = await runTaskComposite({
            taskId, repoRoot: '.', mode: 'advance', entryInputs: null, reviewerInputs: started,
            resolve: () => routes.shift()!,
            execute: async () => ({ passed: true, outputLines: [] })
        });
        assert.equal(result.stop?.reason, 'Wait for the delegated reviewer to return.');
    });

    it('registers a start once after a sibling report publication interrupts the navigator read', async () => {
        const startedTest: TaskCompositeReviewerInputs = { ...started, reviewType: 'test' };
        const siblingWrite = () => new Error('resolution failed', {
            cause: new InvocationFileObservationChangedError('runtime/reviews/T-1-security.md')
        });
        const operationLane = (operation: NextStepCommandOperation) =>
            (operation.arguments as { review_type?: string }).review_type;
        const run = async (inputs: TaskCompositeReviewerInputs, settled: NextStepResult[], writes: number) => {
            const executed: string[] = [];
            let pendingWrites = writes;
            const result = await runTaskComposite({
                taskId, repoRoot: '.', mode: 'advance', entryInputs: null, reviewerInputs: inputs,
                resolve: () => {
                    if (pendingWrites-- > 0) throw siblingWrite();
                    return settled.shift()!;
                },
                execute: async (operation) => {
                    executed.push(`${operation.operation_id}:${operationLane(operation)}`);
                    return { passed: true, outputLines: [] };
                }
            });
            return { result, executed };
        };

        const settled = await run(startedTest, [reviewerRoute('record-reviewer-delegation-started', 'test'),
            reviewerRoute('complete-reviewer-launch', 'test')], 1);
        assert.equal(settled.result.outcome, 'STOPPED');
        assert.deepEqual(settled.executed, ['record-reviewer-delegation-started:test'], 'one start, same agent');
        assert.equal(settled.result.stop?.reason, 'Wait for the delegated reviewer to return.');

        const substituted = await run({ ...startedTest, launchInputSha256: 'd'.repeat(64) },
            [reviewerRoute('record-reviewer-delegation-started', 'test')], 1);
        assert.deepEqual(substituted.executed, [], 'a changed own launch input is never registered');
        assert.match(substituted.result.stop?.reason ?? '', /No current navigator action matches/u);

        const unsettled = await run(startedTest, [reviewerRoute('record-reviewer-delegation-started', 'test')], 2);
        assert.equal(unsettled.result.outcome, 'FAILED');
        assert.equal(unsettled.result.failed?.operation_id, 'next-step-resolution');
        assert.deepEqual(unsettled.executed, []);

        let attempts = 0;
        const otherFailure = await runTaskComposite({
            taskId, repoRoot: '.', mode: 'advance', entryInputs: null, reviewerInputs: startedTest,
            resolve: () => { attempts += 1; throw new Error('preflight unreadable'); },
            execute: async () => { throw new Error('must not execute'); }
        });
        assert.equal(attempts, 1, 'only an observation change is read again');
        assert.equal(otherFailure.failed?.error, 'preflight unreadable');
    });

    it('resolves recovery for the failed lane and never offers another lane as its recovery', async () => {
        const requests: unknown[] = [];
        for (const lane of ['code', 'test']) {
            const routes = [reviewerRoute('record-review-result', 'test'), reviewerRoute('complete-reviewer-launch', lane)];
            requests.length = 0;
            const result = await runTaskComposite({
                taskId, repoRoot: '.', mode: 'advance', entryInputs: null, reviewerInputs: returnedTest,
                resolve: (options) => {
                    requests.push(options.reviewerLaneRequest ?? null);
                    return routes.shift()!;
                },
                execute: async () => ({ passed: false, outputLines: ['recording failed'] })
            });
            assert.equal(result.outcome, 'FAILED');
            assert.equal(result.failed?.gate, 'record-review-result');
            assert.deepEqual(requests, [
                { reviewType: 'test', phase: 'returned' }, { reviewType: 'test', phase: 'returned' }
            ]);
            if (lane === 'code') assert.equal(result.next, null, 'another lane is not a recovery for the failed test record');
            else assert.equal(result.next?.next_gate, 'complete-reviewer-launch');
        }
    });
});
