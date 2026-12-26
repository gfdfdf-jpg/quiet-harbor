import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathExists, readTextFile } from '../../core/filesystem';
import { getActiveAgentEntrypointFiles } from '../../materialization/common';
import { getStatusSnapshot } from '../../validators/status';
import {
    acquireSourceRoot,
    assertBundleItemsSyncAllowed,
    bold,
    ensureDirectoryExists,
    getBundlePath,
    green,
    normalizePathValue,
    parseOptions,
    printBanner,
    printHelp,
    printStatus,
    resolveWorkspaceDisplayVersion,
    resolvePathInsideRoot,
    supportsInteractivePrompts,
    syncBundleItems,
    type PackageJsonLike
} from './cli-helpers';
import {
    buildRefreshAgentInitState,
    doesAgentInitStateMatchAnswers,
    readAgentInitStateSafe,
    writeAgentInitState
} from '../../runtime/agent-init-state';
import { withLifecycleOperationLockAsync } from '../../lifecycle/common';
import { readPreservableCompileGateCommandFromFile, runContractMigrations } from '../../lifecycle/contract-migrations';
import { runInstall } from '../../materialization/install';
import { runInit } from '../../materialization/init';
import {
    formatRetiredSkillCopyOutcomes,
    planRetiredSkillCopyRemoval,
    removeShippedRetiredSkillCopies,
    type RetiredSkillCopyOutcome
} from '../../lifecycle/retired-skill-removal';
import { hasMaterializedWorkflowConfigBaseline } from '../../core/workflow-config';
import { validateManifest } from '../../validators/validate-manifest';
import { runVerify } from '../../validators/verify';
import { writeProtectedControlPlaneManifest } from '../../gates/shared';
import {
    buildSetupInitAnswers,
    collectSetupAnswersInteractively,
    getSetupAnswerDefaults,
    normalizeSetupAnswers,
    writeSetupInitAnswers,
    type SetupOptions
} from './setup-answers';
import { printSetupHandoff } from './setup-handoff';

export { collectSetupAnswersInteractively, getSetupAnswerDefaults } from './setup-answers';
export { buildSetupHandoffText, printSetupHandoff } from './setup-handoff';

export const SETUP_DEFINITIONS = {
    '--target-root': { key: 'targetRoot', type: 'string' },
    '--init-answers-path': { key: 'initAnswersPath', type: 'string' },
    '--repo-url': { key: 'repoUrl', type: 'string' },
    '--branch': { key: 'branch', type: 'string' },
    '--dry-run': { key: 'dryRun', type: 'boolean' },
    '--verify': { key: 'runVerify', type: 'boolean' },
    '--no-prompt': { key: 'noPrompt', type: 'boolean' },
    '--skip-verify': { key: 'skipVerify', type: 'boolean' },
    '--skip-manifest-validation': { key: 'skipManifestValidation', type: 'boolean' },
    '--preserve-agent-state': { key: 'preserveAgentState', type: 'boolean' },
    '--assistant-language': { key: 'assistantLanguage', type: 'string' },
    '--assistant-brevity': { key: 'assistantBrevity', type: 'string' },
    '--active-agent-files': { key: 'activeAgentFiles', type: 'string' },
    '--source-of-truth': { key: 'sourceOfTruth', type: 'string' },
    '--enforce-no-auto-commit': { key: 'enforceNoAutoCommit', type: 'string' },
    '--claude-orchestrator-full-access': { key: 'claudeOrchestratorFullAccess', type: 'string' },
    '--claude-full-access': { key: 'claudeOrchestratorFullAccess', type: 'string' },
    '--token-economy-enabled': { key: 'tokenEconomyEnabled', type: 'string' },
    '--provider-minimalism': { key: 'providerMinimalism', type: 'string' }
};

function setupSubtitle(canUseInteractivePrompts: boolean, interactiveSetup: boolean): string {
    return canUseInteractivePrompts
        ? 'Answer the setup questions for your workspace.'
        : interactiveSetup
            ? 'Interactive prompts are unavailable in this terminal. Falling back to script-managed setup.'
            : 'Running in non-interactive mode with provided/default answers.';
}

function deployBundle(sourceRoot: string, bundlePath: string, dryRun: boolean | undefined): void {
    if (path.resolve(sourceRoot).toLowerCase() === path.resolve(bundlePath).toLowerCase()) {
        return;
    }
    if (dryRun) {
        assertBundleItemsSyncAllowed(bundlePath);
        return;
    }
    syncBundleItems(sourceRoot, bundlePath);
}

/** The bundle setup works from. A dry run deploys nothing, so it plans from the launched version. */
function resolveEffectiveBundlePath(targetRoot: string, sourceRoot: string, bundlePath: string, dryRun: boolean | undefined): string {
    if (dryRun && path.resolve(sourceRoot).toLowerCase() !== path.resolve(targetRoot).toLowerCase()) {
        return sourceRoot;
    }
    return fs.existsSync(bundlePath) ? bundlePath : sourceRoot;
}

function checkManifest(bundlePath: string, targetRoot: string): 'PASS' | 'FAIL' | 'ERROR' {
    try {
        const manifestPath = path.join(bundlePath, 'MANIFEST.md');
        const manifestResult = validateManifest(manifestPath, targetRoot);
        return manifestResult.passed ? 'PASS' : 'FAIL';
    } catch (_error) {
        return 'ERROR';
    }
}

function verifySetup(targetRoot: string, sourceOfTruth: string, initAnswersPath: string): 'PASS' | 'FAIL' | 'PENDING_AGENT_CONTEXT' {
    try {
        return runVerify({ targetRoot, sourceOfTruth, initAnswersPath }).totalViolationCount > 0 ? 'FAIL' : 'PASS';
    } catch (_error) {
        return 'PENDING_AGENT_CONTEXT';
    }
}

function printSetupResult(
    options: SetupOptions,
    result: { manifestStatus: string; verifyStatus: string; installResult: Record<string, unknown>; retiredSkillCopies: RetiredSkillCopyOutcome[] }
): void {
    const { manifestStatus, verifyStatus, installResult, retiredSkillCopies } = result;
    console.log(`Setup: ${manifestStatus === 'FAIL' ? 'FAIL' : options.dryRun ? 'DRY_RUN' : 'PASSED'}`);
    console.log(`Verify: ${verifyStatus}`);
    console.log(`ManifestValidation: ${manifestStatus}`);
    if (retiredSkillCopies.some((outcome) => outcome.action !== 'absent')) {
        console.log(options.dryRun ? 'RetiredSkills (dry-run plan; nothing changed):' : 'RetiredSkills:');
        for (const line of formatRetiredSkillCopyOutcomes(retiredSkillCopies)) console.log(`  ${line}`);
    }
    if (typeof installResult.workflowConfigMergeStatus === 'string') {
        console.log(`WorkflowConfigMerge: ${installResult.workflowConfigMergeStatus}`);
    }
    if (typeof installResult.optionalQualityChecksNotice === 'string' && installResult.optionalQualityChecksNotice.trim()) {
        console.log(installResult.optionalQualityChecksNotice);
    }
    console.log('');
}

async function runSetup(
    targetRoot: string,
    sourceRoot: string,
    options: SetupOptions,
    packageJson: PackageJsonLike,
    canUseInteractivePrompts: boolean
): Promise<void> {
    const bundlePath = getBundlePath(targetRoot);
    const bundleHadMaterializedLiveBeforeSetup = hasMaterializedWorkflowConfigBaseline(bundlePath);
    const preservedCompileGateCommand = options.dryRun
        ? null
        : readPreservableCompileGateCommandFromFile(path.join(
            bundlePath,
            'live',
            'docs',
            'agent-rules',
            '40-commands.md'
        ));
    const initAnswersPath = options.initAnswersPath || path.join(path.basename(bundlePath), 'runtime', 'init-answers.json');
    const promptedAnswers = canUseInteractivePrompts
        ? await collectSetupAnswersInteractively(
            targetRoot,
            initAnswersPath,
            options
        )
        : null;

    deployBundle(sourceRoot, bundlePath, options.dryRun);
    const effectiveBundlePath = resolveEffectiveBundlePath(targetRoot, sourceRoot, bundlePath, options.dryRun);
    const fallbackAnswers = getSetupAnswerDefaults(targetRoot, initAnswersPath, options);
    const answers = normalizeSetupAnswers(promptedAnswers || fallbackAnswers);
    const { assistantLanguage, assistantBrevity, sourceOfTruth } = answers;
    const resolvedInitAnswersPath = resolvePathInsideRoot(targetRoot, initAnswersPath, 'InitAnswersPath', { allowMissing: true });
    const normalizedActiveAgentFiles = getActiveAgentEntrypointFiles(answers.activeAgentFiles, sourceOfTruth);
    const previousAgentInitState = readAgentInitStateSafe(targetRoot).state;
    const preserveExistingCheckpoints = doesAgentInitStateMatchAnswers(previousAgentInitState, {
        AssistantLanguage: assistantLanguage,
        SourceOfTruth: sourceOfTruth,
        ActiveAgentFiles: normalizedActiveAgentFiles
    });

    const initAnswers = buildSetupInitAnswers(answers, promptedAnswers ? 'CLI_INTERACTIVE' : 'CLI_NONINTERACTIVE');
    if (!options.dryRun) {
        writeSetupInitAnswers(resolvedInitAnswersPath, initAnswers);
    }

    const installResult = runInstall({
        targetRoot,
        bundleRoot: effectiveBundlePath,
        assistantLanguage,
        assistantBrevity,
        sourceOfTruth,
        initAnswersPath: resolvedInitAnswersPath,
        dryRun: options.dryRun,
        previewAnswers: options.dryRun ? initAnswers : undefined,
        // A dry run has nothing to back up, and its bundle may lie outside the project.
        skipBackups: options.dryRun,
        initRunner: function (initOptions: Omit<Parameters<typeof runInit>[0], 'bundleRoot'>) {
            return runInit(Object.assign({
                bundleRoot: effectiveBundlePath,
                preserveLegacyReviewExecutionPolicyOmission: bundleHadMaterializedLiveBeforeSetup,
                preservedCompileGateCommand
            }, initOptions));
        }
    }) as Record<string, unknown>;

    let retiredSkillCopies: RetiredSkillCopyOutcome[];
    if (!options.dryRun) {
        runContractMigrations({ rootPath: targetRoot, preservedCompileGateCommand });
        // Setup keeps no rollback snapshot of live/, so this runs only after install and
        // contract migrations completed, under the setup lifecycle lock.
        retiredSkillCopies = removeShippedRetiredSkillCopies(targetRoot, effectiveBundlePath);
        writeProtectedControlPlaneManifest(targetRoot);
    } else {
        // The copies to plan for are the project's own, not the launched version's.
        retiredSkillCopies = planRetiredSkillCopyRemoval(bundlePath);
    }

    // A dry run's bundle is the launched version, which lies outside the project.
    const manifestStatus = options.skipManifestValidation
        ? 'SKIPPED'
        : checkManifest(effectiveBundlePath, options.dryRun ? effectiveBundlePath : targetRoot);

    let snapshot = getStatusSnapshot(targetRoot, initAnswersPath, undefined, { readOnly: options.dryRun });
    const verifyStatus = options.skipVerify
        ? 'SKIPPED'
        : snapshot.readyForTasks || options.runVerify || options.preserveAgentState
            ? verifySetup(targetRoot, sourceOfTruth, resolvedInitAnswersPath)
            : 'PENDING_AGENT_CONTEXT';

    const bundleVersionPath = path.join(effectiveBundlePath, 'VERSION');
    const bundleVersion = pathExists(bundleVersionPath)
        ? (readTextFile(bundleVersionPath).trim() || null)
        : null;

    if (!options.dryRun) {
        writeAgentInitState(targetRoot, buildRefreshAgentInitState({
            previousState: previousAgentInitState,
            preserveExistingCheckpoints,
            assistantLanguage,
            sourceOfTruth,
            orchestratorVersion: bundleVersion,
            activeAgentFiles: normalizedActiveAgentFiles,
            verificationPassed: options.skipVerify ? null : verifyStatus === 'PASS',
            manifestValidationPassed: options.skipManifestValidation ? null : manifestStatus === 'PASS',
            autoConfirmPrompts: options.preserveAgentState === true,
            autoAcceptRules: options.preserveAgentState === true
        }));
        snapshot = getStatusSnapshot(targetRoot, initAnswersPath);
    }

    printSetupResult(options, { manifestStatus, verifyStatus, installResult, retiredSkillCopies });
    printBanner(
        packageJson,
        options.dryRun ? 'Setup dry run' : 'Setup complete',
        options.dryRun
            ? 'Nothing was changed. Run setup without --dry-run to apply.'
            : snapshot.readyForTasks
                ? 'Workspace is ready.'
                : 'Primary setup finished. Next stage: agent initialization.',
        { versionOverride: bundleVersion || resolveWorkspaceDisplayVersion(targetRoot, packageJson.version) }
    );
    printStatus(snapshot, { heading: 'GARDA_SETUP_STATUS' });
    if (!options.dryRun && !snapshot.agentInitializationComplete) {
        printSetupHandoff(snapshot);
    }
}

// Emits GARDA_SETUP, [1/3]/[2/3]/[3/3] step markers, GARDA_SETUP_STATUS, and agent handoff if needed.
export async function handleSetup(
    commandArgv: string[],
    packageJson: PackageJsonLike,
    packageRoot: string
): Promise<void> {
    const { options: parsedOptions } = parseOptions(commandArgv, SETUP_DEFINITIONS);
    const options = parsedOptions as SetupOptions;

    if (options.help) { printHelp(packageJson); return; }
    if (options.version) { console.log(packageJson.version); return; }

    const targetRoot = normalizePathValue(options.targetRoot || '.');
    ensureDirectoryExists(targetRoot, 'Target root');
    const interactiveSetup = !options.noPrompt;
    const canUseInteractivePrompts = interactiveSetup && supportsInteractivePrompts();

    console.log('GARDA_SETUP');
    printBanner(
        packageJson,
        'Primary setup',
        setupSubtitle(canUseInteractivePrompts, interactiveSetup),
        { versionOverride: null }
    );
    console.log(`Project: ${targetRoot}`);
    console.log(`BundlePath: ${getBundlePath(targetRoot)}`);
    console.log('');
    console.log(bold('Setup Steps'));
    console.log(`  ${green('[1/3]')} Deploy bundle`);
    console.log(`  ${green('[2/3]')} Collect or reuse init answers`);
    console.log(`  ${green('[3/3]')} Run install and prepare agent handoff`);
    console.log('');

    const source = await acquireSourceRoot(options.repoUrl, options.branch, packageRoot);
    try {
        await withLifecycleOperationLockAsync(targetRoot, 'setup',
            () => runSetup(targetRoot, source.sourceRoot, options, packageJson, canUseInteractivePrompts),
            { readOnly: options.dryRun === true });
    } finally {
        source.cleanup();
    }
}
