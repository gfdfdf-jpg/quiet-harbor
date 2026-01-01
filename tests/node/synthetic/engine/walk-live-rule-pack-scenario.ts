import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WalkScenario } from './navigator-walk';
import { splitCommandLine } from '../../../../src/core/command-line';
import { NativeWalkOwner } from './walk-native-owner';
import { continuePublication } from './walk-publication-interrupt';
import { legacySourceRoute } from './walk-legacy-task-contract';

const RULE_PACK = 'garda-agent-orchestrator/runtime/reviews/T-WALK-rule-pack.json';

/** A valid prior rule pack is temporarily unavailable only after startup has authenticated it. */
export function delayedRulePackBinding(): WalkScenario {
    let owner: NativeWalkOwner | undefined;
    let refreshed = false;
    const modulePath = require.resolve('../../../../src/cli/commands/gate-flows/compile/compile-flow-classify');
    return {
        id: 'coverage-live-rule-pack-rebind',
        edits: [{ path: 'src/app.ts', append: '// Status renderer change.\n' },
            { path: 'tests/app.test.ts', append: '// Status renderer check.\n' }],
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'], enforceReviewExpectations: true,
        expectedGates: ['bind-rule-pack-to-preflight'],
        expectedRoutes: [legacySourceRoute('src/gates/next-step/next-step-pre-review-routing.ts',
            'Bind existing POST_PREFLIGHT rule-pack evidence to the current preflight.')],
        disturbanceReason: 'An already authenticated rule pack is temporarily unavailable during classification publication, then restored exactly.',
        configure: () => { owner = undefined; refreshed = false; },
        prepare: async (root, steps) => {
            const last = steps.at(-1);
            if (refreshed || last?.gate !== 'compile-gate' || last.exitCode !== 0) return;
            fs.appendFileSync(path.join(root, 'src/app.ts'), '// Refine the change after compile.\n');
            refreshed = true;
        },
        execute: async (root, step) => {
            if (!refreshed || owner || step.gate !== 'classify-change') return false;
            const source = path.join(root, RULE_PACK), retained = source + '.stand-retained';
            assert.ok(fs.existsSync(source));
            const pack = fs.readFileSync(source);
            const argv = splitCommandLine(step.command!);
            owner = new NativeWalkOwner(root, argv.slice(argv.indexOf('gate') + 1), true);
            try {
                await continuePublication(owner, modulePath, 'const ruleBinding = outputPath && outputSha256', () => {
                    fs.renameSync(source, retained);
                });
                await owner.finish();
                step.exitCode = owner.code;
                step.output = owner.output;
                assert.doesNotMatch(step.output, /^RULE_PACK_BOUND$/mu);
            } finally {
                if (fs.existsSync(retained)) {
                    assert.ok(!fs.existsSync(source), 'Nothing replaced the original rule pack while unavailable.');
                    fs.renameSync(retained, source);
                }
                assert.ok(fs.readFileSync(source).equals(pack), 'Restore the exact authenticated rule-pack bytes.');
            }
            return true;
        },
        cleanup: async () => { await owner?.killTree(); },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            const binds = result.steps.filter(step => step.gate === 'bind-rule-pack-to-preflight');
            assert.equal(binds.length, 1, 'No repeated binding or repeated rule read is needed.');
            assert.equal(binds[0].exitCode, 0, binds[0].output);
        }
    };
}
