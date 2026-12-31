import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import type { TaskQueueEntry } from '../../../../src/core/task-queue-read';
import { extractTaskDependencyIds } from '../../../../src/gates/next-step/next-step-task-queue';
import { readUnfinishedPrerequisites } from '../../../../src/gates/next-step/next-step-task-prerequisites';
import { makeTempRepo } from './next-step-completion-fixtures';
import { formatNextStepText, resolveNextStep } from './next-step-test-support';

type Row = [status: string, notes: string];

function queue(rows: Record<string, Row>): Map<string, TaskQueueEntry> {
    return new Map(Object.entries(rows).map(([taskId, [status, notes]]) =>
        [taskId, { taskId, status, area: null, title: null, profile: null, notes }]));
}

function writeQueue(repoRoot: string, rows: Record<string, Row>): void {
    fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
        '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
        '|---|---|---|---|---|---|---|---|---|',
        ...Object.entries(rows).map(([taskId, [status, notes]]) =>
            `| ${taskId} | ${status} | P1 | app | Task ${taskId} | owner | 2026-01-01 | balanced | ${notes} |`),
        ''
    ].join('\n'), 'utf8');
}

describe('gates/next-step task prerequisites', () => {
    it('reads the ids of a Depends on list up to its end', () => {
        const known = ['T-1', 'T-2', 'T-3', 'T-1-1'];
        assert.deepEqual(extractTaskDependencyIds('Depends on: T-2, T-1; Reviews: code; see T-3.', known), ['T-2', 'T-1']);
        assert.deepEqual(extractTaskDependencyIds('Goal. depends on: T-1-1.', known), ['T-1-1']);
        assert.deepEqual(extractTaskDependencyIds('Goal; Depends on: T-3.', known), ['T-3']);
        assert.deepEqual(extractTaskDependencyIds(
            'Depends on: T-2; Depends on: T-1, T-2. Depends on: T-3; see T-1-1.', known.values()
        ), ['T-2', 'T-1', 'T-3']);
        assert.deepEqual(extractTaskDependencyIds('This depends on the result of T-3.', known), []);
        assert.deepEqual(extractTaskDependencyIds('In the old specification the client depends on: T-3. Removed.', known), []);
        assert.deepEqual(extractTaskDependencyIds(null, known), []);
    });

    it('counts done, archived and completely finished split tasks as finished', () => {
        const rows: Record<string, Row> = {
            'T-9': ['TODO', 'Depends on: T-1, T-2, T-3, T-4, T-5, T-6;'],
            'T-6': ['DECOMPOSED', 'Child tasks: T-6-1, T-6-2.'], 'T-6-1': ['DONE', 'Child of T-6.'],
            'T-1': ['\u{1F7E9} DONE', ''],
            'T-3': ['DECOMPOSED', 'Child tasks: T-3-1.'], 'T-3-1': ['DONE', 'Child of T-3.'],
            'T-4': ['DECOMPOSED', 'Child tasks: T-4-1, T-4-2.'], 'T-4-1': ['DONE', 'Child of T-4.'], 'T-4-2': ['TODO', 'Child of T-4.'],
            'T-5': ['IN_REVIEW', '']
        };
        assert.deepEqual(readUnfinishedPrerequisites(queue(rows), 'T-9'), ['T-4', 'T-5', 'T-6'], 'T-2 left the active queue, a child row of T-6 is missing');
    });

    it('never waits for itself, for its own parent or in a cycle', () => {
        const rows: Record<string, Row> = {
            'T-1': ['TODO', 'Depends on: T-2, T-1;'], 'T-2': ['TODO', 'Depends on: T-3;'], 'T-3': ['TODO', 'Depends on: T-1;'],
            'T-4': ['DECOMPOSED', 'Child tasks: T-4-1.'], 'T-4-1': ['TODO', 'Child of T-4. Depends on: T-4, T-5;'], 'T-5': ['BLOCKED', '']
        };
        for (const taskId of ['T-1', 'T-2', 'T-3']) assert.deepEqual(readUnfinishedPrerequisites(queue(rows), taskId), [], taskId);
        assert.deepEqual(readUnfinishedPrerequisites(queue(rows), 'T-4-1'), ['T-5']);
    });

    it('names the unfinished prerequisites of a TODO task and gives the command for the first one', () => {
        const repoRoot = makeTempRepo();
        writeQueue(repoRoot, { 'T-9': ['TODO', 'Depends on: T-7, T-8;'], 'T-7': ['DONE', ''], 'T-8': ['TODO', 'Ordinary task.'] });
        const answer = resolveNextStep({ taskId: 'T-9', repoRoot });
        assert.deepEqual([answer.status, answer.next_gate], ['READY', 'task-prerequisites']);
        assert.match(answer.reason, /T-9 depends on unfinished work: T-8 \(TODO\)/u);
        assert.match(answer.reason, /Only if the operator asked for exactly T-9 first, start it now with .+ task "T-9" start /u);
        assert.equal(answer.commands.length, 1);
        assert.match(answer.commands[0].command, / next-step "T-8" /u);
        assert.ok(formatNextStepText(answer).includes(answer.commands[0].command));
        // The stated command leads on: the prerequisite itself starts as usual.
        assert.equal(resolveNextStep({ taskId: 'T-8', repoRoot }).next_gate, 'enter-task-mode');
    });

    it('does not hold a requested start, a started task or a task with finished prerequisites', () => {
        const repoRoot = makeTempRepo();
        const rows: Record<string, Row> = { 'T-9': ['TODO', 'Depends on: T-8;'], 'T-8': ['TODO', ''] };
        const gate = (startRequested = false) => resolveNextStep({ taskId: 'T-9', repoRoot, startRequested }).next_gate;
        writeQueue(repoRoot, rows);
        assert.equal(gate(true), 'enter-task-mode');
        writeQueue(repoRoot, { ...rows, 'T-9': ['IN_PROGRESS', 'Depends on: T-8;'] });
        assert.notEqual(gate(), 'task-prerequisites');
        writeQueue(repoRoot, { ...rows, 'T-8': ['DONE', ''] });
        assert.equal(gate(), 'enter-task-mode');
    });
});
