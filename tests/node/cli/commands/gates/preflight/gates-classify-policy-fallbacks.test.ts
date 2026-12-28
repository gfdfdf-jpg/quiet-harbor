import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runClassifyChangeCommand } from '../../../../../../src/cli/commands/gates';
import { resolveProtectedControlPlaneManifestPath } from '../../../../../../src/gates/shared/helpers';
import { captureExpectedError, createTempRepo, getOrchestratorRoot, getReviewsRoot, initializeGitRepo, loadTaskEntryRulePack,
    readTaskTimelineEvents, runEnterTaskMode, runHandshakeForTask, runShellSmokeForTask, seedInitAnswers, seedTaskQueue
} from './gates-preflight-fixtures';
import { writeDriftedProtectedManifest } from './protected-manifest-fixture';

function writeConfig(repoRoot: string, name: string, config: unknown): void {
    const configRoot = path.join(getOrchestratorRoot(repoRoot), 'live', 'config');
    fs.mkdirSync(configRoot, { recursive: true });
    fs.writeFileSync(path.join(configRoot, name), JSON.stringify(config));
}

test('isolation mode warns about an untrusted manifest and blocks preflight only under STRICT enforcement', () => {
    const repoRoot = createTempRepo();
    try {
        initializeGitRepo(repoRoot);
        const manifestPath = resolveProtectedControlPlaneManifestPath(repoRoot);
        const writeDrift = () => writeDriftedProtectedManifest(repoRoot);
        const cases: Array<{ name: string; prepare: () => void; refuseDrift: boolean; warning: string | null }> = [
            { name: 'missing', prepare: () => fs.rmSync(manifestPath, { force: true }), refuseDrift: true,
                warning: 'Control-plane isolation requires a trusted manifest, but none was found. Run setup/update/reinit to generate one.' },
            { name: 'invalid', prepare: () => fs.writeFileSync(manifestPath, '{'), refuseDrift: true,
                warning: `Trusted control-plane manifest at '${manifestPath.replace(/\\/g, '/')}' is malformed. Re-run setup/update/reinit.` },
            { name: 'drift', prepare: writeDrift, refuseDrift: true,
                warning: 'Control-plane isolation detected drift in 1 file(s) before task start: '
                    + 'garda-agent-orchestrator/live/docs/agent-rules/00-core.md. Refresh the trusted manifest or disable isolation mode.' },
            { name: 'tolerated drift', prepare: writeDrift, refuseDrift: false, warning: null }
        ];
        const classify = () => JSON.parse(runClassifyChangeCommand({ repoRoot, changedFiles: ['src/app.ts'], emitMetrics: false }).outputText);
        for (const { name, prepare, refuseDrift, warning } of cases) {
            const isolation = { enabled: true, use_sandbox: false, refuse_on_preflight_drift: refuseDrift };
            writeConfig(repoRoot, 'isolation-mode.json', { ...isolation, enforcement: 'LOG_ONLY' });
            prepare();
            const logged = classify();
            assert.equal(logged.triggers.isolation_mode_pre_task_warning ?? null, warning, name);
            assert.equal(logged.isolation_mode_violation, undefined, name);

            writeConfig(repoRoot, 'isolation-mode.json', { ...isolation, enforcement: 'STRICT' });
            prepare();
            if (warning) {
                assert.equal(captureExpectedError(classify).message,
                    `Control-plane isolation (STRICT) blocked preflight: ${warning}`, name);
            } else {
                assert.equal(classify().isolation_mode_violation, undefined, name);
            }
        }
    } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
});

for (const mode of ['advisory', 'strict']) {
    test(`an unwritable optional-skill artifact ${mode === 'strict' ? 'discards' : 'leaves a warning in'} the preflight in ${mode} mode`, () => {
        const repoRoot = createTempRepo();
        const taskId = `T-unwritable-skills-${mode}`;
        const taskSummary = 'Update app flow';
        try {
            seedTaskQueue(repoRoot, taskId);
            seedInitAnswers(repoRoot);
            const entry = runEnterTaskMode({ repoRoot, taskId, taskSummary });
            assert.equal(entry.exitCode, 0, entry.outputLines.join('\n'));
            assert.equal(loadTaskEntryRulePack(repoRoot, taskId).exitCode, 0);
            runHandshakeForTask(repoRoot, taskId);
            runShellSmokeForTask(repoRoot, taskId);
            writeConfig(repoRoot, 'garda.config.json', { version: 1,
                configs: { 'optional-skill-selection-policy': 'optional-skill-selection-policy.json' } });
            writeConfig(repoRoot, 'optional-skill-selection-policy.json', { version: 1, mode });
            const artifactPath = path.join(getReviewsRoot(repoRoot), `${taskId}-optional-skill-selection.json`);
            fs.mkdirSync(artifactPath, { recursive: true });
            const outputPath = path.join(repoRoot, 'preflight.json');
            const classify = () => runClassifyChangeCommand({ repoRoot, taskId, taskIntent: taskSummary,
                changedFiles: ['src/app.ts'], outputPath, emitMetrics: false });

            if (mode === 'strict') {
                const message = captureExpectedError(classify).message;
                assert.equal(fs.existsSync(outputPath), false);
                const events = readTaskTimelineEvents(repoRoot, taskId);
                assert.equal(events.at(-1)?.event_type, 'PREFLIGHT_FAILED');
                assert.equal((events.at(-1)?.details as Record<string, unknown>).error, message);
                return;
            }
            const { outputText } = classify();
            assert.equal(fs.readFileSync(outputPath, 'utf8'), outputText);
            const selection = JSON.parse(outputText).optional_skill_selection;
            assert.equal(selection.artifact_path, artifactPath.replace(/\\/g, '/'));
            assert.equal(typeof selection.warning, 'string');
            assert.notEqual(selection.decision, null, 'the previewed decision is kept beside the warning');
            const classified = readTaskTimelineEvents(repoRoot, taskId)
                .filter(event => event.event_type === 'PREFLIGHT_CLASSIFIED').at(-1);
            assert.equal((classified?.details as Record<string, unknown>).optional_skill_selection_artifact_path, null);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });
}
