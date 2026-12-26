import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { resolveNextStep } from '../../../../src/gates/next-step';
import { readNextStepCommandExecution } from '../../../../src/gates/next-step/next-step-command-execution';
import type { NextStepResolutionContext } from '../../../../src/gates/next-step/next-step-resolution-context';
import { resolveUnfinishedTasksRoute } from '../../../../src/gates/next-step/next-step-unfinished-tasks';
import { writeProtectedControlPlaneManifest } from '../../../../src/gates/protected-control-plane/protected-control-plane';
import { getTaskModeEvidence } from '../../../../src/gates/task-mode/task-mode';
import { writeBalancedProfilesConfig } from '../../cli/commands/gate-test-seed-helpers';
import {
    completeStartup,
    createRepo,
    edit,
    enter,
    navigate,
    runPrinted,
    savePlan,
    timelinePath,
    writeQueue
} from '../workspace/unfinished-tasks-fixtures';

const confirmNow = (command: string) => command.replace('<ISO-8601 timestamp>', new Date().toISOString());

test('adopting a changed review policy beside another task names the planned files again, so entry accepts it as printed', async t => {
    const repoRoot = createRepo(t, ['src/owner.ts']);
    const profilesPath = writeBalancedProfilesConfig(repoRoot);
    enter(repoRoot, 'T-103', ['src/second.ts']);
    completeStartup(repoRoot, 'T-103');
    edit(repoRoot, 'src/second.ts', 'own work');
    const profiles = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
    profiles.built_in_profiles.balanced.review_finding_policy.findings.medium = 'create_follow_up';
    fs.writeFileSync(profilesPath, JSON.stringify(profiles));

    const offered = await navigate(repoRoot, 'T-103');
    const [{ command }] = offered.commands;
    assert.match(command, /--adopt-changed-review-policy "[a-f0-9]{64}"/u, offered.reason);
    assert.match(command, /--planned-changed-file "src\/second\.ts"/u);
    const adopted = await runPrinted(repoRoot, confirmNow(command));
    assert.equal(adopted.exitCode, 0, adopted.errors.join('\n'));
    assert.notEqual((await navigate(repoRoot, 'T-103')).next_gate, 'enter-task-mode');
});

test('a first entry that failed before the other task began is repeated with the files it now has to name', async t => {
    const repoRoot = createRepo(t, undefined);
    fs.rmSync(timelinePath(repoRoot, 'T-101'));
    fs.rmSync(path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-101-task-mode.json'));
    writeQueue(repoRoot, { 'T-101': 'TODO', 'T-103': 'TODO' });
    const commitRules = (content: string) => {
        fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), content);
        execFileSync('git', ['-C', repoRoot, 'add', '--', 'AGENTS.md', 'package.json']);
        execFileSync('git', ['-C', repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'rules']);
    };
    fs.writeFileSync(path.join(repoRoot, 'package.json'), '{ "name": "garda-agent-orchestrator" }\n');
    commitRules('# Rules\n');
    const manifestPath = writeProtectedControlPlaneManifest(repoRoot);
    // A source checkout has no self-guard, but its own manifest would accept the drift.
    fs.writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestPath, 'utf8')), is_source_checkout: false }));
    // Only committed drift stops an entry; a modified file would count as earlier work in the workspace.
    commitRules('# Changed rules\n');
    const failed = await runPrinted(repoRoot, 'gate enter-task-mode --task-id "T-103" --entry-mode "EXPLICIT_TASK_EXECUTION" '
        + '--requested-depth "2" --task-summary "Change the T-103 source file" --provider "Codex" --repo-root "."');
    assert.notEqual(failed.exitCode, 0);
    commitRules('# Rules\n');
    enter(repoRoot, 'T-101', ['src/owner.ts']);
    writeQueue(repoRoot, { 'T-101': 'IN_PROGRESS', 'T-103': 'TODO' });

    const retry = await navigate(repoRoot, 'T-103');
    assert.equal(retry.next_gate, 'enter-task-mode', retry.reason);
    assert.match(retry.reason, /matches the trusted baseline again/u);
    assert.match(retry.commands[0].command, /--planned-changed-file "<task-owned-file>"/u);
    const taken = await runPrinted(repoRoot, retry.commands[0].command, 'src/owner.ts');
    assert.match(taken.errors.join('\n'), /overlaps unfinished task T-101: src\/owner\.ts\./u);
    const entered = await runPrinted(repoRoot, retry.commands[0].command, 'src/second.ts');
    assert.equal(entered.exitCode, 0, entered.errors.join('\n'));
    assert.notEqual((await navigate(repoRoot, 'T-103')).next_gate, 'enter-task-mode');
});

test('protected work beside another task is confirmed for itself and described like that', async t => {
    const repoRoot = createRepo(t, ['src/owner.ts']);
    fs.writeFileSync(path.join(repoRoot, 'package.json'), '{ "name": "garda-agent-orchestrator" }\n');
    savePlan(repoRoot, 'T-103', ['src/second.ts', 'AGENTS.md']);
    const route = resolveNextStep({ repoRoot, taskId: 'T-103' });
    assert.match(route.reason, /the unfinished tasks need no confirmation; the protected work of this task still does/u);
    assert.doesNotMatch(route.reason, /without a question/u);
    assert.equal(readNextStepCommandExecution(route.commands[0])?.boundary, 'operator');
    assert.match(route.commands[0].command, /--orchestrator-work .*--operator-confirmed yes/u);
    const entered = await runPrinted(repoRoot, confirmNow(route.commands[0].command));
    assert.equal(entered.exitCode, 0, entered.errors.join('\n'));
    const output = entered.logs.join('\n');
    assert.match(output, /UnfinishedTasksAlongside: T-101\. .*the operator confirmed only the protected work of this one/u);
    assert.doesNotMatch(output, /no operator approval was needed/u);
    assert.equal(getTaskModeEvidence(repoRoot, 'T-103').orchestrator_work, true);
});

test('entering protected work again stays an operator step, entering ordinary work again stays with the agent', () => {
    const context = { repoRoot: '.', taskId: 'T-103', taskMode: {}, cliPrefix: 'garda' } as unknown as NextStepResolutionContext;
    const read = (protectedWork: boolean) => resolveUnfinishedTasksRoute(context, {
        owners: ['T-101'], entry: { files: ['src/second.ts'], completeScope: true }, conflicts: [], sharedEntryFiles: ['src/second.ts'],
        canKeepPlannedFiles: false, protectedWork
    }, new Map(), () => 'enter')!;
    assert.equal(readNextStepCommandExecution(read(true).commands[0])?.boundary, 'operator');
    assert.match(read(true).title, /after operator confirmation/u);
    assert.equal(readNextStepCommandExecution(read(false).commands[0])?.boundary, 'agent');
});

test('an entry beside another task captures the workspace once', t => {
    const repoRoot = createRepo(t, ['src/owner.ts']);
    edit(repoRoot, 'src/owner.ts', 'unfinished work');
    const protection = require('../../../../src/gates/workspace/dirty-worktree-protection') as
        typeof import('../../../../src/gates/workspace/dirty-worktree-protection');
    const captures = t.mock.method(protection, 'captureDirtyWorkspaceBaseline');
    enter(repoRoot, 'T-103', ['src/second.ts']);
    assert.equal(captures.mock.callCount(), 1);
});
