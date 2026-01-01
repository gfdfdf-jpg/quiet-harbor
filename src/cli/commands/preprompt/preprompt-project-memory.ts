import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    PROJECT_MEMORY_FOCUSED_FILE_NAMES,
    PROJECT_MEMORY_MAP_READ_GUIDANCE,
    PROJECT_MEMORY_MAP_WRITE_CONTRACT,
    PROJECT_MEMORY_READ_FIRST_FILE_NAMES,
    PROJECT_MEMORY_SUMMARY_RULE_RELATIVE_PATH,
    resolveLiveProjectMemoryDir,
    resolveProjectMemoryBootstrapReportPath
} from '../../../core/project-memory';
import { PROJECT_MEMORY_INIT_REFRESH_PROMPT } from '../../../core/project-memory-rollout';
import { readAgentInitStateSafe } from '../../../runtime/agent-init-state';
import { fileExists, toPortableRepoPath } from './preprompt-paths';

/** The task-queue text the suggested memory files are inferred from. */
export interface ProjectMemoryTaskSignals {
    area: string;
    title: string;
    notes: string;
}

export interface ProjectMemoryBrief {
    status: 'ready' | 'partial' | 'missing';
    read_strategy: 'index_first';
    directory: string;
    summary_rule: string;
    bootstrap_report_path: string;
    initialization_state: {
        state_path: string;
        initialized: boolean;
        validated: boolean;
        pending: boolean;
        error: string | null;
    };
    init_refresh_prompt: string | null;
    read_first: string[];
    suggested_files: string[];
    missing_files: string[];
    warnings: string[];
    unknown_custom_stack_fallback: string;
    task_start_guidance: string[];
}

export function addUnique<T>(items: T[], value: T): void {
    if (!items.includes(value)) {
        items.push(value);
    }
}

export function matchesAnySignal(text: string, signals: readonly string[]): boolean {
    return signals.some((signal) => text.includes(signal));
}

export function inferProjectMemorySuggestedFileNames(
    taskRow: ProjectMemoryTaskSignals,
    changedFiles: readonly string[]
): string[] {
    const signalText = [
        taskRow.area,
        taskRow.title,
        taskRow.notes,
        ...changedFiles
    ].join('\n').toLowerCase();
    const suggested: string[] = [];
    const add = (fileName: string) => {
        if ((PROJECT_MEMORY_FOCUSED_FILE_NAMES as readonly string[]).includes(fileName)) {
            addUnique(suggested, fileName);
        }
    };

    if (matchesAnySignal(signalText, ['unknown stack', 'custom stack', 'unrecognized stack', 'unrecognised stack'])) {
        add('stack.md');
        add('commands.md');
        add('module-map.md');
    }
    if (matchesAnySignal(signalText, ['architecture', 'boundary', 'component', 'integration', 'module', 'decision', 'adr'])) {
        add('architecture.md');
        add('decisions.md');
        add('module-map.md');
        add('risks.md');
    }
    if (matchesAnySignal(signalText, [
        'workflow', 'orchestrator', 'gate', 'lifecycle', 'preflight', 'review', 'cli',
        'command', 'setup', 'install', 'update', 'materialization', 'materialisation',
        'template', 'agent-rules', 'task-entry', 'task entry'
    ])) {
        add('commands.md');
        add('module-map.md');
        add('risks.md');
        add('decisions.md');
    }
    if (matchesAnySignal(signalText, ['stack', 'runtime', 'framework', 'language', 'dependency', 'package manager', 'skill pack'])) {
        add('stack.md');
        add('commands.md');
        add('module-map.md');
    }
    if (matchesAnySignal(signalText, ['style', 'convention', 'format', 'lint', 'naming'])) {
        add('conventions.md');
        add('stack.md');
    }
    if (matchesAnySignal(signalText, ['security', 'secret', 'auth', 'permission', 'token'])) {
        add('risks.md');
        add('architecture.md');
        add('commands.md');
    }
    if (matchesAnySignal(signalText, ['test', 'spec', 'fixture', 'coverage', 'validation'])) {
        add('commands.md');
        add('conventions.md');
        add('module-map.md');
    }
    if (matchesAnySignal(signalText, ['docs', 'readme', 'documentation'])) {
        add('context.md');
        add('module-map.md');
        add('conventions.md');
    }

    if (suggested.length === 0) {
        add('module-map.md');
        add('architecture.md');
        add('commands.md');
        add('risks.md');
    }

    return suggested.slice(0, 4);
}

function describeProjectMemoryWarnings(input: {
    directoryMissing: boolean;
    readFirstMissing: string[];
    missingSummaryRule: string | null;
    suggestedMissing: string[];
    initStateError: string | null;
    initStatePending: boolean;
}): string[] {
    const warnings: string[] = [];
    const agentInitPointer = [
        `Give the agent this canonical prompt: "${PROJECT_MEMORY_INIT_REFRESH_PROMPT}"`,
        'Then run `node garda-agent-orchestrator/bin/garda.js agent-init --target-root "."` to record initialized/validated state.'
    ].join(' ');
    if (input.directoryMissing) {
        warnings.push(`Project memory directory is missing. ${agentInitPointer}`);
    } else if (input.readFirstMissing.length > 0) {
        warnings.push(`Project memory read-first files are missing: ${input.readFirstMissing.join(', ')}. ${agentInitPointer}`);
    }
    if (input.missingSummaryRule !== null) {
        warnings.push(`Generated project-memory summary rule is missing: ${input.missingSummaryRule}. ${agentInitPointer}`);
    }
    if (!input.directoryMissing && input.suggestedMissing.length > 0) {
        warnings.push(`Some task-suggested project-memory files are missing: ${input.suggestedMissing.join(', ')}. Inspect source evidence as fallback.`);
    }
    if (input.initStateError) {
        warnings.push(`Project memory agent-init state is invalid: ${input.initStateError}. ${agentInitPointer}`);
    } else if (input.initStatePending) {
        warnings.push(`Project memory is not recorded as initialized and validated in agent-init state. ${agentInitPointer}`);
    }
    return warnings;
}

export function buildProjectMemoryBrief(
    targetRoot: string,
    bundleRoot: string,
    taskRow: ProjectMemoryTaskSignals,
    changedFiles: readonly string[]
): ProjectMemoryBrief {
    const memoryDir = resolveLiveProjectMemoryDir(bundleRoot);
    const readFirst = PROJECT_MEMORY_READ_FIRST_FILE_NAMES.map((fileName) => (
        toPortableRepoPath(targetRoot, path.join(memoryDir, fileName))
    ));
    const suggestedFileNames = inferProjectMemorySuggestedFileNames(taskRow, changedFiles);
    const suggestedFiles = suggestedFileNames.map((fileName) => (
        toPortableRepoPath(targetRoot, path.join(memoryDir, fileName))
    ));
    const summaryRulePath = path.join(bundleRoot, PROJECT_MEMORY_SUMMARY_RULE_RELATIVE_PATH);
    const bootstrapReportPath = resolveProjectMemoryBootstrapReportPath(bundleRoot);
    const isMissing = (displayPath: string): boolean => !fileExists(path.join(targetRoot, ...displayPath.split('/')));
    const missingFiles = [...readFirst, ...suggestedFiles, toPortableRepoPath(targetRoot, summaryRulePath)].filter(isMissing);
    const directoryMissing = !fs.existsSync(memoryDir) || !fs.statSync(memoryDir).isDirectory();
    const readFirstMissing = readFirst.filter(isMissing);
    const summaryMissing = !fileExists(summaryRulePath);
    const suggestedMissing = suggestedFiles.filter(isMissing);
    const agentInitStateResult = readAgentInitStateSafe(targetRoot);
    const projectMemoryInitialized = agentInitStateResult.state?.ProjectMemoryInitialized === true;
    const projectMemoryValidated = agentInitStateResult.state?.ProjectMemoryValidated === true;
    const projectMemoryStatePending = !projectMemoryInitialized || !projectMemoryValidated || agentInitStateResult.error !== null;

    const fileStatus = directoryMissing
        ? 'missing'
        : (readFirstMissing.length > 0 || summaryMissing || suggestedMissing.length > 0) ? 'partial' : 'ready';

    return {
        status: fileStatus === 'ready' && projectMemoryStatePending ? 'partial' : fileStatus,
        read_strategy: 'index_first',
        directory: toPortableRepoPath(targetRoot, memoryDir),
        summary_rule: toPortableRepoPath(targetRoot, summaryRulePath),
        bootstrap_report_path: toPortableRepoPath(targetRoot, bootstrapReportPath),
        initialization_state: {
            state_path: toPortableRepoPath(targetRoot, agentInitStateResult.statePath),
            initialized: projectMemoryInitialized,
            validated: projectMemoryValidated,
            pending: projectMemoryStatePending,
            error: agentInitStateResult.error
        },
        init_refresh_prompt: projectMemoryStatePending ? PROJECT_MEMORY_INIT_REFRESH_PROMPT : null,
        read_first: readFirst,
        suggested_files: suggestedFiles,
        missing_files: [...new Set(missingFiles)],
        warnings: describeProjectMemoryWarnings({
            directoryMissing,
            readFirstMissing,
            missingSummaryRule: summaryMissing ? toPortableRepoPath(targetRoot, summaryRulePath) : null,
            suggestedMissing,
            initStateError: agentInitStateResult.error,
            initStatePending: projectMemoryStatePending
        }),
        unknown_custom_stack_fallback: [
            'If the stack is unknown or custom, read stack.md, commands.md, and module-map.md,',
            'then inspect repository evidence before applying any framework-specific defaults.'
        ].join(' '),
        task_start_guidance: [
            PROJECT_MEMORY_MAP_READ_GUIDANCE,
            'Read the generated summary rule as orientation after TASK_ENTRY rule loading.',
            'Read README.md and compact.md first.',
            'Read only the suggested focused memory files for this task.',
            PROJECT_MEMORY_MAP_WRITE_CONTRACT
        ]
    };
}
