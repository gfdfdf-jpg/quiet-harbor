import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import path from 'node:path';
import { parseCanonicalActiveTaskQueue } from '../../../src/core/task-md-table';
import { makeTmpDir, writeTaskQueue } from './cleanup-fixtures';

describe('DRAFT queue rows in cleanup readers', () => {
    let root: string;
    beforeEach(() => { root = makeTmpDir('gao-draft-queue-'); });
    afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

    it('reads a DRAFT row alongside a DONE row', () => {
        writeTaskQueue(root, [{ id: 'T-CLEAN-1', status: 'DONE' },
            { id: 'T-CLEAN-2', status: '⬜ DRAFT', title: 'Out-of-scope follow-up' }]);
        const { rows } = parseCanonicalActiveTaskQueue(fs.readFileSync(path.join(root, 'TASK.md'), 'utf8'));
        assert.deepEqual(rows.map(row => row.taskId), ['T-CLEAN-1', 'T-CLEAN-2']);
        assert.equal(rows[1].status, '⬜ DRAFT');
    });
});
