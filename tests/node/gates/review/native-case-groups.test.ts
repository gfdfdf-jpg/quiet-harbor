import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runIntermediateCommandCommand } from '../../../../src/cli/commands/gates';
import { validationDigest } from '../../../../src/core/project-validation-identity';
import { runIntermediateGroups } from '../../../../src/cli/commands/gate-flows/command-run/intermediate-groups';
import { MAX_BOUNDARY_SOURCE_REFERENCES } from '../../../../src/core/trust-boundary-source-evidence';
import { inspectQualityValidationPhases } from '../../../../src/gates/quality-checklist/quality-checklist-validation-phases';
import { resolveFocusedRunBeforeChecklistRoute } from '../../../../src/gates/next-step/next-step-validation-routes';
import { readRecordedCaseInvocation } from '../../../../src/gates/next-step/next-step-test-first-routing';
import { buildNextStepInstruction } from '../../../../src/gates/next-step/next-step-command-formatters';
import { readFocusedCommandHints } from '../../../../src/gates/test-first/expected-red-evidence';
import { readImmutableValidationEventSnapshot } from '../../../../src/gates/project-validation/attempt-evidence';
import { createTempRepo } from '../../cli/commands/gates/preflight/gates-preflight-fixtures';
import { TASK, SOURCE, CASE, SECOND_SOURCE, SECOND_CASE, prepareFixture, fixture } from './native-case-fixtures';

test('distinct Gradle and Maven roots overlap while shared roots run sequentially', async t => {
    const repoRoot = createTempRepo();
    t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    for (const root of ['kotlin', 'scala']) {
        fs.mkdirSync(path.join(repoRoot, root));
        fs.writeFileSync(path.join(repoRoot, root, 'Check.kt'), 'class Check');
        fs.writeFileSync(path.join(repoRoot, root, 'Price.scala'), 'class Price');
        fs.writeFileSync(path.join(repoRoot, root, 'pom.xml'), '<project/>');
    }
    for (const other of ['scala', 'kotlin', 'forwarded', 'shared-report']) {
        const project = other === 'kotlin' ? other : 'scala';
        let active = 0, peak = 0;
        const groups = [{ command: 'gradle -p kotlin test --tests Check',
            selected_cases: [{ source: 'kotlin/Check.kt', case_id: 'Check', selector: 'Check' }] },
        { command: 'mvn -f ' + project + '/pom.xml -Dtest=Price test',
            selected_cases: [{ source: project + '/Price.scala', case_id: 'Price', selector: 'Price' }] }];
        if (other === 'forwarded') {
            groups[0].command = 'npm test -- --prefix kotlin Check';
            groups[1].command = 'npm test -- --prefix scala Price';
        }
        if (other === 'shared-report') for (const group of groups)
            Object.assign(group, { report_files: [{ path: 'report.xml', max_bytes: 4096 }] });
        const result = await runIntermediateGroups({ repoRoot, groups, preflightPath: 'preflight.json' }, async args => {
            peak = Math.max(peak, ++active);
            await Promise.resolve();
            active--;
            return { exitCode: 0, outputLines: [String(args.command)] };
        });
        assert.equal(result.exitCode, 0);
        assert.equal(peak, other === 'scala' ? 2 : 1);
        assert.equal(active, 0);
    }
});

test('distinct npm roots execute both real groups before either completes', async t => {
    const f = prepareFixture();
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const groups = ['cart', 'price'].map(root => {
        const dir = path.join(f.repoRoot, root);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node check.cjs' } }));
        fs.writeFileSync(path.join(dir, 'check.cjs'), 'console.log("checked");');
        return { command: 'npm --prefix ' + root + ' test', selected_cases: [root + '/check.cjs'] };
    });
    const run = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK, preflightPath: f.preflightPath, groups });
    assert.equal(run.exitCode, 0, run.outputLines.join('\n'));
    const events = readImmutableValidationEventSnapshot(f.repoRoot, TASK).events.map(event => event.event_type);
    assert.deepEqual(events.filter(type => type.startsWith('INTERMEDIATE_COMMAND_')), [
        'INTERMEDIATE_COMMAND_STARTED', 'INTERMEDIATE_COMMAND_STARTED', 'INTERMEDIATE_COMMAND_RUN', 'INTERMEDIATE_COMMAND_RUN'
    ]);
});

test('group failure names the failing stack and retry retains successful native cases', async t => {
    const f = await fixture(false, true);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const first = { source: SOURCE, case_id: CASE, selector: CASE };
    const second = { source: SECOND_SOURCE, case_id: SECOND_CASE, selector: SECOND_CASE };
    const matrix = [{ boundary_id: 'TB-GROUPS', boundary: 'Command to native case evidence',
        authority_source: 'Task preflight', mutable_inputs: ['source and output'], integrity_evidence: ['source hashes'],
        canonical_reconstruction: 'Read genuine command evidence.', toctou_replay: 'Reject superseded executions.',
        negative_paths: [{ kind: 'other', scenario: 'Separate failures', expected_behavior: 'Retain the valid case only.',
            evidence_files: [first, second].map(item => item.source + '#' + item.case_id) }] }];
    const phases = () => inspectQualityValidationPhases({ ...f, taskId: TASK, matrix, matrixRequired: true })!.phases;
    const fresh = prepareFixture(false, true);
    t.after(() => fs.rmSync(fresh.repoRoot, { recursive: true, force: true }));
    const current = () => inspectQualityValidationPhases({ ...fresh, taskId: TASK, matrix, matrixRequired: true,
        preflightSha256: validationDigest(fresh.preflightFile) })!.phases;
    const rejected = () => current().obligations.map(item => item.execution);
    const initial = current();
    const options = { cliPrefix: 'garda', taskId: TASK, preflightPath: fresh.preflightPath };
    const split = resolveFocusedRunBeforeChecklistRoute({ ...options, phases: initial })!;
    assert.match(buildNextStepInstruction({ task_id: TASK, navigator_command: 'garda next-step ' + TASK,
        status: 'READY', next_gate: 'run-intermediate-command', commands: split.commands, reason: split.reason })!, /--group /u);
    const fail = (claims: typeof first[]) => runIntermediateCommandCommand({ repoRoot: fresh.repoRoot,
        taskId: TASK, preflightPath: fresh.preflightPath, groups: claims.map(claim => ({
            command: 'node ' + claim.source + ' --select ' + claim.case_id + ' invalid', selected_cases: [claim] })) });
    assert.notEqual((await fail([first])).exitCode, 0);
    assert.deepEqual(rejected(), ['REJECTED', 'PENDING']);
    assert.notEqual((await fail([first, second])).exitCode, 0);
    assert.deepEqual(rejected(), ['REJECTED', 'REJECTED']);
    const recorded = resolveFocusedRunBeforeChecklistRoute({ ...options, phases: initial,
        readRecordedInvocation: cases => readRecordedCaseInvocation(fresh.repoRoot, TASK, fresh.preflightPath, cases) });
    assert.equal(recorded?.commands[0]?.command.match(/ --group /gu)?.length, 2);
    const pending = phases();
    assert.deepEqual(pending.obligations.map(item => item.execution), ['OBSERVED', 'PENDING']);
    const route = resolveFocusedRunBeforeChecklistRoute({ phases: pending, cliPrefix: 'garda', taskId: TASK,
        preflightPath: f.preflightPath });
    assert.ok(route?.reason.includes(SECOND_CASE) && !route.reason.includes(CASE));
    const one = { command: f.command, selected_cases: [first] };
    const two = { command: 'node ' + SECOND_SOURCE + ' --select ' + SECOND_CASE, selected_cases: [second] };
    const run = (groups: unknown[]) => runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        preflightPath: f.preflightPath, groups: groups.map(group => JSON.stringify(group)) });
    await assert.rejects(run([one, { ...two, command: two.command + ' && node invalid' }]), /literal/iu);
    await assert.rejects(run([one, one]), /Group 2.*repeated/iu);
    await assert.rejects(run([one, null]), /Group 2.*JSON object/u);
    await assert.rejects(run([]), /without single-command/u);
    await assert.rejects(run([{ ...one, unexpected: true }]), /Group 1.*requires/u);
    await assert.rejects(run([{ recipe_id: 'a' }, { recipe_id: 'a' }]), /Group 2.*repeated/iu);
    await assert.rejects(run([{ recipe_id: 'a' }, two]), /cannot be mixed/u);
    const failed = await run([one, { ...two, command: two.command + ' invalid' }]);
    assert.notEqual(failed.exitCode, 0);
    assert.ok(failed.outputLines.some(line => line.includes('Group 2') && line.includes(SECOND_SOURCE)));
    const after = phases();
    assert.deepEqual(after.obligations.map(item => item.execution), ['OBSERVED', 'REJECTED']);
    const retry = await run([two]);
    assert.equal(retry.exitCode, 0, retry.outputLines.join('\n'));
    const complete = phases();
    assert.equal(complete.execution, 'OBSERVED');
    assert.equal(complete.obligations[0].attempt_id, after.obligations[0].attempt_id);
    const hints = readFocusedCommandHints(f.repoRoot, TASK, { sources: [SOURCE, SECOND_SOURCE], cases: [first, second] });
    assert.deepEqual(hints?.map(item => item.command), [one.command, two.command]);
});

test('group options reject conflicts before dispatch and preserve a thrown runner error', async t => {
    const f = prepareFixture();
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const group = { command: f.command, command_source: 'node-test', selected_cases: [SOURCE] };
    const options = { repoRoot: f.repoRoot, taskId: TASK, preflightPath: f.preflightPath, groups: [group] };
    for (const invalid of [{ expectFailure: true }, { command: f.command }, { preflightPath: undefined },
        { groups: Array(MAX_BOUNDARY_SOURCE_REFERENCES + 1).fill(group) }, { groups: [group, group] },
        { groups: [{ ...group, command_source: 'unknown' }] }]) {
        await assert.rejects(runIntermediateCommandCommand({ ...options, ...invalid }), /Group 2.*repeated|requires|without single-command/iu);
    }
    const result = await runIntermediateGroups(options, async args => {
        assert.equal(args.commandSource, 'node-test');
        throw new Error('runner unavailable');
    });
    assert.notEqual(result.exitCode, 0);
    assert.match(result.outputLines[0], /Group 1 .*failed.*runner unavailable/u);
});
