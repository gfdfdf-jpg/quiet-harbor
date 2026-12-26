import test from 'node:test';
import * as assert from 'node:assert/strict';

import { applyNextStepSafeExit, resolveNextStepAnswerStatus } from '../../../../src/gates/next-step/next-step-progress-invariant';
import { readNextStepCommandExecution } from '../../../../src/gates/next-step/next-step-command-execution';
import { buildMissingValidationRoute } from '../../../../src/gates/next-step/next-step-required-task-validation';
import { buildRecordedTaskCommand } from '../../../../src/gates/next-step/next-step-validation-commands';
import type { NextStepResolutionContext } from '../../../../src/gates/next-step/next-step-resolution-context';
import { resolveZeroDiffPolicyNoOpRoute } from '../../../../src/gates/next-step/next-step-validation-phase';

const COMMAND = 'node bin/garda.js gate record-no-op --task-id "T-100"';
const STAGED_ZERO_DIFF_PREFLIGHT = {
    detection_source: 'git_staged_only',
    zero_diff_guard: { zero_diff_detected: true, completion_requires_audited_no_op: true },
    triggers: { zero_diff_review_policy_refresh_allowed: true }
};

function resolveRoute(preflight: Record<string, unknown> | null, options: {
    auditPolicyCurrent?: boolean; workspaceReady?: boolean; passed?: boolean;
} = {}) {
    let reads = 0;
    const route = resolveZeroDiffPolicyNoOpRoute({ preflight } as NextStepResolutionContext, {
        auditPolicyCurrent: options.auditPolicyCurrent ?? true,
        workspaceReady: options.workspaceReady ?? true,
        readAuditedNoOpState: () => {
            reads += 1;
            return { required: true, passed: options.passed ?? false, evidenceStatus: 'EVIDENCE_FILE_MISSING', command: COMMAND };
        }
    });
    return { route, reads };
}

test('a refreshed staged zero-diff policy asks for a no-op bound to its preflight until one passed', () => {
    const pending = resolveRoute(STAGED_ZERO_DIFF_PREFLIGHT);
    assert.equal(pending.route?.status, 'BLOCKED');
    assert.equal(pending.route?.nextGate, 'record-no-op');
    assert.deepEqual(pending.route?.commands, [{ label: 'Bind current audited no-op', command: COMMAND }]);
    assert.deepEqual(resolveRoute(STAGED_ZERO_DIFF_PREFLIGHT, { passed: true }), { route: null, reads: 1 });
});

test('no-op evidence is not read unless the refreshed staged zero-diff policy is current', () => {
    const skipped = { route: null, reads: 0 };
    assert.deepEqual(resolveRoute(null), skipped);
    assert.deepEqual(resolveRoute({ ...STAGED_ZERO_DIFF_PREFLIGHT, detection_source: 'git_auto' }), skipped);
    assert.deepEqual(resolveRoute({ ...STAGED_ZERO_DIFF_PREFLIGHT, zero_diff_guard: {} }), skipped);
    assert.deepEqual(resolveRoute({ ...STAGED_ZERO_DIFF_PREFLIGHT, triggers: {} }), skipped);
    assert.deepEqual(resolveRoute(STAGED_ZERO_DIFF_PREFLIGHT, { auditPolicyCurrent: false }), skipped);
    assert.deepEqual(resolveRoute(STAGED_ZERO_DIFF_PREFLIGHT, { workspaceReady: false }), skipped);
});

test('a required check that Garda cannot run is a question for the operator, never a ready command', () => {
    const command = 'npm run lint | tee lint.log';
    const context = { taskId: 'T-1', cliPrefix: 'node bin/garda.js' } as NextStepResolutionContext;
    const route = buildMissingValidationRoute(context, [{ position: 2, command, nextRun: command }]);
    assert.deepEqual(route.commands, []);
    assert.match(route.reason, /validation #2 .*Garda refuses to run it: .*reopen the task with a corrected plan/u);
    const navigatorCommand = 'node bin/garda.js next-step "T-1" --repo-root "."';
    const answer = applyNextStepSafeExit({ ...route, taskId: 'T-1', navigatorCommand });
    assert.match(answer.commands[0].command, / gate task-reset --task-id "T-1" --reopen --dry-run /u);
    assert.equal(resolveNextStepAnswerStatus({ ...route, taskId: 'T-1', navigatorCommand }), 'WAITING_FOR_OPERATOR');
});

test('only a required check of the approved plan is offered with the longer limit', () => {
    const command = 'npm run validate';
    const context = { repoRoot: '.', taskId: 'T-1', cliPrefix: 'node bin/garda.js',
        preflightCommandPath: 'preflight.json' } as NextStepResolutionContext;
    const [offered] = buildMissingValidationRoute(context, [{ position: 1, command, nextRun: command }]).commands;
    assert.equal(offered.command.match(/--timeout-ms/gu)?.length, 1);
    assert.ok(offered.command.endsWith(' --timeout-ms 3600000 --repo-root "."'), offered.command);
    assert.equal(readNextStepCommandExecution(offered)?.rendered_command, offered.command);
    assert.doesNotMatch(buildRecordedTaskCommand('node bin/garda.js', 'T-1', 'preflight.json',
        { command: 'node --test a.test.js', commandSource: 'targeted-test', cases: [] }), /--timeout-ms/u);
});
