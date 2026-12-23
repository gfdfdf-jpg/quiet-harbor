import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WalkScenario } from './navigator-walk';
import { NODE_WALK_FIXTURE } from './walk-fixture';
import { legacySourceRoute } from './walk-legacy-task-contract';
import { readTimedOutIntermediateAttempt } from '../../../../src/gates/next-step/next-step-intermediate-timeout';

const TARGET = NODE_WALK_FIXTURE.cases[0];
const WAIT_MS = 5_000;
const LIMIT_MS = 750;

export function slowCurrentFocusedCheck(): WalkScenario {
    let attempted = false;
    return {
        id: 'coverage-live-focused-command-timeout',
        fixture: { ...NODE_WALK_FIXTURE, files: { ...NODE_WALK_FIXTURE.files,
            [TARGET.source]: 'const test = require("node:test");\n'
                + 'test(' + JSON.stringify(TARGET.case_id) + ', async () => {\n'
                + '  await new Promise(resolve => setTimeout(resolve, ' + WAIT_MS + '));\n});\n' } },
        edits: [{ path: 'src/auth/session.ts', append: 'export const session = "present";\n' },
            { path: TARGET.source, append: '// Exercise the selected case.\n' }],
        expectedReviews: {}, expectedModes: [],
        expectedBlockedGate: 'run-intermediate-command',
        expectedGuidance: /timed out.*ask the operator before using the longer limit/su,
        expectedRoutes: [legacySourceRoute('src/gates/next-step/next-step-intermediate-timeout.ts',
            'Confirm a longer limit for the timed-out project check, or split it.')],
        disturbanceReason: 'A real selected project command outlasts the short limit the fixture uses for its first attempt.',
        configure: () => { attempted = false; },
        act: async (_root, gate, _steps, run) => {
            if (attempted || gate !== 'run-intermediate-command') return false;
            attempted = true;
            await run(['run-intermediate-command', '--task-id', 'T-WALK', '--command-source', 'targeted-test',
                '--command', NODE_WALK_FIXTURE.caseCommand, '--selected-case', JSON.stringify(TARGET),
                '--preflight-path', 'garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json',
                '--timeout-ms', String(LIMIT_MS), '--repo-root', '.'], 1);
            return true;
        },
        inspectResult: (root, result) => {
            assert.equal(result.outcome, 'blocked', result.detail);
            assert.ok(attempted);
            const attempt = readTimedOutIntermediateAttempt(root, 'T-WALK');
            assert.equal(attempt?.timeoutMs, LIMIT_MS);
            assert.equal(attempt?.command, NODE_WALK_FIXTURE.caseCommand);
            assert.equal(attempt?.groups, undefined);
            assert.equal(result.events.filter(event => event.type === 'INTERMEDIATE_COMMAND_RUN').length, 1);
            assert.ok(!fs.existsSync(path.join(root, 'garda-agent-orchestrator/runtime/reviews/T-WALK-compile-gate.json')));
        }
    };
}
