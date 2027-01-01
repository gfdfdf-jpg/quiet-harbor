import { WORKFLOW_SET_CONFIRMATION_EXAMPLE } from '../../core/workflow-command-guidance';
import {
    ALL_CLI_NAMES,
    PRIMARY_CLI_NAME,
    PRIMARY_PACKAGE_NAME,
    PRODUCT_ACRONYM,
    PRODUCT_ACRONYM_EXPANSION,
    PRODUCT_NAME
} from '../../core/constants';
import { buildDefaultRetentionPolicy, RETENTION_POLICY_DEFAULTS } from '../../lifecycle/cleanup/cleanup-defaults';
import { bold, cyan, dim, green, padRight, red, yellow } from './cli-colors';
import { COMMAND_SUMMARY } from './cli-constants';
import type { OptionDefinitions } from './cli-parsing';
import type { PackageJsonLike } from './cli-types';
import { UNGUARDED_COMMAND_HELP, type CommandHelpDescriptor, type UnguardedCommandHelpName } from './unguarded-command-help-catalog';
import { WORKFLOW_SET_DEFINITIONS } from './workflow/workflow-command-types';

export type { CommandHelpDescriptor } from './unguarded-command-help-catalog';

export function printCommandSummary(): void {
    for (const line of buildCommandSummaryLines()) {
        console.log(line);
    }
}

export function buildCommandSummaryLines(): string[] {
    const lines = [bold('Available Commands')];
    for (const [name, description] of COMMAND_SUMMARY) {
        lines.push(`  ${cyan(padRight(name, 10))} ${dim(description)}`);
    }
    return lines;
}

export type GuardedCommandHelpName = 'agent-init' | 'skills' | 'review-capabilities' | 'review-catalog' | 'templates' | 'profile' | 'workflow';
export type CommandHelpName = GuardedCommandHelpName | UnguardedCommandHelpName;

export const COMMAND_HELP: Readonly<Record<CommandHelpName, CommandHelpDescriptor>> = Object.freeze({
    'agent-init': Object.freeze({
        summary: 'Finalize mandatory agent onboarding after AGENT_INIT_PROMPT work is complete.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} agent-init [--active-agent-files "<file1>,<file2>"] --project-rules-updated true|false --skills-prompted true|false [--ordinary-doc-paths "<path-or-glob,...>"] [--target-root PATH] [--bundle-root PATH] [--init-answers-path PATH]`,
            `${PRIMARY_CLI_NAME} status`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} agent-init --project-rules-updated true --skills-prompted true --ordinary-doc-paths "CHANGELOG.md,docs/plan.md"`
        ]),
        hints: Object.freeze([
            'This command has no subcommands and requires explicit completion flags.',
            'Complete the AGENT_INIT_PROMPT style-policy question before running this command; final answer tokens remain exactly default or custom.',
            'Complete the specialist-skills yes/no question before running this command; --skills-prompted true means the question was shown, even when the user declined extra skills.',
            '--skills-prompted false means the question is still incomplete and keeps readiness blocked.',
            'Confirm --ordinary-doc-paths only after explaining they are auditable planning/status/changelog/product doc routing hints, not a global ignore list or a way to hide files.',
            'Use status first if you need to confirm whether agent-init is still required.'
        ])
    }),
    skills: Object.freeze({
        summary: 'List, suggest, add, remove, validate, and scan local skills.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} skills [list] [--target-root PATH] [--bundle-root PATH]`,
            `${PRIMARY_CLI_NAME} skills suggest --task-text "<task summary>" [--changed-path src/<file>] [--limit N]`,
            `${PRIMARY_CLI_NAME} skills add <pack-id> | remove <pack-id> | validate`,
            `${PRIMARY_CLI_NAME} skills scan <path> [--strict]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} skills`,
            `${PRIMARY_CLI_NAME} skills suggest --task-text "Improve parity-blocked command discoverability"`
        ]),
        hints: Object.freeze([
            'Default mode: skills with no subcommand behaves like skills list.',
            'Scan reads bounded local skill inputs without executing them. HIGH findings exit 1; --strict also fails on MEDIUM.',
            'A clean scan reports no known red flags; scanning grants no execution or risk acceptance.'
        ])
    }),
    'review-capabilities': Object.freeze({
        summary: 'Show, enable, and disable repo-local optional review capabilities.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} review-capabilities [show|list] [--target-root PATH] [--bundle-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} review-capabilities enable <api|test|performance|infra|dependency> [<capability> ...]`,
            `${PRIMARY_CLI_NAME} review-capabilities disable <api|test|performance|infra|dependency> [<capability> ...]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} review-capabilities`,
            `${PRIMARY_CLI_NAME} review-capabilities list`,
            `${PRIMARY_CLI_NAME} review-capabilities enable api test`
        ]),
        hints: Object.freeze([
            'Default mode: review-capabilities with no subcommand behaves like review-capabilities show.',
            'The list alias behaves like review-capabilities show.'
        ])
    }),
    'review-catalog': Object.freeze({
        summary: 'Inspect and safely manage review lanes, profile policy, and review dependencies.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} review-catalog [list|validate] [--target-root PATH] [--bundle-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} review-catalog <show|explain> <review-id> [--profile NAME] [--json]`,
            `${PRIMARY_CLI_NAME} review-catalog create <review-id> --display-label LABEL --skill-id ID --trigger-mode <manual|signals> --coverage-category ID --role-id ID [--signal-id ID] [--focus-tag TAG]`,
            `${PRIMARY_CLI_NAME} review-catalog update <review-id> [--display-label LABEL] [--skill-id ID] [--trigger-mode <manual|signals>] [--signal-id ID] [--coverage-category ID] [--role-id ID] [--focus-tag TAG]`,
            `${PRIMARY_CLI_NAME} review-catalog <enable|disable> <review-id>`,
            `${PRIMARY_CLI_NAME} review-catalog profile-bind <review-id> --profile NAME --state <disabled|auto|required>`,
            `${PRIMARY_CLI_NAME} review-catalog dependency <review-id> --profile NAME (--depends-on ID | --clear-dependencies)`,
            `${PRIMARY_CLI_NAME} review-catalog migrate [--target-root PATH] [--bundle-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} review-catalog migrate --confirm --expected-state-sha256 SHA256 --expected-plan-sha256 SHA256 --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>"`,
            `${PRIMARY_CLI_NAME} review-catalog migrate --apply --expected-state-sha256 SHA256 --expected-plan-sha256 SHA256 --confirmation-receipt-sha256 SHA256`,
            `${PRIMARY_CLI_NAME} review-catalog <mutation> <review-id> <same mutation options> --confirm --expected-state-sha256 SHA256 --expected-plan-sha256 SHA256 --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>"`,
            `${PRIMARY_CLI_NAME} review-catalog <mutation> <review-id> <same mutation options> --apply --expected-state-sha256 SHA256 --expected-plan-sha256 SHA256 --confirmation-receipt-sha256 SHA256`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} review-catalog list --target-root "."`,
            `${PRIMARY_CLI_NAME} review-catalog explain architecture --profile balanced --target-root "."`,
            `${PRIMARY_CLI_NAME} review-catalog migrate --target-root "."`,
            `${PRIMARY_CLI_NAME} review-catalog create architecture --display-label "Architecture review" --skill-id architecture-review --trigger-mode signals --signal-id architecture --coverage-category maintainability --role-id architecture-reviewer --target-root "."`,
            `${PRIMARY_CLI_NAME} review-catalog enable architecture --confirm --expected-state-sha256 "<state-sha256>" --expected-plan-sha256 "<plan-sha256>" --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>" --target-root "."`,
            `${PRIMARY_CLI_NAME} review-catalog enable architecture --apply --expected-state-sha256 "<state-sha256>" --expected-plan-sha256 "<plan-sha256>" --confirmation-receipt-sha256 "<receipt-sha256>" --target-root "."`
        ]),
        hints: Object.freeze([
            'A missing catalog remains legacy-compatible: the built-in review lanes and canonical verdict tokens still apply.',
            'Migration is explicit and preview-only by default. It materializes normalized catalog/profile/capability config only after a separate confirmation and apply.',
            'Migration retains legacy capability choices and review execution mode, proves behavioral parity, and is idempotent after normalization.',
            'Custom lanes are disabled by default. Raw prompt bodies and verdict-token overrides are not accepted.',
            'Mutation commands default to preview and affect future task snapshots only. Repeat the same mutation options for each later phase.',
            'The separate --confirm phase requires fresh operator confirmation and the preview state/plan hashes; it returns a one-time confirmation receipt.',
            'The separate --apply phase requires the same preview hashes and confirmation receipt; self-confirmation flags are rejected during apply.'
        ])
    }),
    templates: Object.freeze({
        summary: 'Show, validate, and manage user-owned message template overrides.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} templates [list] [--target-root PATH] [--bundle-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} templates show --template final-report|commit-message|reviewer-prompt [--json]`,
            `${PRIMARY_CLI_NAME} templates path --template final-report|commit-message|reviewer-prompt`,
            `${PRIMARY_CLI_NAME} templates edit --template final-report|commit-message|reviewer-prompt`,
            `${PRIMARY_CLI_NAME} templates validate [--template final-report|commit-message|reviewer-prompt] [--json]`,
            `${PRIMARY_CLI_NAME} templates reset --template final-report|commit-message|reviewer-prompt`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} templates list`,
            `${PRIMARY_CLI_NAME} templates show --template final-report`,
            `${PRIMARY_CLI_NAME} templates edit --template commit-message`,
            `${PRIMARY_CLI_NAME} templates validate`
        ]),
        hints: Object.freeze([
            'Default mode: templates with no subcommand behaves like templates list.',
            'User overrides may change wording, but effective templates preserve protected workflow sections and required placeholders.',
            'The edit action creates or reports the user-owned override path; it does not open an interactive editor.'
        ])
    }),
    profile: Object.freeze({
        summary: 'List, switch, create, delete, validate, and guard workspace profile policies.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} profile [current|list|validate] [--target-root PATH] [--bundle-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} profile use <name>`,
            `${PRIMARY_CLI_NAME} profile create <name> [--description TEXT] [--depth 1|2|3] [--copy-from <existing>]`,
            `${PRIMARY_CLI_NAME} profile delete <name>`,
            `${PRIMARY_CLI_NAME} profile policy preview <name> [--preset soft|balanced|strict|custom | --copy-from <source> | --reset] [--critical fix_now] [--high ACTION] [--medium ACTION] [--low ACTION] [--residual-risk ACTION] [--fix-all-on-blocking true|false] [--try-follow-up-delta true|false] [--json]`,
            `${PRIMARY_CLI_NAME} profile policy apply <name> <same policy options as preview> --expected-policy-sha256 <sha256> --expected-plan-sha256 <sha256> --expected-config-sha256 <sha256> --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>"`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} profile`,
            `${PRIMARY_CLI_NAME} profile use balanced`,
            `${PRIMARY_CLI_NAME} profile policy preview balanced --preset strict --json`
        ]),
        hints: Object.freeze([
            'Default mode: profile with no subcommand behaves like profile current.',
            'Profile policy apply changes future task snapshots only and requires hashes from a fresh preview plus operator confirmation.'
        ])
    }),
    workflow: Object.freeze({
        options: () => WORKFLOW_SET_DEFINITIONS,
        summary: 'Show and set repo-local workflow config.',
        usage: Object.freeze([
            `${PRIMARY_CLI_NAME} workflow set --task-test-command "<command that runs only this task's tests and required regressions>" --task-id "<task-id>" --reason "<task behavior>" --focused-required-test-path "<test path>" [--focused-required-test-path "<test path>" ...] [--target-root PATH]`,
            `${PRIMARY_CLI_NAME} workflow set --task-test-report-files '[{"path":"reports/suite.xml","max_bytes":1048576}]' ${WORKFLOW_SET_CONFIRMATION_EXAMPLE} [--target-root PATH]`,
            `${PRIMARY_CLI_NAME} workflow [show] [--target-root PATH] [--bundle-root PATH] [--json]`,
            `${PRIMARY_CLI_NAME} workflow set [options]`
        ]),
        examples: Object.freeze([
            `${PRIMARY_CLI_NAME} workflow`,
            `${PRIMARY_CLI_NAME} workflow set --compile-gate-command "<compile/build/type-check command>" ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --baseline-checks '["node docs/validate-plan.mjs"]' ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --task-tests on ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --task-test-enabled true --task-test-command "npm test" ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --task-test-timeout-ms 3600000 ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --task-test-timeout-blocker true --task-test-timeout-retry-count 1 ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --task-test-placement before_test_review ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --review-execution-policy strict_sequential ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --no-delegate true|false ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --scope-budget on --scope-budget-warn-changed-lines 2000 --scope-budget-block-changed-lines 5000 ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --scope-budget-warn-review-tokens 50000 --scope-budget-block-review-tokens 100000 ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --review-cycle-enabled true --review-cycle-max-total-non-test-reviews 30 ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --review-cycle-auto-split on ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --project-memory on --project-memory-mode update ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --task-reset on ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --optional-checks on ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --optional-checks-review-failure-cadence-interval 3 ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --optional-check-rule-id custom_focus --optional-check-rule-title "Custom focus" --optional-check-rule-prompt "Check the custom concern." --optional-check-rule-enabled true ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --optional-check-rule-id custom_focus --optional-check-rule-exclude-test-only true ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --optional-skill-selection-mode mandatory ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --garda-self-guard on`,
            `${PRIMARY_CLI_NAME} workflow set --garda-self-guard off ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`,
            `${PRIMARY_CLI_NAME} workflow set --local-commit on ${WORKFLOW_SET_CONFIRMATION_EXAMPLE}`
        ]),
        hints: Object.freeze([
            'Default mode: workflow with no subcommand behaves like workflow show.',
            'compile_gate.command is the executable compile-gate source; unconfigured workspaces fail closed instead of falling back to 40-commands.md.',
            'Compile-gate command changes must stay compile/build/type-check commands and must not match the selected task test command.',
            'Task test timeout blocker controls whether repeated timeout evidence blocks task progress; timeout retry count controls same-scope retries before blocker handling. --task-test-timeout-ms sets the overall task test command ceiling (default 900000 ms); raise it when the selected task tests legitimately run longer.',
            'Review execution policy modes: parallel_all, test_after_code, code_first_optional, strict_sequential.',
            'Scope budget guard uses tiered warning and blocking thresholds; legacy --scope-budget-max-* and --scope-budget-action flags remain accepted for old automation.',
            'Legacy --scope-budget-action only controls how max_* values map to warn_* or block_* thresholds; explicit block_* thresholds still block in every mode.',
            'Scope budget guard warnings allow continuation; blocking thresholds move oversized tasks to split-required before compile/review loops.',
            'Review cycle guard can block runaway non-test review attempts; fresh defaults allow 10 failed non-test reviews (× 1.5, rounded up, in parallel review modes: all except strict_sequential) and 30 total non-test reviews, with test review excluded by default.',
            'Short aliases map exactly to existing boolean settings: --task-tests (legacy --full-suite), --scope-budget, --review-cycle, --review-cycle-auto-split, --project-memory, --task-reset, --local-commit, --auto-backup, and --optional-checks are shown with on|off, --no-delegate with true|false. Every boolean setting accepts true|false, yes|no, 1|0 and on|off.',
            'Review cycle auto split is disabled by default and can be enabled with --review-cycle-auto-split on.',
            'Project memory maintenance defaults to update mode; use off, check, update, or strict mode for explicit repo-local policy.',
            'Task reset mutations are disabled by default and can be enabled with --task-reset on.',
            'Optional quality checks are advisory, default-enabled, routed before expensive gates when current implementation changes need checklist evidence, and configurable with --optional-checks on|off plus --optional-checks-review-failure-cadence-interval and --optional-check-rule-* without replacing mandatory compile/review/task tests gates. Use --optional-check-rule-exclude-test-only true to skip one rule only for pure test changes.',
            'Garda self-guard defaults to on for application workspaces and blocks agent self-entry into --orchestrator-work.',
            'Durable local commit permission is OFF by default. --local-commit on (same as --local-commit-enabled true) lets completed and audited tasks commit through task-bound gate human-commit without asking. OFF revokes durable permission and requires a fresh operator confirmation and answer timestamp for each native task commit. Neither mode grants push or CI.',
            'Select a command that runs only this task\'s tests and relevant regressions; next-step prefills changed test targets and leaves an explicit command placeholder. The configured project command is a reference to narrow from. Audited task-scoped test selection requires a current authenticated preflight; unchanged regression targets need a reason relating them to a task file. A supported focused runner or a provably containing module or directory must include every changed test and every target carried from failed selections. A broad failure can be recorded with its authenticated command and artifact without per-test attribution, including older evidence without refs or verdict. After narrowing, Garda uses recorded timeout evidence without another run. For other failures, follow-up materialization rechecks the recorded failed command once and creates a grouped follow-up only if the recheck fails. Failure of selected task tests requires repair. The task timeline stores the selection; shared configuration is unchanged. Confirmation is required when task_test_selection.require_operator_confirmation is enabled.',
            'The selector records a task-scoped command in the authenticated task timeline. Shared configuration is preserved; a changed task cycle, semantic preflight scope or test content requires a new selection.',
            'Ordinary workflow set changes require --operator-confirmed yes and --operator-confirmed-at-utc after explicit operator approval, except a standalone --garda-self-guard on change. A true no-op needs no approval unless repairing task-reset audit evidence. Confirmation parsing trims whitespace and ignores letter case; use canonical yes in commands. Agents must not approve workflow-config mutations for themselves.'
        ])
    }),
    ...UNGUARDED_COMMAND_HELP
});

function styleHelpToken(token: string): string {
    const trimmed = token.trim();
    const normalized = trimmed.replace(/^[[(]+|[\]),]+$/g, '');
    if (!trimmed) {
        return trimmed;
    }
    if (trimmed.startsWith('--') || trimmed.startsWith('[--')) {
        return yellow(trimmed);
    }
    if (
        normalized === PRIMARY_CLI_NAME
        || normalized === PRIMARY_PACKAGE_NAME
        || normalized === 'node'
        || normalized.endsWith('garda.js')
        || [
            'setup', 'agent-init', 'status', 'doctor', 'debug', 'stats', 'task', 'html', 'ui', 'off', 'on', 'bootstrap', 'install', 'init', 'reinit',
            'update', 'rollback', 'backup', 'uninstall', 'cleanup', 'repair', 'gc', 'clean', 'verify', 'check-update', 'skills',
            'review-capabilities', 'review-catalog', 'templates', 'profile', 'workflow', 'diff-managed', 'gate', 'show', 'set', 'list', 'current',
            'use', 'create', 'delete', 'validate', 'suggest', 'add', 'remove', 'enable', 'disable', 'edit', 'reset',
            'inspect', 'rebuild-indexes', 'protected-manifest', 'locks', 'catalog', 'health', 'drift', 'rebuild',
            'events'
        ].includes(normalized)
    ) {
        return cyan(trimmed);
    }
    if (
        normalized.startsWith('<')
        || normalized.startsWith('[')
        || normalized.includes('|')
        || normalized === 'PATH'
        || normalized === 'TEXT'
        || normalized === 'CMD'
        || normalized === 'N'
    ) {
        return dim(trimmed);
    }
    return trimmed;
}

export function styleHelpCommandLine(line: string): string {
    return line
        .split(/\s+/)
        .map((token) => styleHelpToken(token))
        .join(' ');
}

export function isKnownCommandHelpName(commandName: string): commandName is CommandHelpName {
    return Object.prototype.hasOwnProperty.call(COMMAND_HELP, commandName);
}

export function formatDefinedOptions(definitions: OptionDefinitions): string[] {
    return Object.entries(definitions).map(([name, option]) =>
        `  ${styleHelpCommandLine(option.type === 'boolean'
            ? name
            : `${name} ${option.values ? option.values.join('|') : '<value>'}${option.type === 'string[]' ? ' ...' : ''}`)}`);
}

export function formatUsageOptions(usage: readonly string[]): string[] {
    const flags = new Set(usage.flatMap(line => line.match(/--[a-z][a-z0-9-]*/gu) ?? []));
    return [...flags].map(flag => `  ${styleHelpCommandLine(flag)}`);
}

export function buildDefinedCommandHelpText(name: string, syntax: string, example: string, definitions: OptionDefinitions): string {
    const summary = COMMAND_SUMMARY.find(([command]) => command === name)?.[1];
    return renderCommandHelp(name, {
        summary: summary ?? '',
        usage: [`${PRIMARY_CLI_NAME} ${syntax}`],
        examples: [`${PRIMARY_CLI_NAME} ${example}`],
        options: () => definitions
    });
}

export function buildCommandHelpText(commandName: CommandHelpName): string {
    return renderCommandHelp(commandName, COMMAND_HELP[commandName]);
}

function renderCommandHelp(commandName: string, entry: CommandHelpDescriptor): string {
    const lines: string[] = [];
    lines.push('GARDA_COMMAND_HELP');
    lines.push(cyan(commandName));
    lines.push(dim(entry.summary));
    lines.push('');
    lines.push(bold('Usage'));
    for (const usageLine of entry.usage) {
        lines.push(`  ${styleHelpCommandLine(usageLine)}`);
    }
    lines.push('', bold('Options'), ...(entry.options ? formatDefinedOptions(entry.options()) : formatUsageOptions(entry.usage)),
        `  ${styleHelpCommandLine('-h --help')}     ${dim('Show command help and exit.')}`);
    if (entry.hints && entry.hints.length > 0) {
        lines.push('');
        lines.push(bold('Hints'));
        for (const hint of entry.hints) {
            lines.push(`  ${dim(hint)}`);
        }
    }
    lines.push('');
    lines.push(bold('Examples'));
    for (const exampleLine of entry.examples) {
        lines.push(`  ${green(exampleLine)}`);
    }
    return lines.join('\n');
}

export function buildGuardedCommandHelpText(commandName: GuardedCommandHelpName): string {
    return buildCommandHelpText(commandName);
}

export function buildParityBlockedCommandText(options: {
    commandName: string;
    helpText: string;
    violations: readonly string[];
    remediation: string | null | undefined;
    parityRoot?: string;
    policyMode?: string;
    policyReason?: string;
}): string {
    const lines: string[] = [];
    lines.push(red('PARITY_BLOCKED'));
    lines.push(red(`BlockedCommand: ${options.commandName}`));
    if (options.policyMode) {
        lines.push(red(`ParityPolicy: ${options.policyMode}`));
    }
    if (options.parityRoot) {
        lines.push(red(`ParityRoot: ${options.parityRoot}`));
    }
    if (options.policyReason) {
        lines.push(red(`PolicyReason: ${options.policyReason}`));
    }
    lines.push(red('Source Parity Violation: The deployed bundle is stale compared to the source checkout.'));
    if (options.violations.length > 0) {
        lines.push('');
        lines.push(bold('Detected drift'));
        for (const violation of options.violations) {
            lines.push(`  ${red(violation)}`);
        }
    }
    if (options.remediation) {
        lines.push('');
        lines.push(bold('Fix'));
        lines.push(`  ${green(options.remediation)}`);
    }
    lines.push('');
    lines.push(options.helpText);
    return lines.join('\n');
}

export function buildParityWarningCommandText(options: {
    commandName: string;
    violations: readonly string[];
    remediation: string | null | undefined;
    parityRoot: string;
    policyMode: string;
    policyReason: string;
}): string {
    const lines: string[] = [];
    lines.push(yellow('PARITY_WARNING'));
    lines.push(yellow(`AllowedCommand: ${options.commandName}`));
    lines.push(yellow(`ParityPolicy: ${options.policyMode}`));
    lines.push(yellow(`ParityRoot: ${options.parityRoot}`));
    lines.push(yellow(`PolicyReason: ${options.policyReason}`));
    lines.push(yellow('Source Parity Warning: The deployed bundle is stale compared to the source checkout, but this command is allowed by policy.'));
    if (options.violations.length > 0) {
        lines.push('');
        lines.push(bold('Detected drift'));
        for (const violation of options.violations) {
            lines.push(`  ${yellow(violation)}`);
        }
    }
    if (options.remediation) {
        lines.push('');
        lines.push(bold('Fix'));
        lines.push(`  ${green(options.remediation)}`);
    }
    return lines.join('\n');
}

export function printHelp(packageJson: PackageJsonLike): void {
    console.log(buildHelpText(packageJson));
}

export function buildHelpText(packageJson: PackageJsonLike): string {
    const defaultRetentionPolicy = buildDefaultRetentionPolicy();
    const retentionDefaultsSummary = RETENTION_POLICY_DEFAULTS
        .map((item) => `${defaultRetentionPolicy[item.policyKey]} ${item.label}`)
        .join(', ');
    const retentionOverrideFlags = [
        '--runtime-retention-older-than-days',
        '--runtime-retention-keep-latest-tasks',
        ...RETENTION_POLICY_DEFAULTS.map((item) => item.flag)
    ].join(', ');
    const sections = [
        [
            `${PRODUCT_NAME} CLI v${packageJson.version}`,
            'Usage:',
            `  ${PRIMARY_PACKAGE_NAME}`,
            `  ${PRIMARY_PACKAGE_NAME} setup [options]`,
            `  ${PRIMARY_PACKAGE_NAME} status [options]`,
            `  ${PRIMARY_PACKAGE_NAME} COMMAND [options]`
        ],
        [
            'Commands:',
            '  setup         First-run onboarding: deploy/refresh bundle, collect init answers, run install, and validate manifest.',
            '  agent-init    Finalize mandatory agent onboarding after AGENT_INIT_PROMPT work is complete.',
            '  preprompt     Read-only task bootstrap context and exact next commands.',
            '  next-step     Show the deterministic next command for a task.',
            '  compact       Run bounded Git, file, and search inspection with retained-output retrieval.',
            '  status        Show current project status without changing files.',
            '  doctor        Run verify + manifest validation using existing init answers.',
            '  debug env     Show environment and runtime triage snapshot for bug reports.',
            '  stats         Show token-overhead and runtime analytics per task or across all tasks.',
            '  task          Inspect one task via read-only stats and event timeline views.',
            '  html          Write a static read-only HTML report and print its browser link.',
            '  ui            Start a read-only localhost UI with lazy task details.',
            '  off           Hide Garda root agent instruction files without uninstalling.',
            '  on            Restore Garda root agent instruction files after off mode.',
            '  bootstrap     Deploy the bundle only.',
            '  install       Deploy or refresh the bundle and run the Node install pipeline.',
            '  init          Re-materialize live/ from an existing deployed bundle.',
            '  reinit        Re-ask or override init answers for an existing deployed bundle.',
            '  update        Check for updates and optionally apply them (npm by default).',
            '  update git    Apply update from a git repo or local git clone.',
            '  rollback      Rollback to a specific version or restore from the latest rollback snapshot.',
            '  backup        Create a manual rollback backup snapshot.',
            '  uninstall     Remove the deployed orchestrator bundle and managed files; preserve TASK.md by default (--keep-task-file no removes it).',
            '  cleanup       Remove stale runtime artifacts and manage review-artifact storage policy.',
            '  repair        Inspect and rebuild indexes, manifests, stale locks, and task-event suffixes.',
            '  gc            Extended cleanup with dry-run default, allowlist, stale locks, and isolation sandbox (alias: clean).',
            '  verify        Validate deployment consistency and rule contracts.',
            '  check-update  Compare current deployment with a newer npm package or local source.',
            '  skills        List, suggest, add, remove, validate, and scan local skills.',
            '  review-capabilities  Show, enable, and disable repo-local optional review capabilities.',
            '  review-catalog  Inspect and safely manage review lanes, profiles, and dependencies.',
            '  templates     Show, validate, and manage user-owned message template overrides.',
            '  workflow      Show and set repo-local workflow config.',
            '  profile       List, use, create, delete, validate, and manage finding policy for workspace profiles.',
            '  diff-managed  Show managed vs user-owned block ownership across workspace files.',
            '  gate          Run an agent gate or helper command.'
        ],
        [
            'Global options:',
            '  -h, --help                 Show this help message.',
            '  -v, --version              Show the package version.',
            '      --no-color             Disable colored output (honors NO_COLOR env var).',
            '      --offline              Block network-sensitive commands (env: GARDA_OFFLINE=1).',
            '      --force-network        Override --offline for a single invocation.'
        ],
        [
            'Shared lifecycle options:',
            '      --target-root PATH           Workspace root. Defaults to the current working directory.',
            '      --init-answers-path PATH     Path inside the workspace to agent-produced init answers.'
        ],
        [
            'Bootstrap/install source override options:',
            '      --repo-url URL               Clone bundle source from a repo instead of the packaged bundle.',
            '      --branch NAME                Clone a specific branch for branch testing.'
        ],
        [
            'Update source override options:',
            '      --package-spec SPEC          npm package spec, version tag, or local .tgz for check-update/update.',
            '      --source-path PATH           Local unpacked bundle root for check-update/update testing.',
            '      --check-only                 Compare a git source without applying the update.',
            '      --to-version VERSION         Update or rollback to a specific version.',
            '      --repo-url URL               Compare against or update from a git repo.',
            '      --branch NAME                Compare against or update from a git branch.',
            `      --snapshot-path PATH         Explicit rollback snapshot path for \`${PRIMARY_CLI_NAME} rollback\`.`
        ],
        [
            'Notes:',
            '  - setup/install/bootstrap act on the current working directory unless --target-root is provided.',
            '  - update compares installed vs available bundle versions and prints a summary before applying changes.',
            '  - rollback without --to-version restores the latest saved pre-update snapshot; with --to-version it acquires that version, syncs the bundle, and re-materializes the workspace.',
            '  - older snapshots created before rollback metadata persistence cannot be restored automatically.',
            `  - cleanup uses retention defaults (${retentionDefaultsSummary}); override with ${retentionOverrideFlags}.`,
            '  - runtime retention is tiered: active evidence is preserved, healthy DONE tasks can compact to ledger history after verified ledger evidence, problem tasks keep recovery-readable evidence and compress heavy forensic artifacts, and purge requires explicit confirmation.',
            '  - clean-success compile/task test raw logs may be intentionally omitted at gate time; retained summaries still record status, duration, hashes, and line/char counts.',
            `  - use \`${PRIMARY_CLI_NAME} cleanup policy edit\` for the dialog-first review-artifact storage policy editor, or \`${PRIMARY_CLI_NAME} cleanup policy\` to inspect current settings.`,
            '  - gc/clean is dry-run by default; pass --confirm to apply retention-approved removal or compression. Supports --category, --runtime-retention-older-than-days, --runtime-retention-keep-latest-tasks, --max-aggregate-lines, and --max-metrics-lines.',
            `  - running \`${PRIMARY_CLI_NAME} profile create\` with no profile name in a TTY starts the full interactive profile builder.`,
            `  - use \`${PRIMARY_CLI_NAME} help <command>\` or \`${PRIMARY_CLI_NAME} <command> help\` for command-specific usage.`,
            `  - use \`${PRIMARY_CLI_NAME} gate help <gate-name>\` or \`${PRIMARY_CLI_NAME} gate <gate-name> --help\` for gate-specific usage.`,
            `  - ${PRODUCT_ACRONYM} = ${PRODUCT_ACRONYM_EXPANSION}. Available command names: ${ALL_CLI_NAMES.join(', ')}.`
        ]
    ];

    return sections.map((section) => section.join('\n')).join('\n\n');
}
