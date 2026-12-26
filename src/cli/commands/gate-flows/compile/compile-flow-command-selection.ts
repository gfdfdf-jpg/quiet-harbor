import * as path from 'node:path';
import { inspectTaskEventFile } from '../../../../gate-runtime/task-events';
import { validateCompileGateCommand } from '../../../../gates/compile/compile-command-contract';
import { taskCompileApplicability, type TaskCompileApplicability } from '../../../../gates/compile/task-compile-applicability';
import {
    retainedTaskCompileDeclaration,
    taskCompileCommands,
    taskCompileDeclaration,
    type TaskCompileDeclaration
} from '../../../../gates/compile/task-compile-declaration';
import { loadTaskFullSuiteConfig } from '../../../../gates/full-suite/task-full-suite-config';
import { readValidationEventSnapshot } from '../../../../gates/project-validation/attempt-evidence';
import type { WorkspaceSnapshot } from '../../../../gates/workspace/workspace-snapshot-cache';
import {
    buildUnconfiguredCompileGateCommandMessage,
    readConfiguredCompileGateCommandForCompileGate,
    readConfiguredFullSuiteCommandForCompileGate
} from './compile-flow-shared-evidence';

export interface CompileCommandSelection {
    source: 'workflow_config' | 'unconfigured' | 'task_local' | 'docs_only';
    workflowConfigPath: string | null;
    configuredCommand: string | null;
    declaration: TaskCompileDeclaration | null;
    applicability: TaskCompileApplicability | null;
    commands: string[];
}

export interface FullTestCompileApproval {
    allowFullTestCompileCommand: boolean;
    allowFullTestCompileCommandReason: string;
}

export function unresolvedCompileCommandSelection(): CompileCommandSelection {
    return {
        source: 'unconfigured', workflowConfigPath: null, configuredCommand: null,
        declaration: null, applicability: null, commands: []
    };
}

function readRetainedCompileDeclaration(
    orchestratorRoot: string, taskId: string, configuredCommand: string | null
): TaskCompileDeclaration | null {
    const history: Readonly<Record<string, unknown>>[] = [];
    const integrity = inspectTaskEventFile(path.join(orchestratorRoot, 'runtime/task-events', `${taskId}.jsonl`),
        taskId, { onIntegrityEvent: event => { history.push(event); } });
    return integrity.status === 'PASS' || integrity.status === 'PASS_WITH_LEGACY_PREFIX'
        ? retainedTaskCompileDeclaration(history, configuredCommand) : null;
}

function validateSelectedCommands(
    repoRoot: string, taskId: string, commands: readonly string[],
    configured: { command: string | null; configPath: string },
    fullSuiteCommand: string | null, approval: FullTestCompileApproval
): void {
    const taskFullSuite = loadTaskFullSuiteConfig(repoRoot, taskId);
    for (const command of commands) {
        const source = command === configured.command ? configured.configPath : 'task-local declaration';
        validateCompileGateCommand(command, source, { fullSuiteCommand, ...approval });
        if (taskFullSuite.selection.status === 'current' && taskFullSuite.config.command !== fullSuiteCommand) {
            validateCompileGateCommand(command, source, { fullSuiteCommand: taskFullSuite.config.command, ...approval });
        }
    }
}

/**
 * Selects the commands to run and returns the reason to stop when none is configured.
 * The selection is filled in step by step: a rejected command leaves the facts resolved before it in the failure evidence.
 */
export function selectCompileCommands(selection: CompileCommandSelection, input: {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    preflight: Record<string, unknown>;
    workspaceSnapshot: Pick<WorkspaceSnapshot, 'changed_files' | 'git_change_classification'>;
    declaredCommand: string | undefined;
    notApplicableReason: string | undefined;
    fullTestCompileApproval: FullTestCompileApproval;
}): string | null {
    const { repoRoot, taskId } = input;
    const fullSuiteCommand = readConfiguredFullSuiteCommandForCompileGate(repoRoot);
    const configured = readConfiguredCompileGateCommandForCompileGate(repoRoot);
    selection.workflowConfigPath = configured.configPath;
    selection.configuredCommand = configured.command;
    const applicability = taskCompileApplicability({
        repoRoot,
        preflight: input.preflight,
        changedFiles: input.workspaceSnapshot.changed_files,
        gitChangeClassification: input.workspaceSnapshot.git_change_classification
    });
    selection.applicability = applicability;
    const declaration = taskCompileDeclaration(input.declaredCommand, input.notApplicableReason, configured.command)
        ?? (applicability.kind === 'not_applicable'
            ? { kind: 'not_applicable' as const, reason: applicability.reason }
            : readRetainedCompileDeclaration(input.orchestratorRoot, taskId, configured.command));
    selection.declaration = declaration;
    if (declaration?.kind === 'not_applicable') {
        selection.source = applicability.kind === 'not_applicable' ? 'docs_only' : 'task_local';
        selection.applicability = { kind: 'not_applicable', reason: declaration.reason };
        return null;
    }
    const commands = taskCompileCommands(configured.command, declaration);
    if (commands.length === 0) {
        return buildUnconfiguredCompileGateCommandMessage(repoRoot, configured.configPath, taskId);
    }
    selection.source = declaration ? 'task_local' : 'workflow_config';
    if (declaration) selection.applicability = { kind: 'applicable', reason: 'A task-local compile command was explicitly declared.' };
    validateSelectedCommands(repoRoot, taskId, commands, configured, fullSuiteCommand, input.fullTestCompileApproval);
    selection.commands = commands;
    return null;
}

/**
 * Producer-time inspection only: a new applicability declaration cannot erase
 * an executed required compile failure, including across preflight refreshes.
 */
export function findExecutedCompileFailure(repoRoot: string, taskId: string): string | null {
    const executedCompile = readValidationEventSnapshot(repoRoot, taskId).events.slice().reverse().find(event =>
        ['COMPILE_GATE_PASSED', 'COMPILE_GATE_FAILED'].includes(event.event_type)
        && (event as Record<string, unknown>).actor === 'gate'
        && Array.isArray(event.details?.invocation_executions) && event.details.invocation_executions.length > 0);
    return executedCompile?.event_type === 'COMPILE_GATE_FAILED'
        ? 'Not-applicable cannot close a failed required compile. Fix and rerun the task compile command '
            + 'with --compile-command before recording a different applicability declaration.'
        : null;
}
