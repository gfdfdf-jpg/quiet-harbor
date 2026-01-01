import { isPlainObject } from '../../core/config-merge';
import { UNCONFIGURED_COMPILE_GATE_COMMAND } from '../../core/constants';
import { pathExists } from '../../core/filesystem';
import { readJsonFile } from '../../core/json';
import { isConfiguredCompileGateCommand } from '../../core/workflow-config';
import { validateCompileGateCommand } from '../../gates/compile';
import type { InitProjectDiscovery } from './init-contracts';

export function normalizeCompileGateCommandCandidate(command: unknown, sourceLabel: string): string | null {
    const normalized = String(command || '').trim();
    if (!normalized || normalized === UNCONFIGURED_COMPILE_GATE_COMMAND) {
        return null;
    }
    try {
        validateCompileGateCommand(normalized, sourceLabel);
        return normalized;
    } catch {
        return null;
    }
}

function selectDiscoveredCompileGateCommand(commands: readonly string[]): string | null {
    for (const candidate of commands) {
        const command = normalizeCompileGateCommandCandidate(candidate, 'project-discovery compile-gate suggestion');
        if (command) {
            return command;
        }
    }
    return null;
}

function isDiscoveredCompileGateCommand(
    command: string,
    discovery: InitProjectDiscovery
): boolean {
    return discovery.suggestedCompileGateCommands.some((candidate) => (
        normalizeCompileGateCommandCandidate(candidate, 'project-discovery compile-gate suggestion') === command
    ));
}

function selectCompileGateCommand(
    existingCommand: string | null,
    discovery: InitProjectDiscovery,
    preservedCompileGateCommand: string | null
): string {
    const preservedCommand = normalizeCompileGateCommandCandidate(
        preservedCompileGateCommand,
        'preserved compile-gate command'
    );
    if (preservedCommand && (!existingCommand || isDiscoveredCompileGateCommand(existingCommand, discovery))) {
        return preservedCommand;
    }
    if (existingCommand) {
        return existingCommand;
    }
    return preservedCommand
        || selectDiscoveredCompileGateCommand(discovery.suggestedCompileGateCommands)
        || UNCONFIGURED_COMPILE_GATE_COMMAND;
}

function readConfiguredCompileGateCommandForGuidance(workflowConfigPath: string): string | null {
    if (!pathExists(workflowConfigPath)) {
        return null;
    }
    try {
        const parsed = readJsonFile(workflowConfigPath);
        if (!isPlainObject(parsed) || !isPlainObject(parsed.compile_gate)) {
            return null;
        }
        return normalizeCompileGateCommandCandidate(
            parsed.compile_gate.command,
            'existing workflow-config compile-gate command'
        );
    } catch {
        return null;
    }
}

export function selectCompileGateCommandForGuidance(
    workflowConfigPath: string,
    discovery: InitProjectDiscovery,
    preservedCompileGateCommand: string | null
): string {
    const existingCommand = readConfiguredCompileGateCommandForGuidance(workflowConfigPath);
    return selectCompileGateCommand(existingCommand, discovery, preservedCompileGateCommand);
}

export function applyDiscoveredCompileGateCommand(
    workflowConfig: Record<string, unknown>,
    discovery: InitProjectDiscovery,
    preservedCompileGateCommand: string | null
): Record<string, unknown> {
    const compileGate = isPlainObject(workflowConfig.compile_gate)
        ? { ...workflowConfig.compile_gate }
        : {};
    const existingCommand = normalizeCompileGateCommandCandidate(
        compileGate.command,
        'existing workflow-config compile-gate command'
    );
    const selectedCommand = selectCompileGateCommand(existingCommand, discovery, preservedCompileGateCommand);
    if (existingCommand === selectedCommand && isConfiguredCompileGateCommand(compileGate.command)) {
        return workflowConfig;
    }

    compileGate.command = selectedCommand;
    return {
        ...workflowConfig,
        compile_gate: compileGate
    };
}
