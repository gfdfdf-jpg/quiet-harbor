import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildHandshakeDiagnostics } from '../../../../src/gates/diagnostics/handshake-diagnostics';

test('a failed precheck refuses the handshake before any workspace check, in the ordinary artifact shape', (t) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-handshake-precheck-'));
    t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(repoRoot, '.agents', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, '.agents', 'workflows', 'start-task.md'), '# Router\n');
    fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# Entrypoint\n');
    const options = {
        taskId: 'T-901', repoRoot, provider: 'Codex', canonicalSourceOfTruth: 'Codex', canonicalEntrypoint: 'AGENTS.md',
        cliPath: 'node elsewhere.js', runtimeIdentityViolations: ['identity conflict']
    };

    const refused = buildHandshakeDiagnostics({ ...options, precheckViolations: [' task mode is missing ', ''] });
    assert.equal(refused.status, 'FAILED');
    assert.equal(refused.outcome, 'FAIL');
    assert.deepEqual(refused.violations, ['task mode is missing']);
    assert.deepEqual(refused.diagnostics, []);
    assert.equal(refused.canonical_entrypoint, null);
    assert.equal(refused.canonical_entrypoint_exists, false);
    assert.equal(refused.provider_bridge, null);
    assert.equal(refused.start_task_router_exists, false);
    assert.equal(refused.cli_path, 'node elsewhere.js');
    assert.deepEqual(refused.runtime_identity_violations, ['identity conflict']);

    const checked = buildHandshakeDiagnostics(options);
    assert.equal(checked.canonical_entrypoint, 'AGENTS.md');
    assert.equal(checked.start_task_router_exists, true);
    assert.equal(checked.violations[0], 'identity conflict');
    assert.deepEqual(Object.keys(refused), Object.keys(checked));
});
