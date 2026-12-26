import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { readCompileReadiness } from '../../../../src/gates/next-step/next-step-compile-readiness';
import { formatMissingExecutableMessage } from '../../../../src/cli/gate-cli/gates-subprocess';
import { resolveNextStepCompileGateRoute } from '../../../../src/gates/next-step/next-step-pre-review-routing';
import { readNextStepCommandExecution } from '../../../../src/gates/next-step/next-step-command-execution';

test('compile retries the current gate on a child timeout or a disk or network failure', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-compile-env-retry-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const preflight = path.join(root, 'preflight.json');
    fs.writeFileSync(preflight, '{}');
    const hash = createHash('sha256').update('{}').digest('hex');
    for (const [timedOut, error, retry] of [
        [true, 'Compile command timed out', true], [false, 'write ENOSPC', true],
        [false, 'connect ECONNREFUSED', true], [false, 'AssertionError: expected ENOSPC', false]
    ] as const) {
        fs.writeFileSync(path.join(root, 'T-1-compile-gate.json'), JSON.stringify({
            task_id: 'T-1', event_source: 'compile-gate', status: 'FAILED', outcome: 'FAIL', error,
            preflight_hash_sha256: hash, invocation_executions: [{ timed_out: timedOut }]
        }));
        const readiness = readCompileReadiness(root, root, root, 'T-1', preflight);
        assert.equal(readiness.environmentFailure, retry);
        const compileArguments = { task_id: 'T-1', preflight_path: 'preflight.json', task_mode_path: null };
        const route = resolveNextStepCompileGateRoute({ ...readiness, compileGatePassed: false, compileArguments,
            restartTaskModeCommand: 'restart', refreshPreflightCommand: 'refresh', compileCommand: 'compile' });
        assert.equal(route?.nextGate, 'compile-gate');
        assert.equal(route?.commands[0]?.command, 'compile');
        assert.equal(route?.title.includes('environment failure'), retry);
        // The retry stays runnable by `task advance` like the ordinary compile route.
        const retryCommand = route?.commands[0];
        assert.ok(retryCommand);
        assert.deepEqual(readNextStepCommandExecution(retryCommand)?.operation,
            { operation_id: 'compile-gate', arguments: compileArguments });
    }
    fs.writeFileSync(preflight, '{"changed":true}');
    assert.equal(readCompileReadiness(root, root, root, 'T-1', preflight).environmentFailure, false);
});

test('compile readiness preserves an applicability refusal for the native recovery route', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-compile-applicability-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'T-1-compile-gate.json'), JSON.stringify({
        task_id: 'T-1', event_source: 'compile-gate', status: 'FAILED', outcome: 'FAIL',
        error: 'Compile gate command is unconfigured in workflow-config.json. NextStep: run next-step.'
    }));
    const readiness = readCompileReadiness(root, root, root, 'T-1', path.join(root, 'missing-preflight.json'));
    const route = resolveNextStepCompileGateRoute({ ...readiness, compileGatePassed: false,
        restartTaskModeCommand: 'restart', refreshPreflightCommand: 'refresh', compileCommand: 'compile' });
    assert.ok(route);
    assert.match(route.reason, /Compile gate command is unconfigured/u);
    assert.match(route.commands[0].command, /--compile-command/u);
});

test('compile readiness names a missing toolchain instead of only asking to retry', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-missing-toolchain-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const reviewsRoot = path.join(root, 'reviews');
    fs.mkdirSync(reviewsRoot);
    const missing = formatMissingExecutableMessage('go');
    fs.writeFileSync(path.join(reviewsRoot, 'T-1-compile-gate.json'), JSON.stringify({
        task_id: 'T-1', event_source: 'compile-gate', status: 'FAILED', outcome: 'FAIL',
        error: `Compile command #1 exited with code 1. ${missing} NextStep: run next-step before retrying compile-gate.`
    }));
    const readiness = readCompileReadiness(root, reviewsRoot, path.join(root, 'events'), 'T-1', path.join(root, 'missing-preflight.json'));
    assert.equal(readiness.ready, false);
    assert.match(readiness.reason, /go is required but was not found in PATH\./u);
    assert.match(readiness.reason, /Install or expose the toolchain that provides 'go'/u);
    assert.match(readiness.reason, /--compile-gate-command/u);
    assert.doesNotMatch(readiness.reason, /NextStep:/u);
});
