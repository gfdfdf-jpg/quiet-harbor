import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { withInvocationReadObservation } from '../../../../src/core/invocation-read-observation';
import { inspectTaskEventFile, withTaskTimelineReadSnapshot } from '../../../../src/gate-runtime/task-events';

import {
    readTaskTimelineIntegrityRoute,
    resolveNextStepStartupRoute,
    type NextStepStartupRouteOptions
} from '../../../../src/gates/next-step/next-step-startup-routing';

test('timeline integrity routing reuses the inspected snapshot without file probes or subprocesses', t => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-integrity-route-'));
    const eventsRoot = path.join(repoRoot, 'custom', 'task events');
    const reviewsRoot = path.join(repoRoot, 'custom', 'reviews');
    fs.mkdirSync(eventsRoot, { recursive: true });
    const timeline = path.join(eventsRoot, 'T-SNAPSHOT.jsonl');
    fs.writeFileSync(timeline, '{broken\n');
    try {
        withInvocationReadObservation(() => withTaskTimelineReadSnapshot(eventsRoot, 'T-SNAPSHOT', () => {
            assert.equal(inspectTaskEventFile(timeline, 'T-SNAPSHOT').status, 'FAILED');
            const nativeFs = require('node:fs') as typeof import('node:fs');
            const childProcess = require('node:child_process') as typeof import('node:child_process');
            const mocks = [
                ...(['existsSync', 'statSync', 'lstatSync', 'realpathSync', 'openSync', 'readSync', 'readFileSync'] as const)
                    .map(method => t.mock.method(nativeFs, method, () => { throw new Error('Unexpected file probe: ' + method); })),
                ...(['execSync', 'execFileSync', 'spawnSync'] as const)
                    .map(method => t.mock.method(childProcess, method, () => { throw new Error('Unexpected subprocess: ' + method); }))
            ];
            try {
                const route = readTaskTimelineIntegrityRoute({
                    repoRoot, eventsRoot, reviewsRoot, taskEventsPath: timeline, taskId: 'T-SNAPSHOT', cliPrefix: 'garda'
                });
                assert.ok(route);
                assert.equal(route.nextGate, 'task-reset');
                assert.match(route.reason, /repair rebuild-indexes --confirm --target-root "\."/u);
                assert.equal(route.commands[0].command, 'garda gate task-reset --task-id "T-SNAPSHOT" --reopen --dry-run '
                    + '--events-root "custom/task events" --reviews-root "custom/reviews" --repo-root "."');
                for (const mock of mocks) assert.equal(mock.mock.callCount(), 0);
            } finally { for (const mock of mocks) mock.mock.restore(); }
        }));
    } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
});

function baseOptions(overrides?: Partial<NextStepStartupRouteOptions>): NextStepStartupRouteOptions {
    return {
        enterTaskModePassed: true,
        defaultExecutionProvider: 'Codex',
        enterTaskModeCommand: 'node bin/garda.js gate enter-task-mode --task-id "T-1"',
        startupCycleReadiness: {
            ready: true,
            nextGate: 'none',
            title: 'ready',
            reason: 'ready'
        },
        loadRulePackPassed: true,
        rulePackStage: 'TASK_ENTRY',
        preflightExists: false,
        taskEntryRulePackCommand: 'node bin/garda.js gate load-rule-pack --task-id "T-1"',
        handshakeDiagnosticsPassed: true,
        handshakeDiagnosticsCommand: 'node bin/garda.js gate handshake-diagnostics --task-id "T-1"',
        shellSmokePreflightPassed: true,
        shellSmokePreflightCommand: 'node bin/garda.js gate shell-smoke-preflight --task-id "T-1"',
        ...overrides
    };
}

test('resolveNextStepStartupRoute routes missing task mode before startup diagnostics', () => {
    const route = resolveNextStepStartupRoute(baseOptions({
        enterTaskModePassed: false,
        startupCycleReadiness: {
            ready: false,
            nextGate: 'load-rule-pack',
            title: 'Load rules',
            reason: 'rules missing'
        }
    }));

    assert.ok(route);
    assert.equal(route.status, 'BLOCKED');
    assert.equal(route.nextGate, 'enter-task-mode');
    assert.equal(route.commands[0].label, 'Enter task mode');
    assert.equal(route.commands[0].command, 'node bin/garda.js gate enter-task-mode --task-id "T-1"');
});

test('resolveNextStepStartupRoute delegates current startup cycle gate commands', () => {
    const route = resolveNextStepStartupRoute(baseOptions({
        startupCycleReadiness: {
            ready: false,
            nextGate: 'handshake-diagnostics',
            title: 'Run handshake diagnostics for the current task-mode cycle.',
            reason: 'handshake missing'
        }
    }));

    assert.ok(route);
    assert.equal(route.nextGate, 'handshake-diagnostics');
    assert.equal(route.title, 'Run handshake diagnostics for the current task-mode cycle.');
    assert.match(route.reason, /--can-launch-subagents yes only if this session can launch a fresh isolated reviewer/u);
    assert.match(route.reason, /coordinator on the same provider.*handshake missing$/u);
    assert.equal(route.commands[0].label, 'Run handshake diagnostics');
    assert.equal(route.commands[0].command, 'node bin/garda.js gate handshake-diagnostics --task-id "T-1"');
});

test('resolveNextStepStartupRoute preserves legacy task-entry fallbacks after startup readiness', () => {
    const route = resolveNextStepStartupRoute(baseOptions({
        loadRulePackPassed: false
    }));

    assert.ok(route);
    assert.equal(route.nextGate, 'load-rule-pack');
    assert.equal(route.title, 'Record TASK_ENTRY rule files.');
    assert.equal(route.reason, 'Task execution must record the loaded core workflow rule pack before preflight.');
    assert.equal(route.commands[0].label, 'Load TASK_ENTRY rules');
});

test('resolveNextStepStartupRoute asks the operator about a changed review policy instead of reloading rules', () => {
    const refusal = 'Task profile policy inputs changed after preflight (review lane policy). '
        + 'The task keeps the review policy frozen at task-mode entry.';
    // The failed POST_PREFLIGHT load also leaves the rule-pack gate unpassed.
    const refused = { loadRulePackPassed: false, rulePackStage: 'POST_PREFLIGHT', preflightExists: true };
    const command = 'node bin/garda.js gate enter-task-mode --task-id "T-1" --adopt-changed-review-policy "<digest>" '
        + '--operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>" --repo-root "."';
    const route = resolveNextStepStartupRoute(baseOptions({
        ...refused,
        profilePolicyAdoption: { reason: refusal, changes: ['code: true -> "auto"'], unadoptableChanges: [], command }
    }));

    assert.ok(route);
    assert.equal(route.nextGate, 'enter-task-mode');
    assert.ok(route.reason.startsWith(refusal));
    assert.match(route.reason, /Proposed review policy changes include code: true -> "auto"\. [\s\S]*Revert the change[\s\S]*digest/u);
    assert.equal(route.commands[0].command, command);

    // Workflow-config changes still offer the reset preview instead of adoption.
    const unadoptable = resolveNextStepStartupRoute(baseOptions({
        ...refused,
        profilePolicyAdoption: { reason: refusal, changes: [], unadoptableChanges: ['config_hashes.workflow_config'], command }
    }));
    assert.equal(unadoptable?.nextGate, 'enter-task-mode');
    assert.match(unadoptable?.reason ?? '', /also alters config_hashes\.workflow_config[\s\S]*reset the task/u);
    assert.deepEqual(unadoptable?.commands, []);
    // With the reset preview available, the operator handoff names it as its executable command.
    const reset = 'garda gate task-reset --task-id "T-1" --reopen --dry-run --repo-root "."';
    const unadoptableWithReset = resolveNextStepStartupRoute(baseOptions({
        ...refused, taskResetPreviewCommand: reset,
        profilePolicyAdoption: { reason: refusal, changes: [], unadoptableChanges: ['config_hashes.workflow_config'], command }
    }));
    assert.equal(unadoptableWithReset?.nextGate, 'enter-task-mode');
    assert.deepEqual(unadoptableWithReset?.commands.map(entry => entry.command), [reset]);

    // Without a current drift (for example after a revert) the ordinary rule reload resumes.
    assert.equal(resolveNextStepStartupRoute(baseOptions({ ...refused, profilePolicyAdoption: null }))?.nextGate, 'load-rule-pack');
});

const UNFINISHED_OVERLAP = { note: () => 'Unfinished tasks in this worktree: T-2.', conflict: true, route: () => ({
    status: 'BLOCKED' as const, nextGate: 'enter-task-mode', title: 'Continue with T-2 first: both tasks need the same files.',
    reason: 'T-2 holds src/a.ts', commands: [{ label: 'Continue with T-2', command: 'node bin/garda.js next-step "T-2" --repo-root "."' }]
}) };

test('startup finishes an authenticated pending review before policy adoption, but never before task-mode recovery', () => {
    const pending = { status: 'BLOCKED' as const, nextGate: 'complete-reviewer-launch', title: 'Finish review',
        reason: 'Frozen context is current', commands: [{ label: 'Finish review', command: 'complete' }] };
    const adoption = { reason: 'policy changed', changes: ['code: true -> auto'], unadoptableChanges: [], command: 'adopt' };
    assert.deepEqual(resolveNextStepStartupRoute(baseOptions({ profilePolicyAdoption: adoption,
        pendingPolicyReview: () => pending })), pending);
    assert.equal(resolveNextStepStartupRoute(baseOptions({ profilePolicyAdoption: adoption,
        pendingPolicyReview: () => null }))?.nextGate, 'enter-task-mode');
    assert.equal(resolveNextStepStartupRoute(baseOptions({ enterTaskModePassed: false,
        profilePolicyAdoption: adoption, pendingPolicyReview: () => pending }))?.nextGate, 'enter-task-mode');
    assert.equal(resolveNextStepStartupRoute(baseOptions({ unfinishedTasks: UNFINISHED_OVERLAP,
        profilePolicyAdoption: adoption, pendingPolicyReview: () => pending }))?.nextGate, 'enter-task-mode');
});

test('resolveNextStepStartupRoute returns null after startup gates are satisfied', () => {
    assert.equal(resolveNextStepStartupRoute(baseOptions()), null);
});

test('the protected plan is read once and is the one the unfinished-task route builds its commands from', () => {
    let reads = 0;
    const plan = { protectedFiles: ['AGENTS.md'], workflowConfigFiles: [], command: 'enter', scopeSource: 'task_plan',
        buildEntryCommand: () => 'share' };
    const route = resolveNextStepStartupRoute(baseOptions({
        enterTaskModePassed: false,
        freshEntryProtectedPlan: () => { reads += 1; return plan as never; },
        unfinishedTasks: { ...UNFINISHED_OVERLAP, route: given => ({ ...UNFINISHED_OVERLAP.route(),
            commands: [{ label: 'Share', command: given!.buildEntryCommand!(['T-2']) }] }) }
    }));
    assert.equal(route?.commands[0].command, 'share');
    assert.equal(reads, 1);
});

test('beside an unfinished task with separate files only the protected scope still asks the operator', () => {
    const protectedCommand = 'node bin/garda.js gate enter-task-mode --task-id "T-1"'
        + ' --planned-changed-file "src/gates/review/example.ts" --orchestrator-work --operator-confirmed "<operator-answer>"';
    let reads = 0;
    const plan = { protectedFiles: ['src/gates/review/example.ts'], workflowConfigFiles: [], command: protectedCommand,
        scopeSource: 'the authenticated review follow-up scope' };
    const separate = resolveNextStepStartupRoute(baseOptions({ enterTaskModePassed: false,
        unfinishedTasks: { note: () => 'Unfinished tasks in this worktree: T-2.', conflict: false, route: () => null },
        freshEntryProtectedPlan: () => { reads += 1; return plan; } }));
    assert.equal(separate?.nextGate, 'enter-task-mode');
    assert.equal(separate?.title, 'Enter task mode for protected orchestrator work after operator confirmation.');
    assert.equal(separate?.commands[0].command, protectedCommand, 'The first entry already declares --orchestrator-work.');
    assert.match(separate?.reason ?? '', /Unfinished tasks in this worktree: T-2\. The authenticated review follow-up scope includes protected orchestrator files: src\/gates\/review\/example\.ts\./u);
    assert.equal(reads, 1, 'The protected scope is read once.');
    assert.equal(resolveNextStepStartupRoute(baseOptions({ enterTaskModePassed: false, unfinishedTasks: UNFINISHED_OVERLAP,
        freshEntryProtectedPlan: () => plan }))?.title, 'Continue with T-2 first: both tasks need the same files.');

    const guarded = resolveNextStepStartupRoute(baseOptions({ enterTaskModePassed: false, unfinishedTasks: UNFINISHED_OVERLAP,
        freshEntryProtectedPlan: () => ({ ...plan, command: 'node bin/garda.js doctor --target-root "."',
            selfGuardGuidance: 'Ask the operator to run Garda maintenance.' }) }));
    assert.equal(guarded?.nextGate, 'operator-maintenance', 'An installed project reaches operator maintenance before the overlap prompt.');
    assert.doesNotMatch(guarded?.commands[0].command ?? '', /enter-task-mode/u);
});
