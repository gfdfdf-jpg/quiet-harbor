import type { PackageJsonLike } from '../cli-types';
import { buildGateCommandOverviewText, buildGateHelpText } from '../gate-command-help';
import { COMMAND_SUMMARY } from '../cli-constants';
import { describeUnknownCommand } from '../cli-parsing';

function isHelpFlag(argument: string): boolean {
    return argument === '--help' || argument === '-h';
}

function isHelpSubcommand(commandArgv: string[]): boolean {
    return String(commandArgv[0] || '').trim().toLowerCase() === 'help';
}

function hasHelpFlag(commandArgv: string[]): boolean {
    return commandArgv.some((argument) => isHelpFlag(argument));
}

export function isHelpOnlyRequest(commandArgv: string[]): boolean {
    return isHelpSubcommand(commandArgv) || hasHelpFlag(commandArgv);
}

function isMissingBundleDirectoryViolation(violation: string): boolean {
    return /^Bundle invariant violation: Bundle directory '[^']+' is missing\.$/.test(violation);
}

function isMissingBundleContentViolation(violation: string): boolean {
    return /^Bundle invariant violation: Required bundle (?:file|inventory) '[^']+' is missing\.$/.test(violation);
}

export function isMissingDeployedBundleOnlyParityBlock(violations: readonly string[]): boolean {
    return violations.length > 0
        && violations.every((violation) => violation.startsWith('Bundle invariant violation: '))
        && (
            violations.some(isMissingBundleDirectoryViolation)
            || violations.every(isMissingBundleContentViolation)
        );
}

export function printHelpCommand(commandArgv: string[], packageJson: PackageJsonLike): void {
    const [name, ...args] = commandArgv;
    if (!name || (name.startsWith('-') && !isHelpFlag(name))) {
        const { printHelp } = require('../cli-help-output') as typeof import('../cli-help-output');
        printHelp(packageJson);
        return;
    }
    // `help help <command>`, `help --help <command>` and `--help <command>` name the same command help.
    if (isHelpFlag(name) || name === 'help') {
        printHelpCommand(args, packageJson);
        return;
    }
    const help = commandHelpText(name, args);
    if (!help) throw new Error(unknownCliCommand(name));
    console.log(help);
}

export function unknownCliCommand(name: string): string {
    return describeUnknownCommand(name, new Set(['help', 'clean', ...COMMAND_SUMMARY.map(([command]) => command.split(' ')[0])]));
}

function commandHelpText(name: string, args: string[], repoRoot?: string): string | null {
    const { buildCommandHelpText, buildDefinedCommandHelpText: defined, isKnownCommandHelpName } =
        require('../cli-help-output') as typeof import('../cli-help-output');
    const action = args.find(arg => arg !== 'help' && !isHelpFlag(arg))?.toLowerCase();
    switch (name) {
        case 'gate':
            return action && !action.startsWith('-') ? buildGateHelpText(action, repoRoot) : buildGateCommandOverviewText(repoRoot);
        case 'next-step':
            return buildGateHelpText('next-step', repoRoot, true);
        case 'compact': {
            const { COMPACT_HELP } = require('../compact-command') as typeof import('../compact-command');
            return `GARDA_COMMAND_HELP\ncompact\n\nUsage\n  ${COMPACT_HELP}\n\nExample\n  garda compact git status --task-id T-006`;
        }
        case 'setup':
            return defined(name, 'setup [options]', 'setup --target-root "."', require('../setup').SETUP_DEFINITIONS);
        case 'bootstrap':
            return defined(name, 'bootstrap [destination] [options]', 'bootstrap', require('../bootstrap').BOOTSTRAP_DEFINITIONS);
        case 'install':
            return defined(name, 'install [options]', 'install --target-root "."', require('../workspace-command').installDefinitions);
        case 'init':
            return defined(name, 'init [options]', 'init --target-root "."', require('../workspace-command').initDefinitions);
        case 'reinit':
            return defined(name, 'reinit [options]', 'reinit --target-root "."', require('../workspace-maintenance-command').reinitDefinitions);
        case 'verify':
            return defined(name, 'verify [options]', 'verify --target-root "."', require('../validate-command').verifyDefinitions);
        case 'diff-managed':
            return defined(name, 'diff-managed [options]', 'diff-managed --target-root "."', require('../debug-command').diffDefinitions);
        case 'preprompt':
            return (require('../preprompt-command') as typeof import('../preprompt-command')).buildPrepromptHelpText();
        case 'update':
            if (action === 'git') {
                return defined('update git', 'update git [options]', 'update git --check-only', require('../update-command').updateGitDefinitions);
            }
            break;
    }
    return isKnownCommandHelpName(name) ? buildCommandHelpText(name) : null;
}

export function printCommandHelpIfRequested(commandName: string, commandArgv: string[]): boolean {
    if (!isHelpOnlyRequest(commandArgv)) return false;
    // Let gate parsing distinguish a help flag from a literal value such as --command --help.
    if (commandName === 'gate' && !isHelpSubcommand(commandArgv)) return false;
    const help = commandHelpText(commandName, commandArgv);
    if (!help) return false;
    console.log(help);
    return true;
}

export function buildParityHelpText(commandName: string, commandArgv: string[], packageJson: PackageJsonLike, parityRoot: string): string {
    if (commandName === 'gate' || commandName === 'next-step') {
        const gateName = commandName === 'next-step'
            ? 'next-step'
            : String(commandArgv[0] || '').trim();
        if (!gateName || gateName.startsWith('-')) {
            return buildGateCommandOverviewText(parityRoot);
        }
        try {
            return buildGateHelpText(gateName, parityRoot);
        } catch {
            return buildGateCommandOverviewText(parityRoot);
        }
    }
    const { buildHelpText } = require('../cli-help-output') as typeof import('../cli-help-output');
    return commandHelpText(commandName, commandArgv, parityRoot) ?? buildHelpText(packageJson);
}
