import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    validateIsolationForCompletion,
    validateProtectedControlPlaneForCompletion
} from '../../../../src/gates/completion/completion-protected-control-plane';
import { loadIsolationModeConfig, prepareSandbox } from '../../../../src/gates/isolation';
import { getProtectedControlPlaneRoots, scanProtectedPathHashes } from '../../../../src/gates/shared';
import { getTaskModeEvidence } from '../../../../src/gates/task-mode';

let root: string;

function writeBundleFile(relativePath: string, content: string): void {
    const filePath = path.join(root, 'garda-agent-orchestrator', relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
}

function setIsolation(enforcement: 'STRICT' | 'LOG_ONLY'): void {
    writeBundleFile('live/config/isolation-mode.json', JSON.stringify({ enabled: true, enforcement }));
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-completion-control-plane-'));
    writeBundleFile('MANIFEST.md', '# Manifest\n');
    writeBundleFile('VERSION', '2.4.2\n');
    writeBundleFile('package.json', JSON.stringify({ name: 'garda-agent-orchestrator', version: '2.4.2' }));
    writeBundleFile('bin/garda.js', '#!/usr/bin/env node\n');
    writeBundleFile('live/docs/agent-rules/00-core.md', '# Core Rules\n');
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

test('protected drift since preflight blocks in STRICT isolation and only warns in LOG_ONLY', () => {
    for (const enforcement of ['STRICT', 'LOG_ONLY'] as const) {
        setIsolation(enforcement);
        const snapshot = scanProtectedPathHashes(root, getProtectedControlPlaneRoots(root));
        const driftedFile = Object.keys(snapshot)[0];
        const result = validateProtectedControlPlaneForCompletion({
            repoRoot: root,
            taskId: 'T-1',
            preflightPath: path.join(root, 'preflight.json'),
            preflightSha256: '',
            preflight: { triggers: { protected_control_plane_snapshot: { ...snapshot, [driftedFile]: 'f'.repeat(64) } } },
            compileEvidence: null,
            taskModeEvidence: getTaskModeEvidence(root, null)
        });
        const message = `Control-plane files were modified in a non-orchestrator task: ${driftedFile}. `
            + 'Protected orchestrator runtime paths are only allowed for tasks started with --orchestrator-work.';
        const warning = `${message} (LOG_ONLY mode — logged as warning)`;
        assert.equal(result.violations.includes(message), enforcement === 'STRICT');
        assert.equal(result.warnings.includes(warning), enforcement === 'LOG_ONLY');
    }
});

test('a tampered isolation sandbox blocks in STRICT, warns in LOG_ONLY and is not checked for orchestrator work', () => {
    const check = (orchestratorWork: boolean) => validateIsolationForCompletion({
        repoRoot: root,
        preflight: {},
        orchestratorWork,
        isolationConfig: loadIsolationModeConfig(root),
        compileGeneratedChangedFiles: []
    });
    const message = 'Isolation sandbox was modified during task (1 file(s) drifted). '
        + 'This indicates the sandbox was tampered with during execution.';
    setIsolation('STRICT');
    const sandboxFile = path.join(prepareSandbox(root).sandbox_root, 'VERSION');
    fs.chmodSync(sandboxFile, 0o666);
    fs.writeFileSync(sandboxFile, 'tampered\n');

    assert.deepEqual(check(false).violations, [message]);
    assert.deepEqual(check(true), { violations: [], warnings: [] });
    setIsolation('LOG_ONLY');
    assert.deepEqual(check(false).violations, []);
    assert.ok(check(false).warnings.includes(`${message} (LOG_ONLY mode — logged as warning)`));
});
