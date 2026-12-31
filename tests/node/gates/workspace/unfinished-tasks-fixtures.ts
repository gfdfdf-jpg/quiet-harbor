import { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { splitCommandLine } from '../../../../src/cli/commands/gates';
import { serializeTaskPlan, validateTaskPlan } from '../../../../src/schemas/task-plan';
import { runCliWithCapturedOutput } from '../../cli/commands/gate-test-cli-capture';
import { createTempRepo, initializeGitRepo } from '../../cli/commands/gate-test-repo-bootstrap';
import {
    loadTaskEntryRulePack,
    runEnterTaskMode,
    runHandshakeForTask,
    runShellSmokeForTask,
    seedInitAnswers
} from '../../cli/commands/gate-test-seed-helpers';

export interface Answer {
    status: string;
    warnings?: string[];
    next_gate: string;
    title: string;
    reason: string;
    commands: Array<{ label: string; command: string }>;
}

export function writeQueue(repoRoot: string, statuses: Record<string, string>): void {
    fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
        '## Active Queue',
        '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        ...Object.entries(statuses).map(([id, status]) =>
            `| ${id} | ${status} | P2 | runtime | Change the ${id} source file | agent | 2026-09-23 | default | |`),
        ''
    ].join('\n'), 'utf8');
}

/** T-101 is entered and unfinished; T-103 has not started. */
export function createRepo(t: TestContext, ownerFiles: string[] | undefined, modifiedBefore: readonly string[] = []): string {
    const repoRoot = createTempRepo(t);
    seedInitAnswers(repoRoot);
    fs.appendFileSync(path.join(repoRoot, '.gitignore'), '\nTASK.md\ngarda-agent-orchestrator/runtime/\n');
    for (const file of ['owner', 'second', 'extra', 'deleted']) fs.writeFileSync(path.join(repoRoot, `src/${file}.ts`), `export const ${file} = 1;\n`);
    initializeGitRepo(repoRoot);
    for (const file of modifiedBefore) edit(repoRoot, file, 'modified before any task began');
    enter(repoRoot, 'T-101', ownerFiles);
    writeQueue(repoRoot, { 'T-101': 'IN_PROGRESS', 'T-103': 'TODO' });
    return repoRoot;
}

export function enter(
    repoRoot: string, taskId: string, plannedChangedFiles?: string[], extra: Partial<Parameters<typeof runEnterTaskMode>[0]> = {}
): void {
    const result = runEnterTaskMode({ repoRoot, taskId, taskSummary: `Change the ${taskId} source file`, plannedChangedFiles, ...extra });
    assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
}

export function edit(repoRoot: string, file: string, value: string): void {
    fs.writeFileSync(path.join(repoRoot, file), `export const changed = '${value}';\n`);
}

export async function navigate(repoRoot: string, taskId: string): Promise<Answer> {
    const result = await runCliWithCapturedOutput(['next-step', taskId, '--as-json', '--repo-root', '.'], { cwd: repoRoot });
    assert.equal(result.exitCode, 0, [...result.errors, ...result.logs].join('\n').slice(0, 3000));
    const answer = JSON.parse(result.logs.join('\n')) as Answer;
    if (answer.next_gate !== 'next-step-effect') return answer;
    // Garda writes its own scaffold files first; the decision comes after that.
    assert.equal((await runPrinted(repoRoot, answer.commands[0].command)).exitCode, 0);
    return navigate(repoRoot, taskId);
}

/** Runs a printed command as it is, with only the values the agent knows filled in. */
export async function runPrinted(repoRoot: string, command: string, file = '<task-owned-file>') {
    const tokens = splitCommandLine(command);
    return runCliWithCapturedOutput(tokens.slice(tokens.findIndex(token => token === 'gate' || token === 'next-step' || token === 'task'))
        .map(token => token.replace('<provider>', 'Codex').replace('<task-owned-file>', file)), { cwd: repoRoot });
}

export function savePlan(repoRoot: string, taskId: string, scopeFiles: string[], validationCommands: string[] = []): void {
    const planPath = path.join(repoRoot, `garda-agent-orchestrator/runtime/reviews/${taskId}-task-plan.json`);
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, serializeTaskPlan(validateTaskPlan({
        schema_version: 1, task_id: taskId, status: 'approved', goal: `Change the ${taskId} source file`,
        scope_files: scopeFiles, risk_level: 'low', steps: [{ id: 'step-1', title: 'Change the file' }],
        ...(validationCommands.length ? { required_validation_commands: validationCommands } : {})
    })));
}

export function readEntries(repoRoot: string, taskId: string): Array<Record<string, Record<string, unknown> | null>> {
    return fs.readFileSync(timelinePath(repoRoot, taskId), 'utf8').trim().split('\n').map(line => JSON.parse(line))
        .filter(event => event.event_type === 'TASK_MODE_ENTERED').map(event => event.details);
}

export function timelinePath(repoRoot: string, taskId: string): string {
    return path.join(repoRoot, `garda-agent-orchestrator/runtime/task-events/${taskId}.jsonl`);
}

export function completeStartup(repoRoot: string, taskId: string): void {
    loadTaskEntryRulePack(repoRoot, taskId);
    runHandshakeForTask(repoRoot, taskId);
    runShellSmokeForTask(repoRoot, taskId);
}
