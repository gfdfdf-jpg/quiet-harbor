import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { readRuntimeMutationGeneration, RuntimeMutationGenerationError } from '../../../src/gate-runtime/runtime-mutation-generation';
import { writeProtectedControlPlaneManifest } from '../../../src/gates/shared/helpers';
import { runCheckUpdate } from '../../../src/lifecycle/check-update';
import { runContractMigrations } from '../../../src/lifecycle/contract-migrations';
import { runUpdate } from '../../../src/lifecycle/update';
import { formatManifestResult, validateManifest } from '../../../src/validators/validate-manifest';
import { formatVerifyResult, runVerify } from '../../../src/validators/verify';
import { initializeGitRepo, runEnterTaskMode, runGit, seedInitAnswers, seedTaskQueue, writeBalancedProfilesConfig } from '../cli/commands/gate-test-helpers';
import { seedCompletedAgentInitialization } from '../cli/commands/gate-test-repo-bootstrap';
import { copyPackageFiles, findRepoRoot, setupTestWorkspace } from '../materialization/install-workspace-builder';
import { withLocalPackageRegistry } from './update-registry-fixture';

const TASK_ID = 'T-ACTIVE';
const mutableFilesystem = require('../../../src/core/filesystem') as {
    writeFileAtomically: typeof import('../../../src/core/filesystem').writeFileAtomically;
};

/** An installed workspace at version 0.0.1 with the current package available from a local registry. */
async function updateFixture(options: { enterTask: boolean },
    run: (root: string, bundle: string) => Promise<void>): Promise<void> {
    const sourceRepo = findRepoRoot();
    const root = setupTestWorkspace(sourceRepo).projectRoot;
    try {
        const bundle = path.join(root, 'garda-agent-orchestrator');
        copyPackageFiles(sourceRepo, bundle);
        fs.rmSync(path.join(root, '.git'), { recursive: true, force: true });
        fs.mkdirSync(path.join(root, 'src'));
        fs.writeFileSync(path.join(root, 'src/app.ts'), 'export const app = 1;\n');
        fs.writeFileSync(path.join(root, '.gitignore'), '/garda-agent-orchestrator/\n/acquired/\n');
        fs.mkdirSync(path.join(bundle, 'live/config'), { recursive: true });
        fs.writeFileSync(path.join(bundle, 'live/config/workflow-config.json'), JSON.stringify({
            compile_gate: { command: 'node --check src/app.ts' }
        }));
        seedTaskQueue(root, TASK_ID, 'TODO', 'balanced');
        seedInitAnswers(root, 'Codex');
        writeBalancedProfilesConfig(root);
        initializeGitRepo(root);
        assert.equal(runUpdate(verifiedUpdateOptions(root, bundle)).verifyStatus, 'PASS');
        seedTaskQueue(root, TASK_ID, 'TODO', 'balanced');
        fs.writeFileSync(path.join(root, 'TASK.md'), '# TASK.md\n\n## Active Queue\n\n'
            + fs.readFileSync(path.join(root, 'TASK.md'), 'utf8'));
        seedCompletedAgentInitialization(root);
        runGit(root, ['add', '.']);
        if (runGit(root, ['status', '--porcelain']).stdout.trim())
            runGit(root, ['-c', 'core.hooksPath=', 'commit', '-m', 'test: installed update fixture']);
        fs.writeFileSync(path.join(bundle, 'VERSION'), '0.0.1\n');
        writeProtectedControlPlaneManifest(root);
        if (options.enterTask) {
            const entered = runEnterTaskMode({ provider: 'Codex', taskId: TASK_ID, entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: '2',
                taskSummary: 'Update the app', plannedChangedFiles: ['src/app.ts'], repoRoot: root });
            assert.equal(entered.exitCode, 0, entered.outputLines.join('\n'));
        }
        const packageRoot = path.join(root, 'acquired');
        copyPackageFiles(sourceRepo, packageRoot);
        await withLocalPackageRegistry(packageRoot, () => run(root, bundle));
    } finally {
        const ownedRelative = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(root));
        assert.ok(ownedRelative && !path.isAbsolute(ownedRelative)
            && !ownedRelative.split(path.sep).includes('..'), 'The owned fixture must stay inside the temporary directory.');
        fs.rmSync(root, { recursive: true, force: true });
    }
}

function verifiedUpdateOptions(root: string, bundle: string): Parameters<typeof runUpdate>[0] {
    return { targetRoot: root, bundleRoot: bundle, contractMigrationRunner: runContractMigrations,
        verifyRunner(options) {
            const result = runVerify(options);
            if (!result.passed) throw new Error(formatVerifyResult(result));
            return result;
        },
        manifestRunner(options) {
            const result = validateManifest(path.join(bundle, 'MANIFEST.md'), options.targetRoot);
            if (!result.passed) throw new Error(formatManifestResult(result));
            return result;
        } };
}

function verifiedCheckUpdateOptions(root: string, bundle: string): Parameters<typeof runCheckUpdate>[0] {
    return {
        targetRoot: root, bundleRoot: bundle, apply: true, noPrompt: true,
        initAnswersPath: path.join(bundle, 'runtime/init-answers.json'),
        packageSpec: 'garda-agent-orchestrator@latest',
        updateRunner(options) {
            const update = runUpdate({ ...verifiedUpdateOptions(root, bundle),
                lifecycleLockAlreadyHeld: options.lifecycleLockAlreadyHeld,
                trustContext: {
                    policy: options.trustPolicy, overrideUsed: options.trustOverrideUsed,
                    overrideSource: options.trustOverrideSource, sourceType: options.sourceType,
                    sourceReference: options.sourceReference, exactPackageSpec: options.exactPackageSpec,
                    requestedPackageSpec: options.requestedPackageSpec,
                    resolvedPackageVersion: options.resolvedPackageVersion,
                    resolvedPackageIntegrity: options.resolvedPackageIntegrity,
                    releaseProvenanceStatus: options.releaseProvenanceStatus
                }
            });
            assert.equal(update.verifyStatus, 'PASS');
            assert.equal(update.manifestValidationStatus, 'PASS');
        }
    };
}

describe('registry update of an installed workspace', () => {
    it('refuses an active task on both the registry apply and direct lifecycle paths', () => updateFixture({ enterTask: true },
        async (root, bundle) => {
            const version = fs.readFileSync(path.join(bundle, 'VERSION'));
            const taskMode = path.join(bundle, 'runtime/reviews', `${TASK_ID}-task-mode.json`);
            const originalMode = fs.readFileSync(taskMode);
            const snapshots = path.join(bundle, 'runtime/update-rollbacks');
            const existingSnapshots = fs.readdirSync(snapshots);
            const finishTask = /Update refused because the project has active tasks\.[\s\S]*T-ACTIVE[^\n]*\(IN_PROGRESS\)[\s\S]*garda next-step[\s\S]*Then rerun garda update\./u;
            const updateOptions = verifiedCheckUpdateOptions(root, bundle);
            const preview = await runCheckUpdate({ ...updateOptions, dryRun: true,
                updateRunner() { assert.fail('Dry-run must not invoke the update pipeline.'); } });
            assert.equal(preview.checkUpdateResult, 'DRY_RUN_UPDATE_AVAILABLE');
            await assert.rejects(() => runCheckUpdate({
                ...updateOptions,
                npmViewRunner() { assert.fail('Apply must refuse before consulting the registry.'); },
                updateRunner() { assert.fail('Apply must refuse before invoking the update pipeline.'); }
            }), finishTask);
            assert.throws(() => runUpdate({
                ...verifiedUpdateOptions(root, bundle),
                installRunner() { assert.fail('Apply must refuse before install.'); }
            }), finishTask);
            assert.deepEqual(fs.readFileSync(taskMode), originalMode);
            assert.deepEqual(fs.readFileSync(path.join(bundle, 'VERSION')), version);
            assert.deepEqual(fs.readdirSync(snapshots), existingSnapshots);
            assert.equal(fs.existsSync(path.join(bundle, 'runtime/bundle-backups')), false);
        }));

    it('reports failure when outer mutation settlement fails after verification', () => updateFixture({ enterTask: false },
        async (root, bundle) => {
            const originalWrite = mutableFilesystem.writeFileAtomically;
            const journalRoot = path.join(bundle, 'runtime/.runtime-mutation-generation');
            let settlementFailures = 0;
            try {
                await assert.rejects(() => runCheckUpdate({ ...verifiedCheckUpdateOptions(root, bundle),
                    _testHooks: { afterDeferredVersionSync() {
                        mutableFilesystem.writeFileAtomically = (filePath, content, options) => {
                            if (path.dirname(path.resolve(filePath)) === journalRoot
                                && /^state-[ab]\.json$/u.test(path.basename(filePath))) {
                                const record = JSON.parse(content.toString()) as {
                                    transition?: { type: string; mutation_kind: string };
                                };
                                if (record.transition?.type === 'COMMIT'
                                    && record.transition.mutation_kind === 'lifecycle-bundle-update-apply') {
                                    settlementFailures++;
                                    throw new Error('injected settlement failure');
                                }
                            }
                            return originalWrite(filePath, content, options);
                        };
                    } }
                }), /generation settlement failed after one recovery retry/u);
            } finally {
                mutableFilesystem.writeFileAtomically = originalWrite;
            }
            assert.equal(settlementFailures, 2, 'Both outer settlement attempts must fail after real verification.');
            assert.throws(() => readRuntimeMutationGeneration(bundle),
                (error: unknown) => error instanceof RuntimeMutationGenerationError && error.code === 'BUSY');
        }));
});
