import { after, before, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { registerParentCompletionContract, readParentCompletionContract, readParentQueue, isCompletedReviewFollowUpBridge } from '../../../../src/gates/parent-audit/parent-audit-contract';
import { reconcileSuccessfulCompletionFinalizationAsync } from '../../../../src/cli/commands/gate-flows/completion/completion-finalization';
import * as taskAudit from '../../../../src/gates/task-audit/task-audit-summary';
import * as closeoutSync from '../../../../src/gates/task-audit/task-audit-summary-closeout-sync';
import { readNativeDecomposedParentFacts } from '../../../../src/gates/task-audit/task-audit-summary-lifecycle';
import { resolveParentAuditNavigation } from '../../../../src/gates/parent-audit/parent-audit-navigation';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import * as parentState from '../../../../src/gates/parent-audit/parent-audit-state';
import { splitCommandLine } from '../../../../src/core/command-line';
import { createNextStepEffectPlanner, createNextStepEffectExecutor, assertNextStepEffectExecutionComplete } from '../../../../src/gates/next-step/next-step-effects';
import { resolveTaskQueueTransactionLockPath } from '../../../../src/core/task-queue/task-queue-repository';
import { transitionDecomposedParentsToDone } from '../../../../src/gates/next-step/next-step-task-queue-transitions';
import { appendMandatoryTaskEvent } from '../../../../src/gate-runtime/task-events';
import { buildStrictDecompositionDecisionArtifact } from '../../../../src/gates/task-mode/strict-decomposition-decision';
import { parentDigest, readParentEvents } from '../../../../src/gates/parent-audit/parent-audit-auth';
import { cleanupParentFixtures, parentFixture, PARENT_ID, publishChild } from './parent-audit-test-support';
import { completeRestoredParentAcceptance, hasRestoredParentAcceptanceEvidence } from '../../../../src/gates/parent-audit/parent-audit-restored-completion';
import { runParentValidation } from '../../../../src/gates/parent-audit/parent-audit-validation';
import { startProjectPeer } from '../next-step/project-workspace-peer';
import { runGitFixtureCommand } from '../git-fixtures';

afterEach(cleanupParentFixtures);

// Git variables inherited from the caller must not redirect SOURCE publication in these temporary repositories.
const inheritedGit = new Map<string, string>();
before(() => {
    for (const name of Object.keys(process.env)) {
        if (!/^(?:GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|GIT_CONFIG(?:_|$))/iu.test(name)) continue;
        inheritedGit.set(name, process.env[name]!);
        delete process.env[name];
    }
});
after(() => { for (const [name, value] of inheritedGit) process.env[name] = value; });

test('a DONE row cannot impersonate restored full-suite parent acceptance', async () => {
    const fixture = await parentFixture({ origin: 'manual', enabled: true });
    registerParentCompletionContract(fixture.root, PARENT_ID);
    const file = path.join(fixture.root, 'TASK.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(`| ${PARENT_ID} | DECOMPOSED |`, `| ${PARENT_ID} | DONE |`));
    assert.throws(() => completeRestoredParentAcceptance(fixture.root, PARENT_ID), /requires accepted native parent SOURCE/u);
    assert.equal(hasRestoredParentAcceptanceEvidence(fixture.root, PARENT_ID), false);
    assert.equal(readParentEvents(fixture.root, PARENT_ID).some(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'), false);
});

async function retainedNestedFixture() {
    const fixture = await parentFixture({ legacy: true, children: false });
    const outer = 'T-PARENT';
    fs.appendFileSync(path.join(fixture.root, 'TASK.md'),
        `| ${outer} | DECOMPOSED | P0 | test | Retained outer parent | local | 2026-10-21 | balanced | Decomposition source: orchestrator; child tasks: ${PARENT_ID}, ${outer}-2; |\n`
        + `| ${outer}-2 | DONE | P0 | test | Retained outer leaf | local | 2026-10-21 | balanced | Completed leaf. |\n`);
    appendMandatoryTaskEvent(fixture.bundle, outer, 'TASK_MODE_ENTERED', 'PASS', 'Isolated retained outer entry.', { dirty_workspace_baseline_count: 0 });
    const decision = buildStrictDecompositionDecisionArtifact({ taskId: outer, decision: 'split-required', taskProfile: 'balanced',
        taskSummary: 'Retained outer parent', reason: 'Two isolated child packages preserve the retained graph.', scopeRisk: 'Nested native parent acceptance.',
        expectedReviewTypes: ['code'], atomicityConstraints: ['Keep the original graph.'],
        workPackageContract: { schema_version: 2, finding_obligations: [], work_packages: [1, 2].map(index => ({
            task_id: `${outer}-${index}`, profile: 'balanced', root_cause_area: `retained-${index}`, objective: `Complete retained child ${index}.`,
            scope_obligations: [`Preserve child ${index}.`], validation_contract: ['Run native gates.'], finding_obligation_ids: [], required_review_types: ['code']
        })) } });
    const file = path.join(fixture.reviews, outer + '-strict-decomposition-decision.json');
    fs.writeFileSync(file, JSON.stringify(decision));
    appendMandatoryTaskEvent(fixture.bundle, outer, 'STRICT_DECOMPOSITION_DECISION_RECORDED', 'INFO', 'Isolated retained outer decision.', {
        artifact_path: file.replace(/\\/gu, '/'), artifact_sha256: parentDigest(fs.readFileSync(file)), decision: 'split-required', task_profile: 'balanced',
        task_summary_sha256: decision.task_summary_sha256, proposed_child_task_ids: decision.proposed_children.map(child => child.task_id),
        work_package_contract_sha256: decision.work_package_contract_sha256
    });
    return { ...fixture, outer };
}

test('retained nested runtime parents route compatibility before publishing DONE', async () => {
    const fixture = await retainedNestedFixture(), queue = readParentQueue(fixture.root), effects = createNextStepEffectPlanner();
    const route = resolveParentAuditNavigation({ repoRoot: fixture.root, taskId: fixture.outer, taskEntry: queue.entries.get(fixture.outer)!,
        taskEntries: queue.entries, cliPrefix: 'node bin/garda.js', eventsRoot: fixture.bundle + '/runtime/task-events', effects });
    assert.equal(route?.nextGate, 'child-task');
    assert.match(route!.commands[0].command, new RegExp(`next-step "${PARENT_ID}"`, 'u'));
    assert.equal(effects.pendingPlan(), null, 'unregistered native parents cannot schedule a DONE effect');
    const nested = resolveParentAuditNavigation({ repoRoot: fixture.root, taskId: PARENT_ID, taskEntry: queue.entries.get(PARENT_ID)!,
        taskEntries: queue.entries, cliPrefix: 'node bin/garda.js', eventsRoot: fixture.bundle + '/runtime/task-events' });
    assert.equal(nested!.nextGate, 'parent-audit');
    assert.match(nested!.commands[0].command, /--phase register.*--audit-enabled/u);
});

test('retained native parent cannot bypass SOURCE by erasing queue provenance before DONE', async () => {
    const fixture = await retainedNestedFixture(), file = path.join(fixture.root, 'TASK.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('Decomposition source: orchestrator; ', ''));
    const before = fs.readFileSync(file);
    const result = transitionDecomposedParentsToDone({ repoRoot: fixture.root, eventsRoot: fixture.bundle + '/runtime/task-events',
        rootTaskId: fixture.outer, taskIds: [PARENT_ID, fixture.outer] });
    assert.equal(result.outcome, 'write_failed');
    assert.match(result.error_message || '', /contract|SOURCE|compatibility/iu);
    assert.deepEqual(fs.readFileSync(file), before);
    for (const taskId of [PARENT_ID, fixture.outer]) {
        assert.equal(readParentEvents(fixture.root, taskId).some(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'), false);
    }
});

test('a retained native parent cannot impersonate a DONE ordinary review-follow-up bridge', async () => {
    const fixture = await retainedNestedFixture(), queue = readParentQueue(fixture.root), entry = queue.entries.get(PARENT_ID)!;
    const followUp = `${PARENT_ID}-F1`;
    const disguised = { ...entry, status: 'DONE', notes: `Review follow-up tasks materialized: \`${followUp}\`; artifact \`retained.json\`.` };
    queue.entries.set(PARENT_ID, disguised);
    queue.entries.set(followUp, { ...entry, taskId: followUp, status: 'DONE', notes: 'Accepted follow-up.' });
    assert.equal(isCompletedReviewFollowUpBridge(fixture.root, disguised, queue.entries), false);
});

test('outer grouping cannot skip a nested parent whose leaves are DONE but audit is pending', async () => {
    const fixture = await parentFixture({ enabled: true }); registerParentCompletionContract(fixture.root, PARENT_ID);
    const outer = 'T-GROUP-1';
    fs.appendFileSync(path.join(fixture.root, 'TASK.md'),
        `| ${outer} | DECOMPOSED | P0 | test | Outer manual group | local | 2026-10-21 | balanced | Decomposition source: manual-operator; child tasks: ${PARENT_ID}, ${PARENT_ID}-1; |\n`);
    const queue = readParentQueue(fixture.root);
    const route = resolveParentAuditNavigation({ repoRoot: fixture.root, taskId: outer, taskEntry: queue.entries.get(outer)!,
        taskEntries: queue.entries, cliPrefix: 'node bin/garda.js', eventsRoot: fixture.bundle + '/runtime/task-events' });
    assert.equal(route!.nextGate, 'child-task');
    assert.match(route!.commands[0].command, new RegExp(`next-step "${PARENT_ID}"`, 'u'));
    assert.doesNotMatch(route!.commands[0].command, /complete-decomposed-parents/u);
});

test('manual grouping plans automatic completion without launching an aggregate reviewer', async () => {
    const fixture = await parentFixture({ origin: 'manual', enabled: true }); registerParentCompletionContract(fixture.root, PARENT_ID);
    const queue = readParentQueue(fixture.root), effects = createNextStepEffectPlanner();
    const route = resolveParentAuditNavigation({ repoRoot: fixture.root, taskId: PARENT_ID, taskEntry: queue.entries.get(PARENT_ID)!,
        taskEntries: queue.entries, cliPrefix: 'node bin/garda.js', eventsRoot: fixture.bundle + '/runtime/task-events', effects });
    assert.equal(route!.nextGate, null);
    assert.deepEqual(route!.commands, []);
    assert.equal(effects.pendingPlan()!.effects[0].kind, 'complete-accepted-parent');
});

test('a DONE child with a pending follow-up delays parent publication, including at write time', async () => {
    const { root, bundle } = await parentFixture({ origin: 'manual' });
    registerParentCompletionContract(root, PARENT_ID);
    const file = path.join(root, 'TASK.md'), followUp = PARENT_ID + '-2-F1';
    const queue = fs.readFileSync(file, 'utf8').replace('Second requirement.',
        `Second requirement. Review follow-up tasks materialized: \`${followUp}\`; artifact \`group.json\`.`)
        + `| ${followUp} | TODO | P0 | test | Follow-up | local | 2026-10-21 | free | Add a regression test. |\n`;
    const navigate = (effects = createNextStepEffectPlanner()) => {
        const { entries } = readParentQueue(root);
        return resolveParentAuditNavigation({ repoRoot: root, taskId: PARENT_ID, taskEntry: entries.get(PARENT_ID)!,
            taskEntries: entries, cliPrefix: 'node bin/garda.js', eventsRoot: bundle + '/runtime/task-events', effects })!;
    };
    const planner = createNextStepEffectPlanner();
    navigate(planner);
    const executor = createNextStepEffectExecutor(planner.pendingPlan()!);
    const raced = navigate({ ...executor, run(effect) {
        fs.writeFileSync(file, queue);
        return executor.run(effect);
    } });
    const retry = createNextStepEffectPlanner();
    for (const step of [raced, navigate(retry)]) {
        assert.equal(step.nextGate, 'child-task', step.reason);
        assert.equal(step.commands[0].command, `node bin/garda.js next-step "${followUp}" --repo-root "."`);
        assert.doesNotMatch(step.reason, /permissions|lock/u);
    }
    assert.equal(retry.pendingPlan(), null);
    assert.equal(fs.readFileSync(file, 'utf8'), queue);
    fs.writeFileSync(file, queue.replace(`| ${followUp} | TODO |`, `| ${followUp} | DONE |`));
    const resumed = createNextStepEffectPlanner();
    navigate(resumed);
    assert.equal(resumed.pendingPlan()?.effects[0].kind, 'complete-accepted-parent');
});

test('parent navigator retries inherited Git overrides without reopening or changing child evidence', async () => {
    const fixture = await parentFixture({ origin: 'manual', enabled: true });
    registerParentCompletionContract(fixture.root, PARENT_ID);
    const inspect = () => resolveNextStep({ repoRoot: fixture.root, taskId: PARENT_ID });
    const history = () => [PARENT_ID, PARENT_ID + '-1', PARENT_ID + '-2'].map(id => readParentEvents(fixture.root, id));
    const before = history();
    const queue = readParentQueue(fixture.root).bytes;
    const clean = inspect();
    assert.equal(clean.next_gate, 'next-step-effect', clean.reason);
    assert.match(clean.reason, /Complete source-qualified parent/u);
    try {
        process.env.GIT_CONFIG_COUNT = '1';
        process.env.GIT_CONFIG_KEY_0 = 'test.marker';
        process.env.GIT_CONFIG_VALUE_0 = 'private-test-marker';
        const blocked = inspect();
        assert.equal(blocked.status, 'READY');
        assert.equal(blocked.next_gate, 'git-observation', blocked.reason);
        assert.match(blocked.reason, /Git proof rejects inherited repository environment overrides/u);
        assert.match(blocked.reason, /fresh process.*GIT_CONFIG_/u);
        assert.doesNotMatch(blocked.reason, /private-test-marker|reopen|No agent command/u);
        assert.deepEqual(blocked.commands.map(item => item.command), [blocked.navigator_command]);
        assert.match(blocked.commands[0].command, /next-step "T-PARENT-1"/u);
        assert.equal(process.env.GIT_CONFIG_VALUE_0, 'private-test-marker');
        assert.deepEqual(readParentQueue(fixture.root).bytes, queue);
        assert.deepEqual(history(), before);
    } finally {
        delete process.env.GIT_CONFIG_COUNT;
        delete process.env.GIT_CONFIG_KEY_0;
        delete process.env.GIT_CONFIG_VALUE_0;
    }
    const retry = inspect();
    assert.equal(retry.next_gate, clean.next_gate, retry.reason);
    assert.deepEqual(retry.commands, clean.commands);
});

test('Git proof retries preserve custom review and event roots as separate CLI arguments', async () => {
    const fixture = await parentFixture({ origin: 'manual', enabled: true });
    registerParentCompletionContract(fixture.root, PARENT_ID);
    const queue = readParentQueue(fixture.root);
    const previous = process.env.GIT_NAMESPACE;
    try {
        process.env.GIT_NAMESPACE = 'fixture-namespace';
        for (const [reviews, events] of [[true, false], [false, true], [true, true], [false, false]]) {
            const route = resolveParentAuditNavigation({
                repoRoot: fixture.root, taskId: PARENT_ID, taskEntry: queue.entries.get(PARENT_ID)!,
                taskEntries: queue.entries, cliPrefix: 'node bin/garda.js',
                reviewsRoot: reviews ? path.join(fixture.root, 'custom reviews') : fixture.reviews,
                eventsRoot: events ? path.join(fixture.root, 'custom events') : path.join(fixture.bundle, 'runtime/task-events')
            });
            assert.equal(route?.nextGate, 'git-observation', route?.reason);
            assert.equal(route.commands.length, 1);
            assert.deepEqual(splitCommandLine(route.commands[0].command), [
                'node', 'bin/garda.js', 'next-step', PARENT_ID, '--repo-root', '.',
                ...(reviews ? ['--reviews-root', 'custom reviews'] : []),
                ...(events ? ['--events-root', 'custom events'] : [])
            ]);
        }
    } finally {
        if (previous === undefined) delete process.env.GIT_NAMESPACE;
        else process.env.GIT_NAMESPACE = previous;
    }
    assert.deepEqual(readParentQueue(fixture.root).bytes, queue.bytes);
});

test('a Git directory override cannot mask missing child history or a second inspection violation', async t => {
    const fixture = await parentFixture({ origin: 'manual', enabled: true });
    registerParentCompletionContract(fixture.root, PARENT_ID);
    const missing = await parentFixture({ origin: 'manual', children: false });
    registerParentCompletionContract(missing.root, PARENT_ID);
    function inspect(workspace: typeof fixture) {
        const queue = readParentQueue(workspace.root);
        return resolveParentAuditNavigation({ repoRoot: workspace.root, taskId: PARENT_ID,
            taskEntry: queue.entries.get(PARENT_ID)!, taskEntries: queue.entries, cliPrefix: 'node bin/garda.js',
            eventsRoot: path.join(workspace.bundle, 'runtime/task-events') });
    }
    const previous = process.env.GIT_DIR;
    try {
        process.env.GIT_DIR = path.join(missing.root, '.git');
        assert.equal(inspect(missing)?.nextGate, 'git-observation');
        // Git proof runs first. A clean retry must still expose the missing history.
        delete process.env.GIT_DIR;
        const absent = inspect(missing);
        assert.equal(absent?.decision, 'operator', absent?.reason);
        assert.match(absent.commands[0].command, /task-reset --task-id "T-PARENT-1-1"/u);
        const missingProof = parentState.inspectParentCompletion(missing.root, PARENT_ID)!;
        process.env.GIT_DIR = path.join(fixture.root, '.git');
        const retry = inspect(fixture);
        assert.equal(retry?.nextGate, 'git-observation', retry?.reason);
        const rejected = parentState.inspectParentCompletion(fixture.root, PARENT_ID)!;
        assert.equal(rejected.violations.length, 1);
        // The native inspector stops at the first error. Exercise the route's
        // multi-violation contract with the two real diagnostics in both orders.
        const violations = [...rejected.violations, ...missingProof.violations];
        assert.equal(violations.length, 2);
        for (const reasons of [violations, violations.slice().reverse()]) {
            const inspection = t.mock.method(parentState, 'inspectParentCompletion', () => ({ ...rejected, violations: reasons }));
            const mixed = inspect(fixture);
            inspection.mock.restore();
            assert.equal(mixed?.decision, 'operator', mixed?.reason);
            assert.equal(mixed.nextGate, null);
            assert.deepEqual(mixed.commands, []);
            assert.equal(mixed.reason, reasons.join(' '));
        }
    } finally {
        if (previous === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = previous;
    }
});

test('parent acceptance waits for a known peer and resumes after its commit', async () => {
    const { root } = await parentFixture({ origin: 'manual', enabled: true });
    registerParentCompletionContract(root, PARENT_ID);
    const next = () => resolveNextStep({ repoRoot: root, taskId: PARENT_ID });
    const clean = next();
    assert.equal(clean.next_gate, 'next-step-effect', clean.reason);
    const file = startProjectPeer(root);
    const git = (...args: string[]) => {
        const result = runGitFixtureCommand(root, args);
        assert.equal(result.status, 0, result.stderr);
    };
    git('add', '--', file);
    const wait = next();
    assert.equal(wait.next_gate, 'await-project-workspace', wait.reason);
    assert.deepEqual(wait.commands, []);
    assert.match(wait.reason, /T-820.*separate\.ts/u);
    assert.match(wait.reason, /DONE task.*commit the accepted files/u);
    fs.writeFileSync(path.join(root, 'unknown.txt'), 'unknown');
    assert.notEqual(next().next_gate, 'await-project-workspace');
    fs.unlinkSync(path.join(root, 'unknown.txt'));
    git('update-index', '--assume-unchanged', '--', '.gitignore');
    assert.notEqual(next().next_gate, 'await-project-workspace');
    git('update-index', '--no-assume-unchanged', '--', '.gitignore');
    git('commit', '-m', 'Finish separate change');
    const resumed = next();
    assert.equal(resumed.next_gate, clean.next_gate, resumed.reason);
    assert.match(resumed.reason, /Complete source-qualified parent/u);
    assert.ok(resumed.commands.length > 0);
});

test('parent acceptance with dirty source and no unstarted child requires an operator decision', async () => {
    const fixture = await parentFixture({ origin: 'manual', enabled: true });
    registerParentCompletionContract(fixture.root, PARENT_ID);
    fs.writeFileSync(path.join(fixture.root, 'unrelated.txt'), 'Preserve unrelated work.\n');
    const queue = readParentQueue(fixture.root);
    const route = resolveParentAuditNavigation({ repoRoot: fixture.root, taskId: PARENT_ID, taskEntry: queue.entries.get(PARENT_ID)!,
        taskEntries: queue.entries, cliPrefix: 'node bin/garda.js', eventsRoot: fixture.bundle + '/runtime/task-events' });
    assert.equal(route?.status, 'BLOCKED');
    assert.match(route?.reason ?? '', /Parent acceptance requires clean Git source/u);
    assert.equal(route?.decision, 'operator');
    assert.deepEqual(route?.commands, []);
});

for (const change of ['title', 'profile', 'child graph'] as const) {
    test(`last child finalization checks the frozen parent after a ${change} edit`, async (t) => {
        const fixture = await parentFixture({ pendingLastChild: true });
        const contract = registerParentCompletionContract(fixture.root, PARENT_ID);
        const finalChild = `${PARENT_ID}-2`;
        const file = path.join(fixture.root, 'TASK.md');
        let queue = fs.readFileSync(file, 'utf8');
        if (change === 'title') {
            queue = queue.replace(contract.title, 'Abschluss der übergeordneten Aufgabe');
        } else if (change === 'profile') {
            queue = queue.replace('| balanced | Decomposition source:', '| strict | Decomposition source:');
        } else {
            // Swap a linked child for another DONE row while keeping the final child and the graph size.
            const replacement = `${PARENT_ID}-3`;
            queue = queue.replace(`child tasks: ${PARENT_ID}-1,`, `child tasks: ${replacement},`)
                + `| ${replacement} | DONE | P0 | test | Replacement | local | 2026-10-21 | balanced | Unrelated. |\n`;
        }
        fs.writeFileSync(file, queue);
        assert.match(readParentQueue(fixture.root).entries.get(finalChild)!.status!, /IN_REVIEW/u);

        const preflightPath = path.join(fixture.reviews, finalChild + '-preflight.json');
        const completionEventDetails = { status: 'PASSED', outcome: 'PASS', preflight_path: preflightPath,
            timeline_path: path.join(fixture.bundle, 'runtime/task-events', finalChild + '.jsonl'), violations: [] };
        // The finalization retry has a completion pass and accepted SOURCE, with the DONE row still pending.
        appendMandatoryTaskEvent(fixture.bundle, finalChild, 'COMPLETION_GATE_PASSED', 'PASS', 'Final child completion passed.', completionEventDetails);
        await publishChild(fixture.root, finalChild, 'second.ts', 'export const second = 2;\n');

        // Isolate the ordinary leaf report while exercising queue publication and parent qualification.
        t.mock.method(taskAudit, 'buildTaskAuditSummary', () => ({ status: 'PASS', final_closeout: {
            status: 'READY', artifact_state: 'MATERIALIZED', artifact_paths: {}
        } }));
        t.mock.method(closeoutSync, 'synchronizeFinalCloseoutArtifacts', () => undefined);
        const completion = reconcileSuccessfulCompletionFinalizationAsync({
            repoRoot: fixture.root, taskId: finalChild, preflightPath, completionEventDetails
        });
        if (change === 'title') {
            assert.deepEqual((await completion).decomposed_parent_status_sync.updated_task_ids, [PARENT_ID]);
            const entries = readParentQueue(fixture.root).entries;
            assert.match(entries.get(finalChild)!.status!, /DONE/u);
            assert.match(entries.get(PARENT_ID)!.status!, /DONE/u);
            assert.equal(readParentCompletionContract(fixture.root, PARENT_ID)!.title, contract.title);
            assert.equal(readNativeDecomposedParentFacts(fixture.root, PARENT_ID)!.facts.childGraphComplete, true);
        } else {
            await assert.rejects(completion, /Frozen parent identity or original child graph changed/u);
            assert.equal(fs.readFileSync(file, 'utf8'), queue);
        }
        assert.equal(readParentEvents(fixture.root, PARENT_ID).some(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'),
            change === 'title');
    });
}

test('accepted parent publication refuses an obstructed task-queue lock without throwing or publishing DONE', async () => {
    const fixture = await parentFixture({ origin: 'manual', enabled: true });
    registerParentCompletionContract(fixture.root, PARENT_ID);
    const queue = readParentQueue(fixture.root), planner = createNextStepEffectPlanner();
    const options = { repoRoot: fixture.root, taskId: PARENT_ID, taskEntry: queue.entries.get(PARENT_ID)!,
        taskEntries: queue.entries, cliPrefix: 'node bin/garda.js', eventsRoot: fixture.bundle + '/runtime/task-events' };
    resolveParentAuditNavigation({ ...options, effects: planner });
    const plan = planner.pendingPlan()!;
    const lock = resolveTaskQueueTransactionLockPath(path.join(fixture.root, 'TASK.md'));
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, 'A real obstructed filesystem lock entry.');
    const before = fs.readFileSync(path.join(fixture.root, 'TASK.md'));
    const effects = createNextStepEffectExecutor(plan);
    const refused = resolveParentAuditNavigation({ ...options, effects });
    assertNextStepEffectExecutionComplete(effects, plan);
    assert.equal(refused!.status, 'BLOCKED');
    assert.equal(refused!.nextGate, 'task-status-sync');
    assert.notEqual(refused!.decision, 'operator', 'The agent releases TASK.md and next-step repeats the write.');
    assert.match(refused!.reason, /status publication failed.*task-queue lock.*rerun next-step/iu);
    assert.deepEqual(fs.readFileSync(path.join(fixture.root, 'TASK.md')), before);
    assert.equal(readParentEvents(fixture.root, PARENT_ID).some(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'), false);
});

test('runtime grouping with audit enabled routes directly to one aggregate review', async () => {
    const fixture = await parentFixture({ enabled: true }); registerParentCompletionContract(fixture.root, PARENT_ID);
    const queue = readParentQueue(fixture.root);
    const route = resolveParentAuditNavigation({ repoRoot: fixture.root, taskId: PARENT_ID, taskEntry: queue.entries.get(PARENT_ID)!,
        taskEntries: queue.entries, cliPrefix: 'node bin/garda.js', eventsRoot: fixture.bundle + '/runtime/task-events' });
    assert.equal(route!.nextGate, 'parent-audit');
    assert.match(route!.commands[0].command, /--phase prepare/u);
    assert.doesNotMatch(route!.commands[0].command, /unrelated-previous-task/u);
});

test('parent with a child marked DONE without native history names an operator-approved child reopen', async () => {
    const fixture = await parentFixture({ origin: 'manual', children: false });
    registerParentCompletionContract(fixture.root, PARENT_ID);
    const queue = readParentQueue(fixture.root);
    const resolve = () => resolveParentAuditNavigation({ repoRoot: fixture.root, taskId: PARENT_ID,
        taskEntry: queue.entries.get(PARENT_ID)!, taskEntries: queue.entries, cliPrefix: 'node bin/garda.js',
        eventsRoot: fixture.bundle + '/runtime/task-events' });
    const clean = resolve();
    fs.appendFileSync(path.join(fixture.root, 'first.ts'), '// preserve dirty source\n');
    const dirty = resolve();
    for (const route of [clean, dirty]) {
        assert.equal(route?.status, 'BLOCKED');
        assert.equal(route?.decision, 'operator');
        assert.match(route!.commands[0].command, /task-reset --task-id "T-PARENT-1-1" --reopen --one-action --confirm --operator-confirmed yes/u);
    }
    assert.deepEqual(readParentQueue(fixture.root).bytes, queue.bytes);
    assert.match(fs.readFileSync(path.join(fixture.root, 'first.ts'), 'utf8'), /preserve dirty source/u);
});

test('automatic parent with a failed frozen validation names the retained output and the exact rerun', async () => {
    const fixture = await parentFixture({ originalCommand: 'node parent-check.cjs', declaredReport: 'stale' });
    registerParentCompletionContract(fixture.root, PARENT_ID);
    const proof = await runParentValidation(fixture.root, PARENT_ID, 0);
    assert.equal(proof.status, 'FAILED');
    const queue = readParentQueue(fixture.root);
    const route = resolveParentAuditNavigation({ repoRoot: fixture.root, taskId: PARENT_ID, taskEntry: queue.entries.get(PARENT_ID)!,
        taskEntries: queue.entries, cliPrefix: 'node bin/garda.js', eventsRoot: fixture.bundle + '/runtime/task-events' });
    assert.equal(route?.status, 'BLOCKED');
    assert.equal(route?.decision, 'operator');
    assert.ok(route?.reason.includes(path.relative(fixture.root, proof.output_path!)));
    assert.equal(route?.commands[0].command, 'node bin/garda.js gate parent-audit --task-id "T-PARENT-1" --phase validate --command-index 0 --repo-root "."');
    assert.deepEqual(readParentQueue(fixture.root).bytes, queue.bytes);
});
