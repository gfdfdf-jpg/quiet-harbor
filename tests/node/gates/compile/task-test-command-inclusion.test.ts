import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildTaskValidationPlan, taskValidationSemanticReviewViolations } from '../../../../src/core/task-validation-plan';
import { startTaskTestExecutionProof, completeTaskTestExecutionProof, taskTestExecutionProofSatisfied } from '../../../../src/gates/full-suite/task-test-execution-proof';

test('literal test files bind individually and an unselected companion cannot claim coverage', () => {
    const files = ['first.test.js', 'second.test.js'].map((path, i) => ({ path, sha256: String(i).repeat(64) }));
    const plan = buildTaskValidationPlan('node --test first.test.js second.test.js', files);
    assert.deepEqual(plan.targets.map(t => [t.path, t.sha256, t.association]), files.map(f => [f.path, f.sha256, 'literal']));
    assert.throws(() => buildTaskValidationPlan('node --test first.test.js', files), /no exact argv association/u);
});

test('module and directory selection need an explicit association and test review, regardless of inherited defaults', () => {
    for (const [command, entrypoint, path] of [
        ['mvn -f pom.xml -pl application -am verify', 'application', 'application/src/test/java/example/StatusTest.java'],
        ['pytest tests', 'tests', 'tests/test_queue.py']
    ]) {
        const files = [{ path, sha256: 'a'.repeat(64) }];
        const claim = { path, entrypoint, reason: 'The selected module or directory contains this test.' };
        assert.throws(() => buildTaskValidationPlan(command, files), /no exact argv association/u);
        assert.throws(() => buildTaskValidationPlan(command.replace(entrypoint, 'other'), files, { targets: [claim] }), /no exact argv association/u);
        assert.throws(() => buildTaskValidationPlan(command, files, { targets: [claim, claim] }), /distinct/u);
        const plan = buildTaskValidationPlan(command, files, { targets: [claim] });
        assert.equal(plan.targets[0].association, 'symbolic');
        assert.equal(taskValidationSemanticReviewViolations(plan, [], [], { test: false }).length, 1);
    }
});

test('Maven execution proof accepts a fresh executed class and refuses missing, stale, skipped or foreign reports', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-maven-proof-'));
    const target = 'application/src/test/java/example/StatusTest.java';
    const command = 'mvn -f pom.xml -pl application verify';
    const report = path.join(root, 'application/target/surefire-reports/TEST-example.StatusTest.xml');
    try {
        fs.mkdirSync(path.dirname(path.join(root, target)), { recursive: true });
        fs.writeFileSync(path.join(root, target), 'package example; class StatusTest {}');
        fs.mkdirSync(path.dirname(report), { recursive: true });
        fs.writeFileSync(report, '<testsuite><testcase classname="example.StatusTest" name="old"/></testsuite>');
        assert.deepEqual(startTaskTestExecutionProof(root, command, [target], ''), []);
        for (const outcome of ['stale', 'missing', 'skipped', 'foreign', 'failed', 'log', 'truncated', 'runs'] as const) {
            // Establish a real before observation after deletion: Windows file tunneling can
            // otherwise preserve the deleted file's birth time and make the next write ambiguous.
            if (!fs.existsSync(report)) fs.writeFileSync(report, '<testsuite><testcase classname="example.StatusTest" name="before"/></testsuite>');
            const start = startTaskTestExecutionProof(root, command, [target], 'T-186-3');
            await new Promise(resolve => setTimeout(resolve, 20));
            if (outcome === 'missing') fs.rmSync(report, { force: true });
            else if (outcome === 'log') fs.writeFileSync(report,
                '<testsuite><system-out><![CDATA[<testcase classname="example.StatusTest" name="example"/>]]></system-out></testsuite>');
            else if (outcome === 'truncated') fs.writeFileSync(report,
                '<testsuite><testcase classname="example.StatusTest" name="incomplete"/>');
            else if (outcome !== 'stale') fs.writeFileSync(report,
                `<testsuite><testcase classname="${outcome === 'foreign' ? 'example.OtherTest' : 'example.StatusTest'}" name="${outcome}">${outcome === 'skipped' ? '<skipped/>' : outcome === 'failed' ? '<failure message="expected 4"/>' : ''}</testcase></testsuite>`);
            const proof = completeTaskTestExecutionProof(root, start);
            assert.equal(proof.violations.length === 0, outcome === 'runs', outcome);
            if (outcome === 'skipped' || outcome === 'failed') assert.match(proof.violations.join(' '), /skipped, failed or errored/u);
            // A failed case ran: only the failed observation is reported, never a missing execution.
            assert.equal(proof.violations.some(violation => /no fresh unskipped/u.test(violation)), outcome !== 'runs' && outcome !== 'failed', outcome);
            assert.equal(proof.reports.length, ['runs', 'skipped', 'foreign', 'failed', 'log', 'truncated'].includes(outcome) ? 1 : 0, outcome);
            if (proof.reports.length) assert.match(proof.reports[0].start.anchor.identity.path, /(?:^|\/)runtime\/validation-output\/task-test-proof-T-186-3-/u);
            assert.equal(taskTestExecutionProofSatisfied(command, [target], proof.reports), outcome === 'runs', outcome);
            assert.equal(taskTestExecutionProofSatisfied(command, [target], undefined), false);
            assert.equal(taskTestExecutionProofSatisfied(command, ['application/src/test/java/other/StatusTest.java'], proof.reports), false);
        }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Maven root and arbitrarily nested modules bind fresh Surefire and Failsafe execution to the exact class', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-maven-layout-'));
    const command = 'mvn -o -Dtest=example.StatusTest test';
    try {
        for (const module of ['', 'application', 'backend/services/status/application']) {
            const target = path.posix.join(module, 'src/test/java/example/StatusTest.java');
            fs.mkdirSync(path.dirname(path.join(root, target)), { recursive: true });
            fs.writeFileSync(path.join(root, target), 'package example; class StatusTest {}');
            for (const directory of ['surefire-reports', 'failsafe-reports']) {
                const reportRelative = path.posix.join(module, 'target', directory, 'TEST-example.StatusTest.xml');
                const report = path.join(root, reportRelative);
                const start = startTaskTestExecutionProof(root, command, [target], 'T-186-3');
                for (const capture of start[0].starts) assert.match(capture.anchor.identity.path, /task-test-proof-T-186-3-/u);
                assert.deepEqual(start[0].starts.map(capture => capture.declarations[0].path),
                    ['surefire-reports', 'failsafe-reports'].map(dir => path.posix.join(module, 'target', dir, 'TEST-example.StatusTest.xml')));
                await new Promise(resolve => setTimeout(resolve, 20));
                fs.mkdirSync(path.dirname(report), { recursive: true });
                fs.writeFileSync(report, '<testsuite><testcase classname="example.StatusTest" name="runs"/><!-- <skipped/> --></testsuite>');
                const proof = completeTaskTestExecutionProof(root, start);
                assert.deepEqual(proof.violations, [], reportRelative);
                assert.equal(taskTestExecutionProofSatisfied(command, [target], proof.reports), true, reportRelative);
                assert.equal(taskTestExecutionProofSatisfied(command, [path.posix.join('other', target)], proof.reports), false);
                fs.rmSync(report);
            }
            fs.writeFileSync(path.join(root, target), 'package wrong; class StatusTest {}');
            assert.deepEqual(startTaskTestExecutionProof(root, command, [target], 'T-186-3'), [], 'An inconclusive adapter falls back to generic execution.');
        }
        const ambiguous = 'src/test/java/nested/src/test/java/example/StatusTest.java';
        fs.mkdirSync(path.dirname(path.join(root, ambiguous)), { recursive: true });
        fs.writeFileSync(path.join(root, ambiguous), 'package example; class StatusTest {}');
        assert.deepEqual(startTaskTestExecutionProof(root, command, [ambiguous], 'T-186-3'), []);
        assert.equal(taskTestExecutionProofSatisfied(command, [ambiguous], []), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
