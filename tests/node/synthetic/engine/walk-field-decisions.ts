import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readRouteInventory, type FieldDecision } from './walk-routes';
import type { StandFinding } from '../../../../scripts/node-foundation/synthetic/model';

// Only these decisions need fixtures outside the normal walk. Never infer a hit from a passing test.
const checks = [
    ['validation-inspection', 'Retry next-step with a fresh validation inspection.'],
    ['restart-coherent-cycle', 'Resume the approved coherent scope restart.'],
    ['task-reset', 'Ask the operator to reset the task and enter task mode again.'],
    ['classify-change', "nextGate: 'classify-change', title, reason,"],
    ['run-intermediate-command', 'Collect missing case evidence before fresh review.'],
    ['agent-init', 'Complete workspace initialization before task entry.'],
    ['manual-scope-selection', 'Choose explicit scope before restarting task mode.'],
    ['task-plan-integrity', 'Provide an approved task plan with the lane validation commands before task entry.'],
    ['task-plan-integrity', 'Preview a reset before changing the validation plan of an existing task.'],
    ['materialize-planned-scope', 'Finish the edits added to the task before compile.'],
    ['task-reset', 'Ask the operator how to replace a required check that Garda cannot run.'],
    ['await-project-validation', 'Wait for the running check.'],
    ['project-validation-evidence', 'Ask the operator to decide about the used-up validation attempts.'],
    ['run-intermediate-command', 'Continue the interrupted declared recipe.'],
    ['restart-review-cycle', 'reviewer failed without a recorded result, so Garda does not repeat it again by itself.'],
    ['prepare-reviewer-launch', 'the latest one left no report,'],
    ['task-audit-summary', 'Check the original grouped closeout evidence.'],
    ['operator-maintenance', 'Grouped review follow-up lanes need operator-confirmed recovery.',
        'Legacy partial child. Current publication binds all lanes together. Recovery requires confirmation of never-bound lanes.'],
    ['operator-maintenance', 'Grouped review follow-up lanes use non-standard evidence paths.',
        'Legacy batch paths. Current writers bind canonical receipts. The compatibility check refuses a nonstandard batch.'],
    ['materialize-review-follow-up-tasks', "options.reviewType}' deferred items to the grouped follow-up task.",
        'Legacy single lane with a custom receipt. The current writer uses the canonical batch even for one lane.'],
    ['build-scoped-diff', 'but scoped diff metadata must be refreshed',
        'Historic failed specialist receipt followed by a later compile. Current fix_now restarts remediation first. The seeded receipt must request a scoped diff.'],
    ['build-review-context', 'review context after implementation changes.',
        'Historic failed upstream receipt followed by a later compile. Current fix_now restarts remediation first. The seeded receipt must request a fresh review context.']
];
const journal = 'field-decisions.jsonl';

/** A failed supplemental check supplies no route evidence, but must not discard the walk. */
export function collectFieldDecisions(read: () => FieldDecision[], findings: StandFinding[]): FieldDecision[] {
    try { return read(); }
    catch (error) {
        findings.push({ id: 'walk:field-decisions', layer: 'walk', kind: 'contract',
            summary: 'Field checks failed. See walk/field-decisions.tap. ' + String(error).split('\n')[0].slice(0, 240),
            detail: { log: 'walk/field-decisions.tap' } });
        return [];
    }
}

export function readFieldDecisions(directory: string): FieldDecision[] {
    const tap = fs.readFileSync(path.join(directory, 'field-decisions.tap'), 'utf8').split(/\r?\n/u);
    if (!['fail', 'cancelled', 'skipped', 'todo'].every(name => tap.includes('# ' + name + ' 0'))
        || !['live canonical grouped publication', 'live failed-review lineage is not bypassed',
            'field: peer failure in a prefixed build', 'field: peer failure in task tests',
            'field: ordinary docs at closeout'].every(name =>
            tap.some(line => /^ok \d+ - /u.test(line) && line.includes(' - ' + name)))) {
        throw new Error('Incomplete field or compatibility checks');
    }
    const points = readRouteInventory(process.cwd()).points;
    const records: FieldDecision[] = [];
    for (const line of fs.readFileSync(path.join(directory, journal), 'utf8').split('\n').filter(Boolean)) {
        const { id } = JSON.parse(line) as { id: string };
        const prefix = /^(field|compatibility)-decision:/u.exec(id);
        if (!prefix) continue;
        const decision = JSON.parse(id.slice(prefix[0].length)) as FieldDecision;
        const compatibility = prefix[1] === 'compatibility';
        if (!Array.isArray(decision.routes) || !(decision.status === 'READY' || decision.status === 'WAITING_FOR_OPERATOR'
            || compatibility && decision.status === 'BLOCKED'))
            throw new Error('Malformed field decision');
        records.push({ ...decision, compatibility: compatibility ? 'contract' : undefined });
    }
    return checks.map(([gate, signature, compatibility]) => {
        // Manual scope recovery supplies the gate before its wrapper sets BLOCKED. A silent
        // launch supplies BLOCKED and inherits the gate by spread. Verify both on the actual return.
        const matches = points.filter(point => point.expression.includes(signature)
            && (point.blocked || gate === 'manual-scope-selection')
            && (point.gates.includes(gate) || gate === 'prepare-reviewer-launch' && point.gates.length === 0));
        if (matches.length !== 1) throw new Error('Ambiguous field route: ' + gate);
        const route = matches[0].id;
        const hits = records.filter(record => record.gate === gate && Boolean(record.compatibility) === Boolean(compatibility)
            && record.routes?.includes(route));
        if (hits.length !== 1) throw new Error('Expected one returned field decision for ' + route + ', got ' + hits.length);
        return { gate, status: hits[0].status, routes: [route], compatibility };
    });
}

/** Run once on the owner shard. Both the TAP log and the raw journal are sealed by the shard envelope. */
export function runFieldDecisions(directory: string): FieldDecision[] {
    const output = path.join(directory, journal);
    fs.writeFileSync(output, '');
    const files = ['synthetic-live-validation-inspection',
        'synthetic-coherent-scope-post-preflight',
        'synthetic-live-ctest-recovery',
        '../gates/next-step/next-step-test-first-routing',
        '../gates/next-step/next-step-peer-failure',
        '../gates/next-step/next-step-doc-impact-post-review-docs',
        'synthetic-live-navigator-provenance',
        '../cli/commands/task-composite-start',
        '../cli/commands/task-composite-validation',
        '../cli/commands/gates/preflight/gates-task-required-reviews',
        '../cli/commands/gates/review-launch/gates-review-extra-launch-regression',
        '../gates/next-step/next-step-quality-checklist-routing',
        '../gates/next-step/next-step-post-review-routes',
        '../gates/next-step/next-step-review-reuse-stale-context',
        '../gates/review/review-findings-follow-up-tasks'];
    const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
    for (const key of Object.keys(env)) if (key.startsWith('GARDA_SYNTHETIC_WALK_')) delete env[key];
    const log = fs.openSync(path.join(directory, 'field-decisions.tap'), 'w');
    try {
        execFileSync(process.execPath, ['--require', require.resolve('./walk-route-observer'), '--test',
            '--test-reporter=tap', '--test-concurrency=2',
            '--test-name-pattern=a concurrent declared-validation edit|live CTest closes|field: a resumed scope expansion|refreshes the same-path preflight|live canonical grouped publication|live failed-review lineage'
                + '|field: ordinary docs at closeout|field: peer failure|recovers the field stuck state through an operator-confirmed batch command|blocks grouped batch routing'
                + '|requires agent initialization before a new start|requires explicit lane commands before entry'
                + '|asks for manual scope after an unplanned protected baseline'
                + '|navigator adopts an enabled task-required lane with existing preflight=false'
                + '|a file added to the task before it exists|refuses an unrunnable plan check|waits for the running plan check'
                + '|awaits a declared recipe while its owner lives|when the last approved run left unusable evidence'
                + '|second failed launch|two silent reviewers of the last review'
                + '|refreshes scoped diff before rebuilding a stale failed specialist|refreshes review context after a failed upstream',
            ...files.map(file => path.resolve(__dirname, '..', file + '.test.js'))],
        { windowsHide: true, stdio: ['ignore', log, log], env: { ...env, GARDA_STAND_CHECK_EVIDENCE: output } });
    } finally { fs.closeSync(log); }
    return readFieldDecisions(directory);
}
