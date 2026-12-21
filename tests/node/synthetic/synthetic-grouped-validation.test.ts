import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { compareWalk, createWalkTemplate, walkTask, type WalkScenario } from './engine/navigator-walk';
import { removeWalkDirectory } from './engine/walk-checkpoint';
import { legacySourceRoute } from './engine/walk-legacy-task-contract';
import { STACK_MANIFESTS, stackInvocations, stackSelectedCases } from './engine/walk-stack-fixtures';
import { stackScenario } from './engine/walk-stack-scenarios';
import { runEnterTaskModeCommand } from '../../../src/cli/commands/gate-flows/task-mode/task-mode-flow';
import { appendTaskEvent } from '../../../src/gate-runtime/task-events';
import { resolveNextStep } from '../../../src/gates/next-step/next-step';
import { isNextStepSafeExitCommand } from '../../../src/gates/next-step/next-step-progress-invariant';

test('coverage-checklist-before-focused-run: an early checklist routes to the current project check', { timeout: 7_200_000 }, async () => {
    const base = stackScenario(STACK_MANIFESTS.find(item => item.id === 'node')!, 8, 'generic');
    assert.equal(base.id, 'stack-node-a8-generic');
    const executeRoute = legacySourceRoute('src/gates/next-step/next-step-validation-routes.ts', 'Execute the current project check.');
    let earlyIndex = -1;
    const scenario: WalkScenario = { ...base, id: 'coverage-checklist-before-focused-run',
        get testSelectionCommand() { return base.testSelectionCommand; },
        expectedRoutes: [executeRoute],
        disturbanceReason: 'The agent records the completed checklist before the offered focused run.',
        act: async (root, gate, steps, run) => {
            if (earlyIndex >= 0 || gate !== 'run-intermediate-command'
                || !/no focused run bound to the current preflight/u.test(steps.at(-1)?.reason ?? '')) return await base.act!(root, gate, steps, run);
            earlyIndex = steps.at(-1)!.index;
            await run(['quality-checklist', '--task-id', 'T-WALK',
                '--preflight-path', 'garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json',
                '--answers-path', 'garda-agent-orchestrator/runtime/tmp/T-WALK-quality-checklist-answers.json', '--repo-root', '.']);
            return true;
        } };
    const template = await createWalkTemplate(path.resolve('.'), scenario.fixture);
    try {
        const result = await walkTask(template, scenario);
        assert.equal(result.outcome, 'done', result.detail);
        assert.ok(earlyIndex >= 0, 'The checklist was recorded before the focused run');
        const next = result.steps.find(step => step.index > earlyIndex);
        const observed = next?.effectResult ?? next;
        assert.equal(observed?.gate, 'run-intermediate-command', result.steps.map(step => step.gate).join(' > '));
        assert.ok(observed?.routes?.includes(executeRoute), 'The next decision is the current project check: ' + observed?.routes?.join(', '));
        assert.deepEqual(compareWalk(scenario, result), []);
    } finally { removeWalkDirectory(template); }
});

test('declared baseline selects task tests before validation even with a before-completion checkpoint', async () => {
    const scenario: WalkScenario = {
        id: 'coverage-baseline-check-before-reviews',
        fullSuitePlacement: 'before_completion',
        edits: [
            { path: 'src/app.ts', append: '// Product change.\n' },
            { path: 'tests/app.test.ts', append: '// Task regression.\n' }
        ],
        expectedReviews: { code: 1, test: 1 },
        expectedModes: ['code:FULL', 'test:FULL'],
        configure(root) {
            const file = path.join(root, 'garda-agent-orchestrator/live/config/workflow-config.json');
            const config = JSON.parse(fs.readFileSync(file, 'utf8'));
            config.baseline_checks = { commands: ['node scripts/build-check.cjs'] };
            fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
        }
    };
    const template = await createWalkTemplate(path.resolve('.'));
    try {
        const result = await walkTask(template, scenario);
        const gates = result.steps.map(step => step.gate);
        const selection = gates.indexOf('task-test-selection');
        const validation = gates.indexOf('full-suite-validation');
        assert.ok(selection >= 0 && selection < validation && validation < gates.indexOf('build-review-context'), gates.join(' > '));
        assert.equal(result.steps[validation].exitCode, 0);
        assert.deepEqual(compareWalk(scenario, result), []);
        assert.equal(result.outcome, 'done', result.detail);
    } finally { removeWalkDirectory(template); }
});

test('one focused gate for Maven and TypeScript reaches DONE without chaining', { timeout: 7_200_000 }, async () => {
    const manifest = STACK_MANIFESTS.find(item => item.id === 'polyglot-maven-ts')!;
    const runs = stackInvocations(manifest, 3);
    assert.equal(runs.length, 2);
    const scenario = stackScenario(manifest, 3, 'generic', false, runs);
    // Exercise the trust-boundary checklist that requires focused case evidence in the field workflow.
    scenario.edits.push({ path: 'src/security/checkout.ts', append: 'export const checkoutScope = "partner";\n' });
    const template = await createWalkTemplate(path.resolve('.'), scenario.fixture);
    try {
        const result = await walkTask(template, { ...scenario, act: async (root, gate, steps, run) => {
            if (gate !== 'run-intermediate-command' && gate !== 'project-validation-evidence')
                return await scenario.act!(root, gate, steps, run);
            await run(['run-intermediate-command', '--task-id', 'T-WALK',
                ...runs.flatMap(item => ['--group', JSON.stringify({
                    command: item.command, selected_cases: stackSelectedCases(item) })]),
                '--preflight-path', 'garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json', '--repo-root', '.']);
            return true;
        } });
        assert.equal(result.outcome, 'done', result.detail);
        const focused = result.steps.flatMap(step => step.preparation ?? []).filter(item => item.command.includes('--group'));
        assert.equal(focused.length, 1, result.steps.map(step => step.gate).join(' > '));
        assert.doesNotMatch(focused[0].command, /&&/u);
        assert.equal(focused[0].output.match(/INTERMEDIATE_COMMAND_PASSED/gu)?.length, 2);
    } finally { removeWalkDirectory(template); }
});

const groupedParentId = 'T-WALK';
const groupedChildId = groupedParentId + '-F1';
const groupedRuntime = 'garda-agent-orchestrator/runtime';
const groupedReviewTypes = ['code', 'api', 'security', 'infra', 'test'];

function groupedArtifactHash(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}

function seedGroupedEntryFixture(root: string, placement: 'normal' | 'outside' | 'linked' = 'normal') {
    const bundleRoot = path.join(root, 'garda-agent-orchestrator');
    const queuePath = path.join(root, 'TASK.md');
    const reviewsRoot = path.join(root, groupedRuntime, 'reviews');
    fs.mkdirSync(reviewsRoot, { recursive: true });
    const files = groupedReviewTypes.map(reviewType => {
        const source = JSON.stringify({ fixture_lane: reviewType }) + '\n';
        const filename = groupedParentId + '-' + reviewType + '-findings-follow-ups.json';
        const runtimeReviews = groupedRuntime + '/reviews';
        const firstLane = reviewType === groupedReviewTypes[0];
        let directory = runtimeReviews;
        if (firstLane && placement === 'outside') directory = groupedRuntime;
        if (firstLane && placement === 'linked') {
            directory += '/linked-fixture-lane';
            const sibling = path.join(root, groupedRuntime, 'fixture-lane-target');
            fs.mkdirSync(sibling);
            fs.writeFileSync(path.join(sibling, filename), source);
            fs.symlinkSync(sibling, path.join(root, directory), process.platform === 'win32' ? 'junction' : 'dir');
        } else {
            fs.writeFileSync(path.join(root, directory, filename), source);
        }
        const artifactPath = directory + '/' + filename;
        return { source, lane: { review_type: reviewType, artifact_path: artifactPath,
            artifact_sha256: groupedArtifactHash(source), receipt_sha256: groupedArtifactHash(reviewType + ':receipt'),
            retained_reviews: [], item_count: 1, item_fingerprints_sha256: groupedArtifactHash(reviewType + ':items'),
            source_binding_sha256: groupedArtifactHash(reviewType + ':sources') } };
    });
    const publication = { child_task_id: groupedChildId, group_fingerprint: groupedArtifactHash('fixture group'),
        snapshot_hash: groupedArtifactHash('fixture snapshot'), cycle_id: groupedArtifactHash('fixture cycle'),
        lanes: files.map(({ lane }) => lane) };
    const completed = appendTaskEvent(bundleRoot, groupedParentId, 'COMPLETION_GATE_PASSED', 'PASS',
        'Synthetic parent completion evidence.', { grouped_follow_up_closeout: true }, { passThru: true });
    const completionHash = completed?.integrity?.event_sha256;
    assert.ok(completionHash);
    appendTaskEvent(bundleRoot, groupedParentId, 'REVIEW_FOLLOW_UP_PUBLICATION_AUTHORIZED', 'PASS',
        'Synthetic parent publication authorization.', {
            task_id: groupedParentId, completion_event_sha256: completionHash, queue_status_before: 'IN_REVIEW'
        });
    appendTaskEvent(bundleRoot, groupedParentId, 'REVIEW_FOLLOW_UP_CHILD_PUBLISHED', 'PASS',
        'Synthetic grouped follow-up publication.', {
            task_id: groupedParentId, child_task_id: groupedChildId, completion_event_sha256: completionHash,
            publication, publication_sha256: groupedArtifactHash(JSON.stringify(publication, null, 2) + '\n')
        }, { actor: 'orchestrator' });
    const quote = String.fromCharCode(96);
    const notes = [
        'Child of ' + quote + groupedParentId + quote + '.',
        'review_follow_up_group_fingerprint=' + publication.group_fingerprint + '.',
        'review_follow_up_snapshot_sha256=' + publication.snapshot_hash + '.',
        'review_follow_up_cycle=' + publication.cycle_id + '.',
        ...publication.lanes.flatMap(lane => [
            'review_follow_up_lane_binding=' + [lane.review_type, lane.item_count, lane.item_fingerprints_sha256,
                lane.source_binding_sha256].join(':') + '.',
            'review_follow_up_lane_artifact=' + lane.review_type + ':' + quote + lane.artifact_path + quote + '.'
        ])
    ].join(' ');
    const queue = fs.readFileSync(queuePath, 'utf8').replace(/^\| T-WALK \|[^|]*\|/mu, '| T-WALK | DONE |');
    fs.writeFileSync(queuePath, queue.trimEnd() + '\n| ' + groupedChildId
        + ' | TODO | P1 | testing/synthetic-walk | Apply grouped review findings | fixture | 2026-10-30 | balanced | '
        + notes + ' |\n');
    return files;
}

function startGroupedFixture(root: string, taskId = groupedChildId) {
    return runEnterTaskModeCommand({
        repoRoot: root, taskId, taskSummary: 'Apply grouped review findings',
        provider: 'Codex', requestedDepth: 2, emitMetrics: false
    });
}

function groupedChildEntrySnapshot(root: string, taskId: string): Array<Buffer | null> {
    return [
        path.join(root, 'TASK.md'),
        path.join(root, groupedRuntime, 'task-events', taskId + '.jsonl'),
        path.join(root, groupedRuntime, 'reviews', taskId + '-task-mode.json')
    ].map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
}

function groupedEntryRefusalDiagnostics(root: string, taskId = groupedChildId, useNavigator = true): string[] {
    const before = groupedChildEntrySnapshot(root, taskId);
    const diagnostics: string[] = [];
    if (useNavigator) {
        const route = resolveNextStep({ repoRoot: root, taskId });
        assert.equal(route.status, 'BLOCKED', route.reason);
        assert.equal(route.next_gate, 'follow-up-scope-evidence');
        const [preview] = route.commands;
        assert.equal(route.commands.length, 1, route.reason);
        assert.ok(preview && isNextStepSafeExitCommand(preview), route.reason);
        assert.ok(preview.command.endsWith(` gate task-reset --task-id "${taskId}" --reopen --dry-run --repo-root "."`), preview.command);
        diagnostics.push(route.reason);
    }
    const result = startGroupedFixture(root, taskId);
    const direct = result.outputLines.join('\n');
    assert.notEqual(result.exitCode, 0, direct);
    diagnostics.push(direct);
    assert.deepEqual(groupedChildEntrySnapshot(root, taskId), before);
    return diagnostics;
}

test('grouped child entry reports missing or changed lanes without consuming an attempt and starts after restoration', async () => {
    const root = await createWalkTemplate(path.resolve('.'));
    try {
        const files = seedGroupedEntryFixture(root);
        const queue = path.join(root, 'TASK.md');
        const timeline = path.join(root, groupedRuntime, 'task-events', groupedChildId + '.jsonl');
        const taskMode = path.join(root, groupedRuntime, 'reviews', groupedChildId + '-task-mode.json');
        const before = fs.readFileSync(queue);
        const assertRefusal = (expected: readonly { reviewType: string; kind: 'missing' | 'hash mismatch' }[]) => {
            for (const diagnostic of groupedEntryRefusalDiagnostics(root)) {
                assert.match(diagnostic, /Restore the original/i);
                for (const { reviewType, kind } of expected) {
                    const artifact = files.find(item => item.lane.review_type === reviewType)?.lane.artifact_path;
                    assert.ok(artifact && diagnostic.includes(reviewType + ': ' + kind + ' (' + artifact + ')'), diagnostic);
                }
                for (const { lane } of files.filter(item => !expected.some(value => value.reviewType === item.lane.review_type))) {
                    assert.ok(!diagnostic.includes(lane.artifact_path), diagnostic);
                }
            }

        };

        const first = files[0];
        fs.unlinkSync(path.join(root, first.lane.artifact_path));
        assertRefusal([{ reviewType: first.lane.review_type, kind: 'missing' }]);

        const beforeText = before.toString('utf8');
        assert.ok(beforeText.includes('| T-WALK-F1 | TODO |'));
        for (const status of ['BLOCKED', 'IN_PROGRESS', 'IN_REVIEW', 'DONE', 'SPLIT_REQUIRED', 'DECOMPOSED']) {
            fs.writeFileSync(queue, beforeText.replace('| T-WALK-F1 | TODO |', '| T-WALK-F1 | ' + status + ' |'));
            for (const diagnostic of groupedEntryRefusalDiagnostics(root)) {
                assert.match(diagnostic, /Restore the original/u);
                assert.ok(diagnostic.includes(first.lane.review_type + ': missing (' + first.lane.artifact_path + ')'), diagnostic);
            }
        }
        fs.writeFileSync(queue, before);

        for (const file of files.slice(1)) fs.unlinkSync(path.join(root, file.lane.artifact_path));
        assertRefusal(groupedReviewTypes.map(reviewType => ({ reviewType, kind: 'missing' })));

        for (const file of files) fs.writeFileSync(path.join(root, file.lane.artifact_path), file.source);
        fs.appendFileSync(path.join(root, first.lane.artifact_path), '\n');
        assertRefusal([{ reviewType: first.lane.review_type, kind: 'hash mismatch' }]);

        fs.writeFileSync(path.join(root, first.lane.artifact_path), first.source);
        assert.ok(beforeText.includes(first.lane.source_binding_sha256));
        fs.writeFileSync(queue, beforeText.replace(first.lane.source_binding_sha256, '0'.repeat(64)));
        for (const diagnostic of groupedEntryRefusalDiagnostics(root)) {
            assert.match(diagnostic, /Restore the original authenticated grouped follow-up publication evidence and TASK\.md bindings/u);
        }
        const noncanonicalId = groupedParentId + '-f1';
        fs.writeFileSync(queue, beforeText.replace('| T-WALK-F1 |', '| ' + noncanonicalId + ' |'));
        for (const diagnostic of groupedEntryRefusalDiagnostics(root, noncanonicalId)) {
            assert.match(diagnostic, /Restore the original authenticated grouped follow-up publication evidence and TASK\.md bindings/u);
        }
        fs.writeFileSync(queue, beforeText.replace(/^\| T-WALK-F1 \|[^\r\n]*(?:\r?\n|$)/mu, ''));
        for (const diagnostic of groupedEntryRefusalDiagnostics(root)) {
            assert.match(diagnostic, /Restore the original authenticated grouped follow-up publication evidence and TASK\.md bindings/u);
        }

        const parentTimeline = path.join(root, groupedRuntime, 'task-events', groupedParentId + '.jsonl');
        const parentTimelineBefore = fs.readFileSync(parentTimeline);
        const rowWithoutClaims = beforeText.replace(/(\| T-WALK-F1 \|(?:[^|\r\n]*\|){7})[^|\r\n]*\|/u,
            '$1 Waiting for report history. |');
        assert.notEqual(rowWithoutClaims, beforeText);
        assert.doesNotMatch(rowWithoutClaims, /review_follow_up_group_fingerprint/u);
        fs.writeFileSync(queue, rowWithoutClaims);
        fs.unlinkSync(parentTimeline);
        for (const diagnostic of groupedEntryRefusalDiagnostics(root)) {
            assert.ok(diagnostic.includes(groupedParentId + '.jsonl'));
            assert.ok(diagnostic.includes('Resetting the child cannot recover parent history'));
            assert.match(diagnostic, /Restore the original authenticated grouped follow-up publication evidence and TASK\.md bindings/u);
        }
        fs.writeFileSync(parentTimeline, parentTimelineBefore);
        fs.writeFileSync(queue, before);

        const ready = resolveNextStep({ repoRoot: root, taskId: groupedChildId });
        assert.equal(ready.next_gate, 'enter-task-mode', ready.reason);
        const started = startGroupedFixture(root);
        assert.equal(started.exitCode, 0, started.outputLines.join('\n'));
        assert.match(fs.readFileSync(queue, 'utf8'), /\| T-WALK-F1 \|[^|]*\bIN_PROGRESS\b/u);
        assert.match(fs.readFileSync(timeline, 'utf8'), /"event_type":"TASK_MODE_ENTERED"/u);
        assert.ok(fs.existsSync(taskMode));

        const admittedQueue = fs.readFileSync(queue, 'utf8');
        assert.match(admittedQueue, /^\| T-WALK-F1 \|[^|]*\bIN_PROGRESS\b[^|]*\|/mu);
        fs.unlinkSync(path.join(root, first.lane.artifact_path));
        const activeAttempt = groupedChildEntrySnapshot(root, groupedChildId);
        const continuation = resolveNextStep({ repoRoot: root, taskId: groupedChildId });
        assert.equal(continuation.next_gate, 'load-rule-pack', continuation.reason);
        assert.deepEqual(groupedChildEntrySnapshot(root, groupedChildId), activeAttempt);
        for (const diagnostic of groupedEntryRefusalDiagnostics(root, groupedChildId, false)) {
            assert.ok(diagnostic.includes(first.lane.review_type + ': missing (' + first.lane.artifact_path + ')'), diagnostic);
        }

        fs.writeFileSync(queue, admittedQueue.replace(/^\| T-WALK-F1 \|[^|]*\bIN_PROGRESS\b[^|]*\|/mu, '| T-WALK-F1 | BLOCKED |'));
        const retainedAttempt = groupedChildEntrySnapshot(root, groupedChildId);
        assert.ok(retainedAttempt[1] && retainedAttempt[2]);
        for (const diagnostic of groupedEntryRefusalDiagnostics(root)) {
            assert.ok(diagnostic.includes(first.lane.review_type + ': missing (' + first.lane.artifact_path + ')'), diagnostic);
        }
        assert.deepEqual(groupedChildEntrySnapshot(root, groupedChildId), retainedAttempt);
    } finally { removeWalkDirectory(root); }

    for (const [placement, reason] of [
        ['outside', 'path is outside the review evidence directory'],
        ['linked', 'unreadable or not a contained regular file']
    ] as const) {
        const fixture = await createWalkTemplate(path.resolve('.'));
        try {
            const [report] = seedGroupedEntryFixture(fixture, placement);
            const before = groupedChildEntrySnapshot(fixture, groupedChildId);
            for (const diagnostic of groupedEntryRefusalDiagnostics(fixture)) {
                assert.ok(diagnostic.includes(report.lane.review_type + ': ' + reason + ' (' + report.lane.artifact_path + ')'), diagnostic);
            }
            assert.deepEqual(groupedChildEntrySnapshot(fixture, groupedChildId), before);
        } finally { removeWalkDirectory(fixture); }
    }
});
