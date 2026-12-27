import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
const bootstrap = require.resolve('../../../../src/bin/garda/derivation-source-receipts');
const driver = require.resolve('./review-closed-cycle-lazy-driver');
function child(scenario: string, root: string, noReceipts = false) {
    const output = spawnSync(process.execPath, ['-r', bootstrap, driver, scenario, root], {
        encoding: 'utf8', timeout: 90_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, NODE_OPTIONS: noReceipts ? '--no-warnings' : '' }
    });
    assert.equal(output.status, 0, scenario + ': ' + output.stdout + output.stderr);
    const line = output.stdout.split(/\r?\n/u).find(value => value.startsWith('GARDA_LAZY_RESULT '));
    assert.ok(line, output.stdout + output.stderr);
    return JSON.parse(line.slice('GARDA_LAZY_RESULT '.length));
}
test('a stored summary stays valid for a new process before and after the checklist is recorded', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-lazy-native-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    child('seed', root);
    await t.test('reading the guard before the checklist matrix keeps the summary valid', () => {
        assert.deepEqual(child('order', root), { result: true, accepted: 1, bindings: 13 });
    });
    const recorded = child('checklist', root);
    assert.ok(recorded.status, 'Native checklist must record its actual result');
    await t.test('the summary of the classification is still accepted after checklist navigation', () => {
        const read = child('read', root);
        t.diagnostic(JSON.stringify({ route: read.result.next_gate, status: read.result.status, accepted: read.accepted, bindings: read.bindings }));
        assert.equal(read.navigationBindings, 0, 'Verified empty review history skips the summary during navigation');
        assert.deepEqual({ accepted: read.accepted, bindings: read.bindings }, { accepted: 1, bindings: 13 });
        assert.equal(read.result.status, 'READY', 'Collecting the pending checklist evidence is the agent\'s own work');
        assert.equal(read.result.next_gate, 'run-intermediate-command', 'Current native checklist still requires execution evidence');
    });
    await t.test('a process without source receipts does not use the summary', () => {
        assert.deepEqual(child('unavailable', root, true), { result: null, accepted: 0, bindings: 0 });
    });
});
test('classification in a process without source receipts publishes no summary', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-lazy-no-receipts-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.deepEqual(child('seed', root, true), { published: false });
});
