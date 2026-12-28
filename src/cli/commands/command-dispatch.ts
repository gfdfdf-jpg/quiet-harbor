import * as fs from 'node:fs';
import * as path from 'node:path';
import { PRIMARY_PACKAGE_NAME } from '../../core/constants';
import {
    detectSourceBundleParity,
    detectSourceCheckoutRuntimeStaleness,
    findMainCheckoutWithGardaWorkspace
} from '../../validators/workspace-layout';
import { quoteCommandValue } from '../../core/command-quoting';
import { evaluateOfflinePolicy } from '../../policy/offline-mode';
import { EXIT_VALIDATION_FAILURE } from '../exit-codes';
import { isFailedValidationResult } from './shared-command-utils';
import type { PackageJsonLike } from './cli-types';
import {
    buildParityHelpText,
    isHelpOnlyRequest,
    isMissingDeployedBundleOnlyParityBlock,
    printCommandHelpIfRequested,
    printHelpCommand,
    unknownCliCommand
} from './dispatch/help-routing';
import { hasRemoteSourceOverride, resolveCommandParityPolicy, type CommandParityPolicy } from './dispatch/parity-policy';

export interface DispatchCliCommandOptions {
    commandName: string;
    commandArgv: string[];
    packageJson: PackageJsonLike;
    packageRoot: string;
    globalFlags: {
        offline: boolean;
        forceNetwork: boolean;
    };
}

/** An install preview from the complete local package needs no network; otherwise returns why offline install stays blocked. */
function findOfflineInstallBlocker(commandArgv: string[], packageRoot: string): string | null {
    if (!commandArgv.includes('--dry-run')) return 'Offline install runs only as --dry-run from the local package.';
    if (hasRemoteSourceOverride(commandArgv)) return 'Offline install cannot fetch a --repo-url or --branch source.';
    const missing = ['VERSION', 'template'].filter((name) => !fs.existsSync(path.join(packageRoot, name)));
    return missing.length > 0 ? `The local package is missing ${missing.join(', ')}.` : null;
}

function assertOfflinePolicyAllows({ commandName, commandArgv, packageRoot, globalFlags }: DispatchCliCommandOptions): void {
    const offlinePolicy = evaluateOfflinePolicy({
        offlineFlag: globalFlags.offline,
        offlineEnv: process.env.GARDA_OFFLINE,
        forceNetwork: globalFlags.forceNetwork,
        commandName
    });
    if (offlinePolicy.blocked) {
        const installBlocker = commandName === 'install' ? findOfflineInstallBlocker(commandArgv, packageRoot) : '';
        if (installBlocker !== null) throw new Error(`${offlinePolicy.reason} ${installBlocker}`.trim());
    }
}

function assertCheckoutHoldsGardaWorkspace(repoRoot: string): void {
    const main = findMainCheckoutWithGardaWorkspace(repoRoot);
    if (main) {
        throw new Error('PARITY_BLOCKED\nThis linked Git worktree has no Garda workspace. '
            + 'The main checkout holds the task queue, rules and deployed bundle. '
            + 'Run the task from that checkout.\n'
            + `Change to the checkout that holds the Garda workspace: cd ${quoteCommandValue(main.replace(/\\/gu, '/'))}`);
    }
}

async function enforceSourceBundleParity(
    parityPolicy: CommandParityPolicy,
    { commandName, commandArgv, packageJson }: DispatchCliCommandOptions
): Promise<void> {
    const parityRoot = parityPolicy.root;
    const parityResult = detectSourceBundleParity(parityRoot);
    if (!parityResult.isStale
        || (isHelpOnlyRequest(commandArgv) && isMissingDeployedBundleOnlyParityBlock(parityResult.violations))) {
        return;
    }
    const { buildParityBlockedCommandText, buildParityWarningCommandText } = await import('./cli-help-output');
    const report = {
        commandName,
        violations: parityResult.violations,
        remediation: parityResult.remediation || `Run "npm run build" then "npx ${PRIMARY_PACKAGE_NAME} setup".`,
        parityRoot,
        policyMode: parityPolicy.mode,
        policyReason: parityPolicy.reason
    };
    if (parityPolicy.mode === 'block') {
        throw new Error(buildParityBlockedCommandText({
            ...report,
            helpText: buildParityHelpText(commandName, commandArgv, packageJson, parityRoot)
        }));
    }
    console.error(buildParityWarningCommandText(report));
}

function warnAboutStaleSourceRuntime(repoRoot: string): void {
    const runtimeStaleness = detectSourceCheckoutRuntimeStaleness(repoRoot);
    if (runtimeStaleness.isStale) {
        console.error(
            [
                'Source Runtime Warning: source checkout generated runtime may be stale.',
                ...runtimeStaleness.violations.map((violation) => `- ${violation}`),
                `Remediation: ${runtimeStaleness.remediation || 'Run "npm run build" before continuing gate execution.'}`
            ].join('\n')
        );
    }
}

function applyValidationExitCode(result: unknown): void {
    if (isFailedValidationResult(result)) {
        process.exitCode = EXIT_VALIDATION_FAILURE;
    }
}

export async function dispatchCliCommand(options: DispatchCliCommandOptions): Promise<void> {
    const { commandName, commandArgv, packageJson } = options;
    const isIntrospection = commandArgv.some((arg) => arg === '--help' || arg === '-h' || arg === '--version' || arg === '-v');
    const isNextStepNavigatorCommand = commandName === 'next-step'
        || (commandName === 'gate' && String(commandArgv[0] || '').trim() === 'next-step');

    if (commandName === 'help') {
        printHelpCommand(commandArgv, packageJson);
        return;
    }

    if (!isIntrospection) assertOfflinePolicyAllows(options);

    const parityPolicy = resolveCommandParityPolicy(commandName, commandArgv);
    if (!isIntrospection && (isNextStepNavigatorCommand || commandName === 'task' || commandName === 'gate')) {
        assertCheckoutHoldsGardaWorkspace(parityPolicy.root);
    }
    if (parityPolicy.mode !== 'skip') {
        await enforceSourceBundleParity(parityPolicy, options);
        if (!isIntrospection && (commandName === 'gate' || commandName === 'next-step') && !isNextStepNavigatorCommand) {
            warnAboutStaleSourceRuntime(parityPolicy.root);
        }
    }

    if (printCommandHelpIfRequested(commandName, commandArgv)) {
        return;
    }

    await runCliCommand(options);
}

async function runCliCommand({ commandName, commandArgv, packageJson, packageRoot }: DispatchCliCommandOptions): Promise<void> {
    switch (commandName) {
        case 'setup': {
            const { handleSetup } = await import('./setup');
            await handleSetup(commandArgv, packageJson, packageRoot);
            return;
        }
        case 'agent-init': {
            const { handleAgentInit } = await import('./agent-init');
            const result = handleAgentInit(commandArgv, packageJson);
            if (result && !result.readyForTasks && !result.memoryStepPassed) {
                process.exitCode = EXIT_VALIDATION_FAILURE;
            }
            return;
        }
        case 'preprompt': {
            const { handlePreprompt } = await import('./preprompt-command');
            handlePreprompt(commandArgv, packageJson);
            return;
        }
        case 'compact': {
            const { handleCompact } = await import('./compact-command');
            await handleCompact(commandArgv);
            return;
        }
        case 'next-step': {
            const { handleGate } = await import('./gate-command');
            await handleGate(['next-step', ...commandArgv]);
            return;
        }
        case 'status': {
            const { handleStatus } = await import('./status-command');
            handleStatus(commandArgv, packageJson);
            return;
        }
        case 'doctor': {
            const { handleDoctor } = await import('./status-command');
            handleDoctor(commandArgv, packageJson);
            return;
        }
        case 'debug': {
            const { handleDebug } = await import('./debug-command');
            handleDebug(commandArgv, packageJson);
            return;
        }
        case 'stats': {
            const { handleStats } = await import('./debug-command');
            handleStats(commandArgv, packageJson);
            return;
        }
        case 'task': {
            const { handleTask } = await import('./task-command');
            await handleTask(commandArgv, packageJson);
            return;
        }
        case 'html': {
            const { handleHtml } = await import('./html-command');
            handleHtml(commandArgv, packageJson);
            return;
        }
        case 'ui': {
            const { handleUi } = await import('./ui-command');
            await handleUi(commandArgv, packageJson);
            return;
        }
        case 'on':
        case 'off': {
            const { handleSwitchMode } = await import('./switch-command');
            handleSwitchMode(commandName, commandArgv, packageJson);
            return;
        }
        case 'bootstrap': {
            const { handleBootstrap } = await import('./bootstrap');
            await handleBootstrap(commandArgv, packageJson, packageRoot);
            return;
        }
        case 'install': {
            const { handleInstall } = await import('./workspace-command');
            await handleInstall(commandArgv, packageJson, packageRoot);
            return;
        }
        case 'init': {
            const { handleInit } = await import('./workspace-command');
            handleInit(commandArgv, packageJson);
            return;
        }
        case 'reinit': {
            const { handleReinit } = await import('./workspace-maintenance-command');
            await handleReinit(commandArgv, packageJson);
            return;
        }
        case 'update': {
            const { handleUpdate } = await import('./update-command');
            await handleUpdate(commandArgv, packageJson);
            return;
        }
        case 'rollback': {
            const { handleRollback } = await import('./update-command');
            await handleRollback(commandArgv, packageJson);
            return;
        }
        case 'backup': {
            const { handleBackup } = await import('./backup-command');
            await handleBackup(commandArgv, packageJson);
            return;
        }
        case 'uninstall': {
            const { handleUninstall } = await import('./workspace-maintenance-command');
            handleUninstall(commandArgv, packageJson);
            return;
        }
        case 'cleanup': {
            const { handleCleanup } = await import('./workspace-maintenance-command');
            await Promise.resolve(handleCleanup(commandArgv, packageJson));
            return;
        }
        case 'repair': {
            const { handleRepair } = await import('./repair-command');
            handleRepair(commandArgv, packageJson);
            return;
        }
        case 'gc':
        case 'clean': {
            const { handleGc } = await import('./workspace-maintenance-command');
            handleGc(commandArgv, packageJson);
            return;
        }
        case 'verify': {
            const { handleVerify } = await import('./validate-command');
            handleVerify(commandArgv, packageJson);
            return;
        }
        case 'check-update': {
            const { handleCheckUpdate } = await import('./update-command');
            await handleCheckUpdate(commandArgv, packageJson);
            return;
        }
        case 'skills': {
            const { handleSkills } = await import('./skills');
            applyValidationExitCode(handleSkills(commandArgv, packageJson));
            return;
        }
        case 'review-capabilities': {
            const { handleReviewCapabilities } = await import('./review-capabilities-command');
            applyValidationExitCode(handleReviewCapabilities(commandArgv, packageJson));
            return;
        }
        case 'review-catalog': {
            const { handleReviewCatalog } = await import('./review-catalog-command');
            applyValidationExitCode(handleReviewCatalog(commandArgv, packageJson));
            return;
        }
        case 'templates': {
            const { handleTemplates } = await import('./templates-command');
            applyValidationExitCode(handleTemplates(commandArgv, packageJson));
            return;
        }
        case 'profile': {
            const { handleProfile } = await import('./profile');
            applyValidationExitCode(await Promise.resolve(handleProfile(commandArgv, packageJson)));
            return;
        }
        case 'workflow': {
            const { handleWorkflow } = await import('./workflow-command');
            applyValidationExitCode(handleWorkflow(commandArgv, packageJson));
            return;
        }
        case 'diff-managed': {
            const { handleDiffManaged } = await import('./debug-command');
            handleDiffManaged(commandArgv, packageJson);
            return;
        }
        case 'gate': {
            const { handleGate } = await import('./gate-command');
            await handleGate(commandArgv);
            return;
        }
        default:
            throw new Error(unknownCliCommand(commandName));
    }
}
