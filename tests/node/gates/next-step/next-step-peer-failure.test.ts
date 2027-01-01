import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { runCompileGateCommand } from '../../../../src/cli/commands/gate-flows/compile/compile-flow';
import { getCurrentWorkflowConfigFileHashes } from '../../../../src/gates/workflow-config/workflow-config-work';
import { peerFailureHint } from '../../../../src/gates/next-step/next-step-peer-failure';
import { initGitRepo } from '../git-fixtures';
import { startProjectPeer } from './project-workspace-peer';
import { resolveNextStep } from './next-step-test-support';
import {
    ALL_REVIEW_FLAGS, TASK_ID, fileSha256, makeTempRepo, reviewsRoot, seedCompilePass,
    seedConfiguredTaskTestSelection, seedFullSuiteValidation, seedStartedTask, writeJson, writePreflight
} from './next-step-full-suite-fixtures';

const error = 'src/shared.ts(1,2): error TS5097: Invalid import.\n';

function workspace(file: string) {
    const repoRoot = makeTempRepo();
    fs.mkdirSync(path.join(repoRoot, 'client/src'), { recursive: true });
    writeJson(path.join(repoRoot, 'client/package.json'), {
        name: 'fixture', version: '1.0.0', scripts: { build: 'node build.cjs' }
    });
    fs.writeFileSync(path.join(repoRoot, 'client/build.cjs'),
        `process.stdout.write(${JSON.stringify(error)}); process.exitCode = 1;\n`);
    writeJson(path.join(repoRoot, 'garda-agent-orchestrator/live/config/workflow-config.json'), {
        compile_gate: { command: 'npm --prefix client run build' },
        full_suite_validation: { enabled: true, command: 'npm test', placement: 'after_compile_before_reviews' },
        review_execution_policy: { mode: 'parallel_all' }
    });
    initGitRepo(repoRoot, { gitignoreContent: 'garda-agent-orchestrator/runtime/\nTASK.md\n' });
    seedStartedTask(repoRoot, TASK_ID, ['src/app.ts']);
    fs.writeFileSync(path.join(repoRoot, 'src/app.ts'), 'export const value = 2;\n');
    const preflight = writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true, test: true },
        { reviewPolicyMode: 'parallel_all' });
    fs.mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
    const next = () => resolveNextStep({ repoRoot, taskId: TASK_ID });
    return { repoRoot, preflight, next };
}

test('field: peer failure in a prefixed build advises a pause and keeps the required compile', async () => {
    const file = 'client/src/shared.ts';
    const { repoRoot, preflight, next } = workspace(file);
    startProjectPeer(repoRoot, file);
    const root = reviewsRoot(repoRoot);
    const mode = path.join(root, TASK_ID + '-task-mode.json');
    writeJson(mode, { ...JSON.parse(fs.readFileSync(mode, 'utf8')),
        workflow_config_file_hashes: getCurrentWorkflowConfigFileHashes(repoRoot) });
    for (const [suffix, source] of [['handshake', 'handshake-diagnostics'], ['shell-smoke', 'shell-smoke-preflight']]) {
        writeJson(path.join(root, TASK_ID + '-' + suffix + '.json'), {
            task_id: TASK_ID, status: 'PASS', event_source: source, execution_provider_source: 'explicit_provider',
            provider: 'Codex', runtime_identity_status: 'resolved', canonical_source_of_truth: 'Codex',
            reviewer_subagent_launch_status: 'launchable'
        });
    }
    const run = await runCompileGateCommand({ repoRoot, taskId: TASK_ID, preflightPath: preflight, emitMetrics: false });
    assert.notEqual(run.exitCode, 0);
    const log = path.join(reviewsRoot(repoRoot), TASK_ID + '-compile-output.log');
    function record(output: string, count: number, argv = ['--prefix', 'client', 'run', 'build']) {
        fs.writeFileSync(log, output);
        writeJson(path.join(reviewsRoot(repoRoot), TASK_ID + '-compile-gate.json'), {
            task_id: TASK_ID, status: 'FAILED', outcome: 'FAIL', event_source: 'compile-gate',
            error: 'Compile command failed.', preflight_hash_sha256: fileSha256(preflight),
            compile_output_error_lines: count,
            compile_output_retention: { raw_output_retained: true, raw_output_sha256: fileSha256(log) },
            invocation_executions: [{ executable: 'npm', argv, exit_code: 1 }]
        });
    }
    const result = next();
    assert.equal(result.next_gate, 'compile-gate', result.reason);
    assert.match(result.reason, /T-820 .*client\/src\/shared.ts.*pause/u);
    fs.appendFileSync(log, 'unexpected edit');
    const changed = next();
    assert.doesNotMatch(changed.reason, /T-820/u);
    assert.deepEqual(changed.commands, result.commands);
    assert.equal(peerFailureHint(repoRoot, TASK_ID, ['src/app.ts', file]), '');
    record(error + 'src/other.ts(3,5): error TS1005: Missing token.', 2);
    assert.doesNotMatch(next().reason, /T-820/u);
    record('client/' + error, 1, ['-C', 'client', 'run', 'build']);
    assert.doesNotMatch(next().reason, /T-820/u);
    for (const script of ['cd nested && tsc', 'chdir nested && tsc', 'npm --prefix nested run build']) {
        record('> ' + script + '\n' + error, 1);
        assert.doesNotMatch(next().reason, /T-820/u);
    }
    record(error, 1);
    assert.match(next().reason, /T-820/u);
    fs.unlinkSync(path.join(repoRoot, file));
    assert.doesNotMatch(next().reason, /T-820/u);
});

test('field: peer failure in task tests names the owner only for complete outside evidence', () => {
    const file = 'tests/separate.test.ts';
    const { repoRoot, next } = workspace(file);
    seedCompilePass(repoRoot, TASK_ID);
    seedConfiguredTaskTestSelection(repoRoot, TASK_ID);
    startProjectPeer(repoRoot, file);
    const refs = { out_of_scope_failure_refs: [file] };
    seedFullSuiteValidation(repoRoot, TASK_ID, 'FAILED', undefined, refs);
    const unknown = next();
    assert.doesNotMatch(unknown.reason, /T-820/u);
    seedFullSuiteValidation(repoRoot, TASK_ID, 'FAILED', undefined, { ...refs, all_failures_outside_scope: true });
    const result = next();
    assert.equal(result.next_gate, 'task-test-selection', result.reason);
    assert.match(result.reason, /T-820 .*tests\/separate.test.ts.*pause/u);
    assert.deepEqual(result.commands, unknown.commands);
});
