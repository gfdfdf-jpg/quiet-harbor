import { it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { EXIT_GATE_FAILURE } from '../../../../../../src/cli/exit-codes';
import { runCompileGateCommand } from '../../../../../../src/cli/commands/gates';
import { buildDefaultWorkflowConfig } from '../../../../../../src/core/workflow-config';
import {
    createTempRepo,
    getOrchestratorRoot,
    getReviewsRoot,
    loadPostPreflightRulePack,
    loadTaskEntryRulePack,
    runEnterTaskMode,
    runHandshakeForTask,
    runShellSmokeForTask,
    seedInitAnswers,
    seedTaskQueue,
    writePreflight
} from '../../gate-test-helpers';

// The mock needs the module object itself, not a namespace copy.
const taskEventsApi = require('../../../../../../src/gate-runtime/timeline/task-events-io') as typeof import('../../../../../../src/gate-runtime/timeline/task-events-io');

for (const { exitCode, eventType, reason } of [
    {
        exitCode: 0,
        eventType: 'COMPILE_GATE_PASSED',
        reason: /^Compile gate succeeded but mandatory lifecycle event 'COMPILE_GATE_PASSED' could not be appended\. timeline is read-only$/u
    },
    {
        exitCode: 3,
        eventType: 'COMPILE_GATE_FAILED',
        reason: /^Compile gate failed and mandatory lifecycle event 'COMPILE_GATE_FAILED' could not be appended\. Original gate error: Compile command #1 exited with code 3\. NextStep: .+ \| Event append error: timeline is read-only$/u
    }
]) {
    it(`fails closed when ${eventType} cannot be appended after metrics and before evidence`, async t => {
        const repoRoot = createTempRepo();
        t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
        const taskId = 'T-901-publication';
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        const script = 'garda-agent-orchestrator/runtime/compile-publication-fixture.cjs';
        fs.mkdirSync(path.dirname(path.join(repoRoot, script)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, script), `process.exit(${exitCode});\n`, 'utf8');
        const config = buildDefaultWorkflowConfig();
        config.compile_gate.command = `node ${script}`;
        const configPath = path.join(getOrchestratorRoot(repoRoot), 'live', 'config', 'workflow-config.json');
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify(config), 'utf8');
        const preflightPath = writePreflight(repoRoot, taskId);
        assert.equal(runEnterTaskMode({ repoRoot, taskId, taskSummary: 'Publish the compile result' }).exitCode, 0);
        assert.equal(loadTaskEntryRulePack(repoRoot, taskId).exitCode, 0);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        assert.equal(loadPostPreflightRulePack(repoRoot, taskId, preflightPath).exitCode, 0);

        const evidencePath = path.join(getReviewsRoot(repoRoot), `${taskId}-compile-gate.json`);
        const metricsPath = path.join(getOrchestratorRoot(repoRoot), 'runtime', 'compile-publication-metrics.jsonl');
        const append = taskEventsApi.appendMandatoryTaskEventAsync;
        const attempts: Array<{ metricsWritten: boolean; evidenceWritten: boolean }> = [];
        t.mock.method(taskEventsApi, 'appendMandatoryTaskEventAsync', async (...args: Parameters<typeof append>) => {
            if (args[2] !== eventType) return append(...args);
            attempts.push({ metricsWritten: fs.existsSync(metricsPath), evidenceWritten: fs.existsSync(evidencePath) });
            throw new Error('timeline is read-only');
        });

        const result = await runCompileGateCommand({ repoRoot, taskId, preflightPath, metricsPath });

        assert.deepEqual(attempts, [{ metricsWritten: true, evidenceWritten: false }]);
        assert.equal(result.exitCode, EXIT_GATE_FAILURE);
        assert.equal(result.outputLines[0], 'COMPILE_GATE_FAILED');
        assert.match(result.outputLines[1], new RegExp(`^CompileSummary: FAILED \\| duration_ms=\\d+ \\| exit_code=${exitCode} \\|`, 'u'));
        const reasonLine = result.outputLines.find(line => line.startsWith('Reason: ')) ?? '';
        assert.match(reasonLine.slice('Reason: '.length), reason);
        const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
        assert.equal(evidence.status, 'FAILED');
        assert.equal(evidence.outcome, 'FAIL');
        assert.match(evidence.error, reason);
        assert.equal(evidence.exit_code, exitCode);
    });
}
