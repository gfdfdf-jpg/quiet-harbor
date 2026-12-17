import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveOutOfScopeFullSuiteRoute } from '../../../../src/gates/next-step/next-step-full-suite-routing';
import { buildCommand } from '../../../../src/gates/next-step/next-step-command-formatters';

const FOLLOW_UP = buildCommand('Materialize recorded failure follow-up', 'garda gate materialize-review-follow-up-tasks --task-id "T-1"');
const FAILURE = Object.freeze({
    refs: ['tests/unrelated.test.ts'],
    failedCommand: 'node --test tests/unrelated.test.ts',
    followUpCommand: FOLLOW_UP,
    repairCommand: 'garda gate materialize-full-suite-repair-task --task-id "T-1"',
    widenScopeCommand: 'garda widen'
});
const PENDING_FOLLOW_UP = /use the pending follow-up command\. The grouped task exists once Garda creates or links a queue row\./u;

describe('pending broad-failure follow-up without a narrowing command', () => {
    it('distinguishes the pending follow-up from a materialized grouped task', () => {
        const route = resolveOutOfScopeFullSuiteRoute({ ...FAILURE });
        assert.equal(route?.status, 'BLOCKED');
        assert.equal(route?.nextGate, 'materialize-review-follow-up-tasks');
        assert.match(route!.reason, PENDING_FOLLOW_UP);
        assert.match(route!.reason, /For a confirmed unrelated failure, use the pending follow-up command/u);
        assert.ok(route!.reason.indexOf('If the current change caused the regression') < route!.reason.indexOf('use the pending follow-up command'));
        assert.deepEqual(route!.commands, [FOLLOW_UP]);
    });

    it('keeps the narrowing branch wording when a narrowing command exists', () => {
        const route = resolveOutOfScopeFullSuiteRoute({ ...FAILURE, narrowCommand: 'garda workflow set --full-suite-command "<narrow>"' });
        assert.equal(route?.nextGate, 'task-test-selection');
        assert.doesNotMatch(route!.reason, PENDING_FOLLOW_UP);
        assert.match(route!.reason, /proposed follow-up is pending until Garda creates or links a queue row/u);
    });
});
