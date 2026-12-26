import {
    UNCONFIGURED_COMPILE_GATE_COMMAND,
    UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND,
    resolveBundleName
} from '../../core/constants';
import type { ProjectDiscovery, StackEvidence } from './discovery-contracts';

function codeSpan(value: string): string {
    return `\`${value}\``;
}

function listOrEmpty<T>(items: T[]): T[] {
    return Array.isArray(items) ? items : [];
}

function listSection(heading: string, items: readonly string[], emptyText: string): string[] {
    return ['', heading, ...(items.length === 0 ? [emptyText] : items).map((item) => `- ${item}`)];
}

function describeStackEvidence(evidence: StackEvidence): string {
    const matches = listOrEmpty(evidence.matches);
    return `${evidence.name}: ${matches.length > 0 ? matches.map(codeSpan).join(', ') : 'none'}`;
}

function buildCompileGateSection(discovery: ProjectDiscovery): string[] {
    const commands = listOrEmpty(discovery.suggestedCompileGateCommands);
    return listSection(
        '## Suggested Compile Gate Commands (Heuristic)',
        commands.length === 0 ? [] : [
            'Use these only for `workflow-config.compile_gate.command`; `40-commands.md` is human guidance. If the first command composes multiple build surfaces with `&&`, keep the whole command together. Task test commands belong in task test validation.',
            ...commands.map(codeSpan)
        ],
        `No compile-gate candidate detected; keep \`${UNCONFIGURED_COMPILE_GATE_COMMAND}\` in shared configuration. Declare the task command with \`gate compile-gate --compile-command "<task-compile-command>"\`, or explain the absence of a separate compile phase with \`--compile-not-applicable-reason "<reason>"\`.`
    );
}

function buildTaskTestSection(discovery: ProjectDiscovery): string[] {
    const candidates = discovery.suggestedFullSuiteValidationCommands || [];
    const command = discovery.suggestedFullSuiteValidationCommand;
    const lines = [
        '', '## Suggested Task Test Validation Commands (Candidates)',
        ...candidates.map((candidate) => `- ${codeSpan(candidate)}`)
    ];
    if (!command || command === UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND) {
        lines.push('- No unambiguous single candidate. The agent must establish the required validation surfaces and configure their project-specific command; candidates alone do not complete setup.');
    } else if (candidates.length === 0) {
        lines.push(`- ${codeSpan(command)}`);
    }
    return lines;
}

export function buildProjectDiscoveryLines(discovery: ProjectDiscovery, timestampIso: string): string[] {
    const diagnostics = listOrEmpty(discovery.diagnostics);
    return [
        '# Project Discovery', '',
        `Generated at: ${timestampIso}`,
        `Source: ${discovery.source}`,
        `Files considered: ${discovery.fileCount}`,
        'Coverage: unverified. Discovery lists candidates; it does not establish complete build or test coverage.',
        'The agent must inspect repository-owned instructions, scripts and source/test layouts, configure applicable commands and exact file roles through the ordinary workflow, and execute the configured checks before claiming setup is complete.',
        ...listSection(
            '## Detected Stack Signals',
            discovery.detectedStacks,
            'No strong stack markers detected. Continue ordinary agent setup using repository evidence.'
        ),
        ...listSection(
            '## Top-Level Directories',
            discovery.topLevelDirectories.map((dir) => codeSpan(`${dir}/`)),
            'No top-level runtime directories detected.'
        ),
        ...(diagnostics.length > 0 ? listSection('## Discovery Diagnostics', diagnostics, '') : []),
        ...listSection(
            '## Stack Evidence',
            listOrEmpty(discovery.stackEvidence).map(describeStackEvidence),
            'No stack evidence captured.'
        ),
        ...listSection('## Root Files', listOrEmpty(discovery.rootFiles).map(codeSpan), 'No root files captured.'),
        ...listSection(
            '## Runtime Path Hints',
            listOrEmpty(discovery.runtimePathHints).map(codeSpan),
            'No runtime path hints detected.'
        ),
        ...buildCompileGateSection(discovery),
        ...listSection(
            '## Suggested Local Commands (Heuristic)',
            discovery.suggestedCommands.map(codeSpan),
            'No command suggestions from discovery. The agent must inspect repository instructions and scripts to determine applicable checks.'
        ),
        ...buildTaskTestSection(discovery),
        ...listSection(
            '## Sample Files Used For Detection',
            discovery.sampleFiles.map(codeSpan),
            'No sample files captured.'
        )
    ];
}

export function buildDiscoveryOverlaySection(discovery: ProjectDiscovery): string {
    const stacksText = discovery.detectedStacks.length > 0
        ? discovery.detectedStacks.join(', ')
        : 'none detected';
    const dirsText = discovery.topLevelDirectories.length > 0
        ? discovery.topLevelDirectories.slice(0, 10).join(', ')
        : 'none detected';
    const fullSuiteCommandText = discovery.suggestedFullSuiteValidationCommand
        && discovery.suggestedFullSuiteValidationCommand !== UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND
        ? `\`${discovery.suggestedFullSuiteValidationCommand}\``
        : 'no single candidate; the agent must inspect and configure all applicable project validation surfaces';
    const compileGateCommandText = Array.isArray(discovery.suggestedCompileGateCommands)
        && discovery.suggestedCompileGateCommands.length > 0
        ? `\`${discovery.suggestedCompileGateCommands[0]}\``
        : 'none detected; use a task-local compile command or a justified compile-not-applicable-reason';

    return [
        '## Project Discovery Snapshot',
        `- Discovery source: ${discovery.source}`,
        `- Files considered: ${discovery.fileCount}`,
        '- Coverage: unverified; ordinary agent setup must inspect repository instructions, configure commands and exact file roles, then execute the configured checks.',
        `- Detected stacks: ${stacksText}`,
        `- Top-level directories: ${dirsText}`,
        `- Suggested compile-gate command: ${compileGateCommandText}`,
        `- Suggested task test validation command: ${fullSuiteCommandText}`,
        `- Full report: \`${resolveBundleName()}/live/project-discovery.md\``
    ].join('\r\n');
}
