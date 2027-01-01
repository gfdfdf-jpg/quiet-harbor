import * as path from 'node:path';
import {
    getBundleCliCommand,
    getSourceCliCommand,
    isBundleRootLike,
    resolveBundleNameForTarget
} from '../../core/constants';
import { isOrchestratorSourceCheckout } from '../../gates/shared/helpers';
import { bold, cyan, dim, green } from './cli-colors';
import { getTaskIdSyntaxMistake, TASK_ID_POSITIONAL_RE } from './gate-command-arguments';
import { describeUnknownCommand } from './cli-parsing';
import { buildGateHelpEntries, TASK_ID_PLACEHOLDER, type GateHelpEntry } from './gate-help-catalog';

interface GateHelpCatalogContext {
    bundleName: string;
    cliPrefix: string;
}

export interface GateHelpInfo {
    summary: string;
    usage: readonly string[];
}

function buildCliPrefix(repoRoot: string): string {
    return isOrchestratorSourceCheckout(repoRoot)
        ? getSourceCliCommand()
        : getBundleCliCommand(resolveBundleNameForTarget(repoRoot));
}

function resolveGateHelpRepoRoot(startDir: string): string {
    let current = path.resolve(startDir);
    for (let index = 0; index < 20; index += 1) {
        if (isOrchestratorSourceCheckout(current)) {
            return current;
        }
        const bundleRoot = path.join(current, resolveBundleNameForTarget(current));
        if (isBundleRootLike(bundleRoot)) {
            return current;
        }
        const parent = path.dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }
    return path.resolve(startDir);
}

function buildGateHelpCatalogContext(repoRoot: string): GateHelpCatalogContext {
    return {
        bundleName: resolveBundleNameForTarget(repoRoot),
        cliPrefix: buildCliPrefix(repoRoot)
    };
}

function getGateHelpEntries(repoRoot: string): Readonly<Record<string, GateHelpEntry>> {
    const { bundleName, cliPrefix } = buildGateHelpCatalogContext(repoRoot);
    return buildGateHelpEntries(cliPrefix, bundleName);
}

function resolveSuggestedCommand(entry: GateHelpEntry, mistakenTaskId: string | null): string {
    const taskId = mistakenTaskId && TASK_ID_POSITIONAL_RE.test(mistakenTaskId)
        ? mistakenTaskId
        : TASK_ID_PLACEHOLDER;
    return entry.usage[0].split(TASK_ID_PLACEHOLDER).join(taskId);
}

export function buildGateCommandOverviewText(repoRoot = process.cwd()): string {
    const { styleHelpCommandLine } = require('./cli-help-output') as typeof import('./cli-help-output');
    const resolvedRepoRoot = resolveGateHelpRepoRoot(repoRoot);
    const { cliPrefix } = buildGateHelpCatalogContext(resolvedRepoRoot);
    return [
        'GARDA_COMMAND_HELP',
        cyan('gate'),
        dim('Run an agent gate or helper command.'),
        '',
        bold('Usage'),
        `  ${styleHelpCommandLine(`${cliPrefix} gate <gate-name> [options]`)}`,
        `  ${styleHelpCommandLine(`${cliPrefix} gate <gate-name> --help`)}`,
        '',
        bold('Options'),
        `  ${styleHelpCommandLine('-h --help')}     ${dim('Show gate or command help and exit.')}`,
        '',
        bold('Hints'),
        `  ${dim('Use per-gate help to inspect exact syntax before execution.')}`,
        '',
        bold('Examples'),
        `  ${green(`${cliPrefix} gate enter-task-mode --task-id "<task-id>" --entry-mode "EXPLICIT_TASK_EXECUTION" --task-summary "<task summary>" --provider "Codex" --repo-root "."`)}`,
        '',
        bold('Available gates'),
        ...Object.keys(getGateHelpEntries(resolvedRepoRoot)).sort().map(name => `  ${name === 'full-suite-validation' ? 'task-test-validation (alias: full-suite-validation)' : name}`)
    ].join('\n');
}

export function buildGateHelpText(gateName: string, repoRoot = process.cwd(), topLevel = false): string {
    const { formatDefinedOptions, formatUsageOptions, styleHelpCommandLine } = require('./cli-help-output') as typeof import('./cli-help-output');
    const entry = getGateHelpEntry(gateName, repoRoot);
    const usage = topLevel ? entry.usage.map(line => line.replace('gate next-step', 'next-step')) : entry.usage;
    const definitions = gateName === 'run-intermediate-command'
        ? (require('./gate-task-handlers') as typeof import('./gate-task-handlers')).RUN_INTERMEDIATE_COMMAND_DEFINITIONS
        : null;
    return [
        'GARDA_COMMAND_HELP',
        cyan(topLevel ? gateName : `gate ${gateName === 'full-suite-validation' ? 'task-test-validation' : gateName}`),
        dim(entry.summary),
        '',
        bold('Usage'),
        ...usage.map((line) => `  ${styleHelpCommandLine(line)}`),
        '',
        bold('Options'),
        `  ${styleHelpCommandLine('-h --help')}     ${dim('Show this gate help and exit.')}`,
        ...(definitions ? formatDefinedOptions(definitions) : formatUsageOptions(usage)),
        '',
        bold('Example'),
        `  ${green(usage[0].replaceAll(TASK_ID_PLACEHOLDER, 'T-006'))}`
    ].join('\n');
}

export function getGateHelpEntry(gateName: string, repoRoot = process.cwd()): GateHelpInfo {
    const resolvedRepoRoot = resolveGateHelpRepoRoot(repoRoot);
    const entries = getGateHelpEntries(resolvedRepoRoot);
    const key = gateName === 'task-test-validation' ? 'full-suite-validation' : gateName;
    const entry = Object.hasOwn(entries, key) ? entries[key] : null;
    if (!entry) {
        throw new Error(describeUnknownCommand(gateName, [...Object.keys(entries), 'task-test-validation'], 'garda gate', 'Unknown gate'));
    }
    return {
        summary: entry.summary,
        usage: [...entry.usage]
    };
}

export function buildTaskIdSyntaxRemediationMessage(
    gateName: string,
    gateArgv: readonly string[],
    repoRoot = process.cwd()
): string | null {
    const mistake = getTaskIdSyntaxMistake(gateArgv);
    if (!mistake || (gateName === 'next-step' && mistake.kind === 'positional')) {
        return null;
    }
    const resolvedRepoRoot = resolveGateHelpRepoRoot(repoRoot);
    const entry = getGateHelpEntries(resolvedRepoRoot)[gateName];
    if (!entry || !entry.taskIdRemediation) {
        return null;
    }
    const mistakenToken = mistake.kind === 'flag'
        ? '--task'
        : (mistake.taskId || TASK_ID_PLACEHOLDER);
    const explanation = mistake.kind === 'flag'
        ? `Unknown option: ${mistakenToken}. Canonical task-id syntax for '${gateName}' uses '--task-id', not '--task'.`
        : `Unexpected positional argument: ${mistakenToken}. Canonical task-id syntax for '${gateName}' requires '--task-id "<task-id>"', not a positional task id.`;
    return [
        explanation,
        `Suggested command: ${resolveSuggestedCommand(entry, mistake.taskId)}`
    ].join(' ');
}
